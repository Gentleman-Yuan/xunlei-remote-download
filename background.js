'use strict';

importScripts('link-utils.js');

/*
 * 迅雷-远程下载 · Chrome MV3
 * v2.0.0：左键主页与右键发送共用 Chrome 原生 action popup。
 *
 * - 由 Chrome 把 popup.html 锚定在扩展按钮下方显示；点击按钮、点击页面其它位置、
 *   按 Esc 或切换窗口时，由浏览器收起并销毁该面板。不会创建常驻 Window，
 *   不进入 Dock / 任务栏 / 窗口切换列表，后台也没有“打开常驻小窗”菜单或点击监听。
 * - 面板顶层仍是扩展隔离页，迅雷远程设备页在 iframe 中，避免其它扩展向普通网页顶层
 *   注入悬浮工具条；每次打开面板由 Chrome 重建页面，无法跨收起保留远程 DOM。
 * - 右键发送时临时把 action 的 popup 指向官方发送壳 upload.html?surface=popup，再调用
 *   action.openPopup() 并由 Chrome 直接创建发送面板；随后立即恢复左键默认 popup.html。
 *   Chrome 127+ 支持普通扩展调用 action.openPopup()；短暂失败时先重试并聚焦原窗口，
 *   不再立刻另开独立窗口。只有浏览器根本没有 openPopup API 时才使用独立窗口回退。
 * - 本后台脚本负责网页右键附件识别、暂存、原生面板切换和状态转发。
 */

const UPLOAD_PAGE_URL = chrome.runtime.getURL('upload.html');
const UPLOAD_POPUP_PAGE = 'upload.html?surface=popup';
const HOME_POPUP_PAGE = 'popup.html';
const SNAPSHOT_KEY = 'remoteUiSnapshot';
const SNAPSHOT_QUERY_PARAM = 'snapshot';
const SNAPSHOT_VERSION = 1;
const MAX_SNAPSHOT_LENGTH = 2 * 1024 * 1024;

const PENDING_UPLOAD_KEY = 'pendingUpload';
const UPLOAD_WINDOW_KEY = 'uploadWindowId';
const UPLOAD_SESSION_KEY = 'uploadSession';
const PENDING_TORRENT_KEY = 'pendingTorrentFile';
// storage.session 默认配额 10 MB；3 MB 原始字节转 base64 后约 4 MB，留足余量。
// 常见 .torrent 只有几十 KB 到几百 KB；超限会明确提示而不发送错误链接。
const MAX_TORRENT_BYTES = 3 * 1024 * 1024;
const INSPECTION_TIMEOUT_MS = 15000;
const UPLOAD_WINDOW_WIDTH = 460;
const UPLOAD_WINDOW_HEIGHT = 800;
const ALLOWED_UPLOAD_PHASES = new Set([
  'login',
  'parsing',
  'confirming',
  'selection',
  'submitting',
  'success',
  'error',
  'manual',
]);
const ACTION_POPUP_RETRY_DELAYS_MS = [0, 120, 300, 520];
// 右键发送窗口聚焦后短暂确认窗口没有正在关闭。
const CLOSE_SETTLE_MS = 150;

// 右键发送窗口：同一时间只保留一个，后续右键请求在已有窗口内更新并重新加载发送页。
let uploadOperationQueue = Promise.resolve();
let uploadWindowTracked = null;
let homePopupPage = HOME_POPUP_PAGE;
let snapshotUpdateVersion = 0;

/*
 * 首帧快照镜像存在扩展页 localStorage，后台无法直接访问它来响应关闭期间的
 * 退出登录/账号切换。这里把权威快照的标识写进 action popup 地址；popup 同步
 * 绘制前会核对镜像标识。快照更新或清除后，即使旧镜像还在 localStorage，
 * 下次打开也会因标识不一致而跳过它，只走 chrome.storage.local 的权威检查。
 */
function isPreviewableSnapshot(snapshot) {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    snapshot.version !== SNAPSHOT_VERSION ||
    typeof snapshot.url !== 'string' ||
    typeof snapshot.html !== 'string' ||
    snapshot.html.length > MAX_SNAPSHOT_LENGTH ||
    !snapshot.html.startsWith('<!doctype html>') ||
    typeof snapshot.capturedAt !== 'number' ||
    !Number.isFinite(snapshot.capturedAt)
  ) {
    return false;
  }
  try {
    const url = new URL(snapshot.url);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'pan.xunlei.com' &&
      /^\/yc\//.test(url.pathname) &&
      !/^\/yc\/login(?:\/|$)/.test(url.pathname)
    );
  } catch (error) {
    return false;
  }
}

function snapshotMirrorToken(snapshot) {
  if (!isPreviewableSnapshot(snapshot)) {
    return 'none';
  }
  return `s${Math.trunc(snapshot.capturedAt)}-${snapshot.html.length}`;
}

function updateHomePopupPage(snapshot) {
  const token = snapshotMirrorToken(snapshot);
  homePopupPage = `${HOME_POPUP_PAGE}?${SNAPSHOT_QUERY_PARAM}=${encodeURIComponent(token)}`;
  if (chrome.action && typeof chrome.action.setPopup === 'function') {
    chrome.action.setPopup({ popup: homePopupPage }).catch(() => {});
  }
}

async function syncHomePopupPage() {
  const version = snapshotUpdateVersion;
  try {
    const stored = await chrome.storage.local.get(SNAPSHOT_KEY);
    if (version !== snapshotUpdateVersion) {
      return;
    }
    updateHomePopupPage(stored[SNAPSHOT_KEY]);
  } catch (error) {
    if (version === snapshotUpdateVersion) {
      updateHomePopupPage(null);
    }
  }
}

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[SNAPSHOT_KEY]) {
      return;
    }
    snapshotUpdateVersion += 1;
    updateHomePopupPage(changes[SNAPSHOT_KEY].newValue);
  });
}

// Chrome 的关窗动画是异步的：从发出关闭到 onRemoved 触发之间，窗口仍可能被
// windows.get / windows.update 当作普通窗口访问。聚焦后短暂观察 onRemoved，
// 若目标窗口确实在关闭，则返回 true，由调用方清理记录并新建窗口，避免用户这次
// 点击落在一个已经消失的窗口上。等待期间窗口本身已被聚焦，不影响响应速度。
function wasRemovedSoon(windowId, waitMs) {
  return new Promise((resolve) => {
    let settled = false;
    const onRemoved = (removedId) => {
      if (removedId !== windowId || settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      chrome.windows.onRemoved.removeListener(onRemoved);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      chrome.windows.onRemoved.removeListener(onRemoved);
      resolve(false);
    }, waitMs);
    chrome.windows.onRemoved.addListener(onRemoved);
  });
}

// ---------------------------------------------------------------------------
// v1.7.0：右键发送链接/种子到官方远程下载页
// ---------------------------------------------------------------------------

function enqueueUploadOperation(task) {
  const run = uploadOperationQueue.then(task, task);
  uploadOperationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function getUploadTabId(windowId) {
  try {
    const tabs = await chrome.tabs.query({ windowId });
    const tab = tabs.find((item) => item.active) || tabs[0];
    return tab && typeof tab.id === 'number' ? tab.id : null;
  } catch (error) {
    return null;
  }
}

async function getPopupWindow(windowId) {
  try {
    const windowInfo = await chrome.windows.get(windowId);
    return windowInfo.type === 'popup' ? windowInfo : null;
  } catch (error) {
    return null;
  }
}

async function findUploadWindowId() {
  if (uploadWindowTracked !== null) {
    const tracked = await getPopupWindow(uploadWindowTracked);
    if (tracked) {
      return tracked.id;
    }
    uploadWindowTracked = null;
  }

  let stored;
  try {
    stored = await chrome.storage.session.get(UPLOAD_WINDOW_KEY);
  } catch (error) {
    return null;
  }
  const windowId = stored[UPLOAD_WINDOW_KEY];
  if (
    typeof windowId !== 'number' ||
    windowId === chrome.windows.WINDOW_ID_NONE
  ) {
    return null;
  }
  const existing = await getPopupWindow(windowId);
  if (existing) {
    uploadWindowTracked = windowId;
    return windowId;
  }
  try {
    await chrome.storage.session.remove([
      UPLOAD_WINDOW_KEY,
      UPLOAD_SESSION_KEY,
      PENDING_TORRENT_KEY,
    ]);
  } catch (error) {
    // 记录失效不影响后续新建。
  }
  return null;
}

async function focusUploadWindow(windowId) {
  const existing = await getPopupWindow(windowId);
  if (!existing) {
    return false;
  }
  try {
    if (existing.state === 'minimized') {
      await chrome.windows.update(windowId, { state: 'normal' });
    }
    await chrome.windows.update(windowId, { focused: true });
    return !(await wasRemovedSoon(windowId, CLOSE_SETTLE_MS));
  } catch (error) {
    return false;
  }
}

async function getUploadWindowPosition() {
  try {
    const current = await chrome.windows.getLastFocused();
    const values = [current.left, current.top, current.width, current.height];
    if (
      current.state === 'normal' &&
      values.every((value) => typeof value === 'number' && Number.isFinite(value))
    ) {
      return {
        left: Math.max(
          0,
          Math.round(
            current.left + (current.width - UPLOAD_WINDOW_WIDTH) / 2
          )
        ),
        top: Math.max(
          0,
          Math.round(
            current.top + (current.height - UPLOAD_WINDOW_HEIGHT) / 2
          )
        ),
      };
    }
  } catch (error) {
    // 取不到当前窗口位置时交给 Chrome 决定位置。
  }
  return {};
}

function createUploadRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `upload-${Date.now()}-${Math.random().toString(36).slice(2, 14)}`;
}

// 原生 action popup 与工具栏左键使用同一 Surface，Chrome 会把它锚定在扩展按钮下方。
// 每次后台启动先恢复默认主页，避免上次异常退出时临时指向的上传页残留。
void syncHomePopupPage();
async function hasOpenUploadActionPopup() {
  if (!chrome.runtime || typeof chrome.runtime.getContexts !== 'function') {
    return false;
  }
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['POPUP'],
    });
    return contexts.some(
      (context) =>
        typeof context.documentUrl === 'string' &&
        context.documentUrl.startsWith(UPLOAD_PAGE_URL)
    );
  } catch (error) {
    return false;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openUploadInActionPopup(requestId, windowId) {
  if (!chrome.action || typeof chrome.action.openPopup !== 'function') {
    return false;
  }
  // 面板已经开着发送页时，upload.js 会监听 storage.onChanged 更新当前请求，
  // 不需要再次 openPopup()。
  if (await hasOpenUploadActionPopup()) {
    return 'existing';
  }
  try {
    await chrome.action.setPopup({ popup: UPLOAD_POPUP_PAGE });
    let opened = false;
    for (const retryDelay of ACTION_POPUP_RETRY_DELAYS_MS) {
      if (retryDelay) {
        await delay(retryDelay);
      }
      try {
        // 直接指定右键所在窗口，避免菜单关闭后该窗口短暂不是 active window
        // 导致 openPopup() 失败，再被误判成需要另开独立窗口。
        await chrome.action.openPopup(
          Number.isInteger(windowId) ? { windowId } : undefined
        );
        opened = true;
        break;
      } catch (error) {
        // 极少数情况下 openPopup 已把面板打开但 Promise 仍被拒绝；
        // 先确认是否已有上传面板，避免重复打开。
        if (await hasOpenUploadActionPopup()) {
          opened = true;
          break;
        }
        // 右键菜单关闭瞬间窗口可能短暂失去焦点；聚焦原窗口后再重试。
        if (Number.isInteger(windowId)) {
          await chrome.windows
            .update(windowId, { focused: true })
            .catch(() => {});
        }
      }
    }
    return opened ? 'created' : false;
  } catch (error) {
    return false;
  } finally {
    // 只决定本次新面板加载哪个页面；已经打开的上传面板不会被恢复动作关闭。
    await chrome.action.setPopup({ popup: homePopupPage }).catch(() => {});
  }
}

async function ensureUploadSurfaceOpen(requestId, windowId) {
  const popupState = await openUploadInActionPopup(requestId, windowId);
  if (popupState) {
    return {
      created: popupState === 'created',
      surface: 'action-popup',
      windowId: null,
    };
  }
  // 当前支持的 Chrome 都有 openPopup。短暂失败已经重试过，不再额外创建一个
  // 独立窗口，否则会出现“工具栏面板 + 左侧多余窗口”的双弹窗。
  if (!chrome.action || typeof chrome.action.openPopup !== 'function') {
    const windowResult = await ensureUploadWindowOpen();
    return Object.assign({ surface: 'window' }, windowResult);
  }
  return {
    created: false,
    surface: 'action-popup',
    windowId: null,
  };
}

async function ensureUploadWindowOpen() {
  let windowId = null;
  let created = false;
  const existingId = await findUploadWindowId();
  if (existingId !== null) {
    if (await focusUploadWindow(existingId)) {
      windowId = existingId;
    } else {
      uploadWindowTracked = null;
      try {
        await chrome.storage.session.remove([
          UPLOAD_WINDOW_KEY,
          UPLOAD_SESSION_KEY,
        ]);
      } catch (error) {
        // 新窗口记录会在下面覆盖。
      }
    }
  }

  if (windowId === null) {
    const position = await getUploadWindowPosition();
    const createdWindow = await chrome.windows.create(
      Object.assign(
        {
          url: UPLOAD_PAGE_URL,
          type: 'popup',
          width: UPLOAD_WINDOW_WIDTH,
          height: UPLOAD_WINDOW_HEIGHT,
          focused: true,
        },
        position
      )
    );
    windowId = createdWindow.id;
    created = true;
    uploadWindowTracked = windowId;
    // 创建后立即落盘，即使内容脚本紧接着发来消息也能认出所属窗口。
    await chrome.storage.session.set({ [UPLOAD_WINDOW_KEY]: windowId });
  }

  const tabId = await getUploadTabId(windowId);
  await chrome.storage.session.set({
    [UPLOAD_WINDOW_KEY]: windowId,
    [UPLOAD_SESSION_KEY]: { tabId },
  });
  return { created, windowId };
}

async function deliverUploadRequest(payload, windowId) {
  const now = Date.now();
  const requestId = createUploadRequestId();
  const pending = payload.error
    ? {
        id: requestId,
        targets: [],
        phase: 'error',
        error: String(payload.error).slice(0, 300),
        createdAt: now,
      }
    : {
        id: requestId,
        targets: payload.targets,
        phase: 'pending',
        createdAt: now,
      };

  // 新请求先清掉上一次可能留下的种子字节，再把状态写入本机会话存储；
  // 已有 upload.html 通过 storage.onChanged 更新 iframe。
  await chrome.storage.session.remove(PENDING_TORRENT_KEY);
  await chrome.storage.session.set({ [PENDING_UPLOAD_KEY]: pending });
  return ensureUploadSurfaceOpen(requestId, windowId);
}

async function beginUploadInspection(payload, windowId) {
  const requestId = createUploadRequestId();
  const pending = {
    id: requestId,
    targets: payload.targets,
    phase: 'preparing',
    createdAt: Date.now(),
  };
  await chrome.storage.session.remove(PENDING_TORRENT_KEY);
  await chrome.storage.session.set({ [PENDING_UPLOAD_KEY]: pending });
  const surfaceResult = await ensureUploadSurfaceOpen(requestId, windowId);
  return { requestId, windowResult: surfaceResult };
}

function concatChunks(chunks, total) {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length))
    );
  }
  return btoa(binary);
}

async function cancelResponseBody(response) {
  try {
    if (response && response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    }
  } catch (error) {
    // 已经读完或被浏览器回收时忽略。
  }
}

async function requestLinkInspectionPermission(link) {
  try {
    if (!chrome.permissions || typeof chrome.permissions.request !== 'function') {
      return false;
    }
    const url = new URL(link);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    // 必须在右键用户手势的同步调用栈里发起 request，浏览器才会显示授权提示。
    const granted = await chrome.permissions.request({
      origins: [`${url.protocol}//${url.hostname}/*`],
    });
    return granted === true;
  } catch (error) {
    // 用户拒绝、非手势调用或该站点无法授权时退回旧的“直接发链接”。
    return false;
  }
}

/*
 * 读取用户右键的 http(s) 目标：
 * - 明确的种子响应（Content-Type=application/x-bittorrent、文件名 .torrent 或 URL
 *   以 .torrent 结尾）必须下载完整字节并验证是 bencode 种子；
 * - 其他响应只窥探开头，不是种子立即取消并回到普通链接发送；
 * - 超过 3 MB 的非种子响应不会下载完整内容；声明为种子但超限则报错不发送。
 */
async function inspectLinkForTorrentWithSignal(link, signal) {
  let response;
  try {
    response = await fetch(link, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal,
    });
  } catch (error) {
    return { kind: 'link' };
  }
  if (!response.ok || !response.body) {
    await cancelResponseBody(response);
    return { kind: 'link' };
  }

  const contentType = (response.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const disposition = response.headers.get('content-disposition') || '';
  const headerName = XLRemoteLinks.filenameFromContentDisposition(disposition);
  let urlSaysTorrent = false;
  try {
    urlSaysTorrent = /\.torrent$/i.test(new URL(link).pathname);
  } catch (error) {
    urlSaysTorrent = false;
  }
  const hinted =
    contentType === 'application/x-bittorrent' ||
    /\.torrent$/i.test(headerName.trim()) ||
    urlSaysTorrent;
  const clearlyWebPage =
    /^(?:text\/(?:html|css|javascript|xml)|application\/(?:xhtml\+xml|json|javascript|ecmascript|xml))/.test(
      contentType
    );

  if (clearlyWebPage && !hinted) {
    // 普通网页/接口响应不是附件，不读取正文。
    await cancelResponseBody(response);
    return { kind: 'link' };
  }

  const declaredLength = Number(response.headers.get('content-length'));
  if (
    hinted &&
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_TORRENT_BYTES
  ) {
    await cancelResponseBody(response);
    return {
      kind: 'error',
      message: `这个种子附件约 ${(declaredLength / 1024 / 1024).toFixed(1)} MB，超过 3 MB 限制，未发送。`,
    };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let sniffed = hinted;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || !value.byteLength) {
        continue;
      }
      total += value.byteLength;
      if (total > MAX_TORRENT_BYTES) {
        try {
          await reader.cancel();
        } catch (error) {
          // 忽略取消时的异常。
        }
        return {
          kind: 'error',
          message: '这个种子附件超过 3 MB 限制，未发送。',
        };
      }
      chunks.push(value);
      if (!sniffed && total >= 8192) {
        if (
          !XLRemoteLinks.looksLikeTorrentPrefix(concatChunks(chunks, total))
        ) {
          try {
            await reader.cancel();
          } catch (error) {
            // 忽略取消时的异常。
          }
          return { kind: 'link' };
        }
        sniffed = true;
      }
    }
  } catch (error) {
    return { kind: 'link' };
  }

  if (total === 0) {
    return { kind: 'link' };
  }
  const bytes = concatChunks(chunks, total);
  if (!XLRemoteLinks.looksLikeTorrentBytes(bytes)) {
    if (hinted) {
      return {
        kind: 'error',
        message: '下载到的附件不是有效的 BitTorrent 种子文件，未发送。',
      };
    }
    return { kind: 'link' };
  }
  const name = XLRemoteLinks.normalizeTorrentFilename(headerName, link);
  return { kind: 'torrent', name, bytes };
}

async function inspectLinkForTorrent(link) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), INSPECTION_TIMEOUT_MS);
  try {
    return await inspectLinkForTorrentWithSignal(link, controller.signal);
  } catch (error) {
    // 授权/读取超时或连接中断时按普通链接发送，避免界面永久停在“正在检查”。
    return { kind: 'link' };
  } finally {
    clearTimeout(timeout);
    if (!controller.signal.aborted) {
      controller.abort();
    }
  }
}

async function finishUploadInspection(requestId, inspection) {
  const stored = await chrome.storage.session.get(PENDING_UPLOAD_KEY);
  const current = stored[PENDING_UPLOAD_KEY];
  if (
    !current ||
    current.id !== requestId ||
    current.phase !== 'preparing'
  ) {
    // 用户已发起更新的右键请求或关闭了窗口：丢弃旧的检查结果。
    return;
  }

  if (inspection.kind === 'torrent') {
    const size = inspection.bytes.byteLength;
    await chrome.storage.session.set({
      [PENDING_TORRENT_KEY]: {
        requestId,
        name: inspection.name,
        size,
        mime: 'application/x-bittorrent',
        data: bytesToBase64(inspection.bytes),
      },
      [PENDING_UPLOAD_KEY]: Object.assign({}, current, {
        phase: 'pending',
        mode: 'torrent',
        torrent: { name: inspection.name, size },
      }),
    });
    return;
  }

  if (inspection.kind === 'error') {
    await chrome.storage.session.set({
      [PENDING_UPLOAD_KEY]: Object.assign({}, current, {
        phase: 'error',
        error: inspection.message,
      }),
    });
    return;
  }

  // 不是种子（普通下载直链、网页等）：按 v1.7 的原方式发送原始链接。
  await chrome.storage.session.set({
    [PENDING_UPLOAD_KEY]: Object.assign({}, current, { phase: 'pending' }),
  });
}

// 原生 action popup 里的迅雷 iframe 不是标签页，Chrome 不会给这类内容脚本 sender.tab。
// 用同源发送地址中的 xldl_send 标记（必须等于 pending.id）确认消息来自本次原生面板；
// 独立发送窗口仍严格按 sender.tab.windowId 与后台记录的窗口 ID 匹配。
function isNativeUploadPopupSender(sender, requestId) {
  if (!sender || sender.tab || typeof sender.url !== 'string') {
    return false;
  }
  try {
    const url = new URL(sender.url);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'pan.xunlei.com' &&
      (url.pathname === '/yc' || url.pathname.startsWith('/yc/')) &&
      url.searchParams.get('xldl_send') === requestId
    );
  } catch (error) {
    return false;
  }
}

async function buildUploadInstruction(message, sender) {
  if (!message || typeof message.requestId !== 'string' || !sender) {
    return { active: false };
  }
  const hasTab = Boolean(sender.tab);
  const senderWindowId = hasTab ? sender.tab.windowId : undefined;
  if (
    (hasTab && typeof senderWindowId !== 'number') ||
    (!hasTab && !isNativeUploadPopupSender(sender, message.requestId))
  ) {
    return { active: false };
  }

  const stored = await chrome.storage.session.get([
    PENDING_UPLOAD_KEY,
    UPLOAD_WINDOW_KEY,
  ]);
  const pending = stored[PENDING_UPLOAD_KEY];
  const ownerId =
    typeof uploadWindowTracked === 'number'
      ? uploadWindowTracked
      : stored[UPLOAD_WINDOW_KEY];

  if (!pending) {
    return { active: false, retry: true };
  }
  if (hasTab) {
    if (typeof ownerId !== 'number' || senderWindowId !== ownerId) {
      return { active: false, retry: true };
    }
  } else if (!isNativeUploadPopupSender(sender, pending.id)) {
    return { active: false };
  }
  if (
    pending.id !== message.requestId ||
    !Array.isArray(pending.targets) ||
    pending.targets.length === 0
  ) {
    return { active: false };
  }
  if (pending.phase === 'success' || pending.phase === 'error') {
    return { active: false };
  }
  if (pending.phase === 'preparing') {
    return { active: false, retry: true };
  }

  const targetLink =
    pending.mode === 'torrent' ? '' : pending.targets.join('\n');
  return {
    active: true,
    phase: pending.phase,
    targets: pending.targets,
    mode: pending.mode || 'link',
    torrent: pending.torrent || null,
    detail: pending.detail || '',
    uploadUrl: XLRemoteLinks.buildUploadUrl(targetLink, pending.id),
  };
}

async function updateUploadPhase(message, sender) {
  if (
    !message ||
    typeof message.requestId !== 'string' ||
    !ALLOWED_UPLOAD_PHASES.has(message.phase) ||
    !sender
  ) {
    return { ok: false };
  }
  const stored = await chrome.storage.session.get([
    PENDING_UPLOAD_KEY,
    UPLOAD_WINDOW_KEY,
  ]);
  const pending = stored[PENDING_UPLOAD_KEY];
  if (
    !pending ||
    pending.id !== message.requestId ||
    !Array.isArray(pending.targets) ||
    pending.targets.length === 0 ||
    pending.phase === 'success' ||
    pending.phase === 'error'
  ) {
    return { ok: false };
  }
  const hasTab = Boolean(sender.tab);
  const ownerId =
    typeof uploadWindowTracked === 'number'
      ? uploadWindowTracked
      : stored[UPLOAD_WINDOW_KEY];
  if (hasTab) {
    if (typeof ownerId !== 'number' || sender.tab.windowId !== ownerId) {
      return { ok: false };
    }
  } else if (!isNativeUploadPopupSender(sender, message.requestId)) {
    return { ok: false };
  }

  const detail = message.detail ? String(message.detail).slice(0, 300) : '';
  if (pending.phase === message.phase && (pending.detail || '') === detail) {
    return { ok: true, phase: pending.phase };
  }
  const next = Object.assign({}, pending, { phase: message.phase });
  if (detail) {
    next.detail = detail;
  } else {
    delete next.detail;
  }
  await chrome.storage.session.set({ [PENDING_UPLOAD_KEY]: next });
  if (message.phase === 'success' || message.phase === 'error') {
    await chrome.storage.session.remove(PENDING_TORRENT_KEY);
  }
  return { ok: true, phase: message.phase };
}

async function getTorrentFileForInstruction(message, sender) {
  const instruction = await buildUploadInstruction(message, sender);
  if (
    !instruction.active ||
    instruction.mode !== 'torrent' ||
    !instruction.torrent
  ) {
    return { ok: false };
  }
  const stored = await chrome.storage.session.get(PENDING_TORRENT_KEY);
  const file = stored[PENDING_TORRENT_KEY];
  if (
    !file ||
    file.requestId !== message.requestId ||
    typeof file.data !== 'string'
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    name: file.name,
    size: file.size,
    mime: file.mime || 'application/x-bittorrent',
    data: file.data,
  };
}

async function handleUploadMessage(message, sender) {
  if (!message || typeof message.type !== 'string') {
    return { ok: false };
  }
  if (message.type === 'remote-upload:heartbeat') {
    return enqueueUploadOperation(() => buildUploadInstruction(message, sender));
  }
  if (message.type === 'remote-upload:phase') {
    return enqueueUploadOperation(() => updateUploadPhase(message, sender));
  }
  if (message.type === 'remote-upload:get-torrent') {
    return enqueueUploadOperation(() =>
      getTorrentFileForInstruction(message, sender)
    );
  }
  return { ok: false };
}

function resolveUploadTargets(info) {
  const linkUrl = typeof info.linkUrl === 'string' ? info.linkUrl.trim() : '';
  if (linkUrl && XLRemoteLinks.isSupportedLink(linkUrl)) {
    return { targets: [linkUrl] };
  }
  const parsed = XLRemoteLinks.parseText(info.selectionText || '');
  if (parsed.total > XLRemoteLinks.MAX_LINKS) {
    return {
      error: `识别到 ${parsed.total} 个链接，一次最多发送 ${XLRemoteLinks.MAX_LINKS} 个，请减少后重试。`,
    };
  }
  if (parsed.targets.length > 0) {
    return { targets: parsed.targets };
  }
  return {
    error:
      '没有识别到可发送的链接。请右键点击种子或下载链接，或先选中链接文字再右键（也支持裸的 40 位种子哈希）。',
  };
}

async function sendToRemoteDownload(info) {
  const payload = resolveUploadTargets(info || {});
  const windowId =
    info && Number.isInteger(info.windowId) ? info.windowId : null;
  if (payload.error) {
    return enqueueUploadOperation(() =>
      deliverUploadRequest(payload, windowId)
    );
  }
  const candidate = payload.targets.length === 1 ? payload.targets[0] : '';
  if (!/^https?:\/\//i.test(candidate)) {
    return enqueueUploadOperation(() =>
      deliverUploadRequest(payload, windowId)
    );
  }

  // 只对用户右键/选中的单个 http(s) 链接尝试识别附件。首次访问某站点时
  // 浏览器会弹出该站点的可选访问权限；拒绝后仍按原链接发送，不影响旧用法。
  const granted = await requestLinkInspectionPermission(candidate);
  if (!granted) {
    return enqueueUploadOperation(() =>
      deliverUploadRequest(payload, windowId)
    );
  }

  const started = await enqueueUploadOperation(() =>
    beginUploadInspection(payload, windowId)
  );
  const inspection = await inspectLinkForTorrent(candidate).catch(() => ({
    kind: 'link',
  }));
  await enqueueUploadOperation(() =>
    finishUploadInspection(started.requestId, inspection)
  );
  return started.windowResult;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    !message ||
    typeof message.type !== 'string' ||
    !message.type.startsWith('remote-upload:')
  ) {
    return undefined;
  }
  handleUploadMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.error('[迅雷远程下载] 处理发送状态失败', error);
      sendResponse({ ok: false, active: false });
    });
  return true;
});

const SEND_LINK_MENU_ID = 'send-link-to-remote-download';

chrome.runtime.onInstalled.addListener(() => {
  // 清理旧版本可能遗留的菜单（尤其是 v1.9.x 的“打开常驻小窗”入口）。
  chrome.contextMenus.removeAll(() => {
    try {
      chrome.contextMenus.create(
        {
          id: SEND_LINK_MENU_ID,
          title: '发送到迅雷远程下载',
          contexts: ['link', 'selection'],
        },
        () => {
          // 扩展重新加载时同 id 的菜单可能已存在，忽略重复创建错误即可。
          void chrome.runtime.lastError;
        }
      );
    } catch (error) {
      console.error('[迅雷远程下载] 创建右键菜单失败', error);
    }
  });
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== SEND_LINK_MENU_ID) {
    return;
  }
  sendToRemoteDownload(info).catch((error) => {
    console.error('[迅雷远程下载] 发送链接失败', error);
  });
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (uploadWindowTracked === windowId) {
    uploadWindowTracked = null;
  }
  enqueueUploadOperation(async () => {
    const stored = await chrome.storage.session.get(UPLOAD_WINDOW_KEY);
    if (stored[UPLOAD_WINDOW_KEY] === windowId) {
      await chrome.storage.session.remove([
        UPLOAD_WINDOW_KEY,
        UPLOAD_SESSION_KEY,
        PENDING_UPLOAD_KEY,
        PENDING_TORRENT_KEY,
      ]);
    }
  }).catch((error) => {
    console.error('[迅雷远程下载] 清理发送窗口记录失败', error);
  });
});
