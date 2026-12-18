'use strict';

/*
 * v2.0.0：作为 action 的 default_popup，由 Chrome 原生锚定在工具栏按钮下方显示/收起。
 * - 先把同步快照（或中性品牌底图）画出来，等第一帧提交后再加载官方 iframe。
 *   Chrome 会等待正在导航的跨域子 frame，立即设置 frame.src 会把整个原生弹窗的
 *   首帧拖到官方页面 load 之后；延后加载可把这段时间留给首帧显示。
 * - 已登录界面快照同时镜像到扩展自己的 localStorage；下次打开时同步读取、同步写入
 *   预览 iframe，赶在浏览器第一次绘制前呈现完整界面，不再先闪一下品牌底图。
 * - 镜像带快照标识，必须与后台写入 action popup 地址的标识一致才可同步绘制。
 *   退出登录、切换账号或快照更新发生在面板关闭期间时，旧镜像会直接失效，
 *   不会先被画到屏幕上，再由异步检查撤下。
 * - 官方 iframe 不急着在 load 时揭开，等页面内容脚本确认官方页已经真正渲染后再切换；
 *   断网/超时才显示错误提示。
 * - 官方登录态、设备与任务列表始终联网实时获取，快照只用于首帧呈现。
 * - 左键由 Chrome 直接打开本页；右键发送时后台临时把 action 的 popup 指向上传页，
 *   一次调用直接打开 upload.html，不再先打开本页再跳转。
 *
 * 保持 v1.4.0 的隔离方式：顶层是 chrome-extension:// 扩展页，官方页在
 * https://pan.xunlei.com/yc 的 iframe 内，其他扩展不会把工具条注入这个面板。
 */
const REMOTE_URL = 'https://pan.xunlei.com/yc';
const LOAD_TIMEOUT_MS = 20000;
const PENDING_UPLOAD_KEY = 'pendingUpload';
const SNAPSHOT_KEY = 'remoteUiSnapshot';
const SNAPSHOT_VERSION = 1;
const MAX_SNAPSHOT_LENGTH = 2 * 1024 * 1024;
const SNAPSHOT_MIRROR_KEY = 'remoteUiSnapshotMirrorV1';
const SNAPSHOT_MIRROR_FORMAT = 2;
const SNAPSHOT_QUERY_PARAM = 'snapshot';
const REMOTE_READY_MESSAGE = 'xldlRemoteRendered';
const READY_FALLBACK_MS = 900;
const DESIGN_WIDTH = 400;
const DESIGN_HEIGHT = 550 / 0.85; // ≈ 647.06

const frame = document.getElementById('remote-frame');
const preview = document.getElementById('instant-preview');
const snapshotFrame = document.getElementById('instant-snapshot');
const status = document.getElementById('status');
const statusTitle = document.getElementById('status-title');
const statusDetail = document.getElementById('status-detail');
const statusActions = document.getElementById('status-actions');
const retryButton = document.getElementById('retry-button');
const openTabButton = document.getElementById('open-tab-button');
const currentMirrorToken =
  new URLSearchParams(window.location.search).get(SNAPSHOT_QUERY_PARAM) ||
  'none';

let loadTimer = 0;
let probeController = null;
let probeFailed = false;
let awaitingRemote = false;
let revealTimer = 0;
let remoteLoadStarted = false;
let remoteLoadPending = false;

function setStatus(mode, title, detail) {
  window.clearTimeout(loadTimer);
  status.classList.toggle('is-error', mode === 'error');
  if (mode === 'loading') {
    // 加载时不显示任何提示：保留真实界面占位，由后台静默刷新。
    status.hidden = true;
    preview.hidden = false;
    return;
  }
  if (mode === 'loaded') {
    awaitingRemote = false;
    window.clearTimeout(revealTimer);
    status.hidden = true;
    preview.hidden = true;
    return;
  }
  awaitingRemote = false;
  window.clearTimeout(revealTimer);
  preview.hidden = true;
  status.hidden = false;
  statusTitle.textContent = title;
  statusDetail.textContent = detail || '';
  statusDetail.hidden = !detail;
  statusActions.hidden = mode !== 'error';
}

function startTimer() {
  window.clearTimeout(loadTimer);
  loadTimer = window.setTimeout(() => {
    setStatus('error', '远程设备页面加载超时', '请检查网络连接后重试，或在新标签页中打开。');
  }, LOAD_TIMEOUT_MS);
}

function isPreviewableSnapshot(snapshot) {
  if (
    !snapshot ||
    snapshot.version !== SNAPSHOT_VERSION ||
    typeof snapshot.url !== 'string' ||
    typeof snapshot.html !== 'string' ||
    snapshot.html.length > MAX_SNAPSHOT_LENGTH ||
    !snapshot.html.startsWith('<!doctype html>')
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

function fitElement(element) {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  // cover：官方设计稿等比铺满 371×600，不留下两侧或上下白边。
  const scale = Math.max(viewportWidth / DESIGN_WIDTH, viewportHeight / DESIGN_HEIGHT);
  const offsetX = (viewportWidth - DESIGN_WIDTH * scale) / 2;
  const offsetY = (viewportHeight - DESIGN_HEIGHT * scale) / 2;
  element.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
}

function fitFrame() {
  fitElement(frame);
  fitElement(snapshotFrame);
}

function mirrorTokenForSnapshot(snapshot) {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    typeof snapshot.capturedAt !== 'number' ||
    !Number.isFinite(snapshot.capturedAt) ||
    typeof snapshot.html !== 'string' ||
    !snapshot.html
  ) {
    return 'none';
  }
  return `s${Math.trunc(snapshot.capturedAt)}-${snapshot.html.length}`;
}

function readMirroredSnapshot() {
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_MIRROR_KEY);
    if (!raw) {
      return null;
    }
    const mirrored = JSON.parse(raw);
    if (
      !mirrored ||
      mirrored.format !== SNAPSHOT_MIRROR_FORMAT ||
      mirrored.token !== currentMirrorToken
    ) {
      // 后台标记权威快照已更新/清除：旧镜像不再参与首帧。
      return null;
    }
    const snapshot = mirrored.snapshot;
    return isPreviewableSnapshot(snapshot) ? snapshot : null;
  } catch (error) {
    return null;
  }
}

function writeMirroredSnapshot(snapshot) {
  try {
    window.localStorage.setItem(
      SNAPSHOT_MIRROR_KEY,
      JSON.stringify({
        format: SNAPSHOT_MIRROR_FORMAT,
        token: mirrorTokenForSnapshot(snapshot),
        snapshot,
      })
    );
  } catch (error) {
    // 本地镜像写入失败时，仍可从 chrome.storage.local 异步恢复。
  }
}

function forgetMirroredSnapshot() {
  try {
    window.localStorage.removeItem(SNAPSHOT_MIRROR_KEY);
  } catch (error) {
    // ignore
  }
}

function paintSnapshotSynchronously(snapshot) {
  try {
    fitFrame();
    const doc = snapshotFrame.contentDocument;
    if (!doc) {
      return false;
    }
    doc.open();
    doc.write(snapshot.html);
    doc.close();
    preview.classList.add('has-snapshot');
    return true;
  } catch (error) {
    return false;
  }
}

function paintSnapshotAsync(snapshot) {
  fitFrame();
  snapshotFrame.addEventListener(
    'load',
    () => {
      if (snapshotFrame.srcdoc) {
        preview.classList.add('has-snapshot');
      }
    },
    { once: true }
  );
  snapshotFrame.srcdoc = snapshot.html;
}

function primeMirroredPreview() {
  const snapshot = readMirroredSnapshot();
  if (!snapshot) {
    return false;
  }
  return paintSnapshotSynchronously(snapshot);
}

async function restoreCachedPreview() {
  try {
    const stored = await chrome.storage.local.get(SNAPSHOT_KEY);
    const snapshot = stored[SNAPSHOT_KEY];
    if (!isPreviewableSnapshot(snapshot)) {
      forgetMirroredSnapshot();
      // 镜像可能比 chrome.storage 滞后（例如面板关闭期间官方页已退出登录并清掉
      // 快照）；权威缓存不存在时立刻撤下同步镜像，避免继续展示旧账号界面。
      preview.classList.remove('has-snapshot');
      return;
    }
    writeMirroredSnapshot(snapshot);
    // 同步镜像已经画出同一份或更早的已登录界面时，不重复打开预览 iframe；
    // chrome.storage 中刚到的更新留给下一次打开使用，避免在首帧中再闪一次。
    if (!preview.classList.contains('has-snapshot')) {
      if (!paintSnapshotSynchronously(snapshot)) {
        paintSnapshotAsync(snapshot);
      }
    }
  } catch (error) {
    // 读取不到/损坏时继续显示中性品牌背景，不影响在线界面。
  }
}

async function loadRemotePage() {
  if (probeController) {
    probeController.abort();
  }
  probeController = new AbortController();
  const { signal } = probeController;
  probeFailed = false;
  awaitingRemote = true;
  window.clearTimeout(revealTimer);

  setStatus('loading');
  startTimer();

  // 立即后台加载官方页；等待期间用户看到的是真实界面占位。
  frame.src = REMOTE_URL;

  try {
    // no-cors 探测只判断网络是否可达，不读取响应内容；与 iframe 并行。
    await fetch(REMOTE_URL, { mode: 'no-cors', cache: 'no-store', signal });
  } catch (error) {
    if (signal.aborted) {
      return;
    }
    probeFailed = true;
    setStatus('error', '无法连接到迅雷服务器', '请检查网络连接后重试，或在新标签页中打开。');
  }
}

function scheduleRemoteLoad() {
  if (remoteLoadStarted || remoteLoadPending) {
    return;
  }
  remoteLoadPending = true;
  let fallbackId = 0;
  let delayId = 0;
  const begin = () => {
    if (remoteLoadStarted) {
      return;
    }
    remoteLoadPending = false;
    remoteLoadStarted = true;
    window.clearTimeout(fallbackId);
    window.clearTimeout(delayId);
    // 此时首帧已经请求提交；官方页随后正常加载，实时登录、设备与任务不受影响。
    loadRemotePage();
  };
  // rAF 保证先让浏览器完成首帧绘制；定时器避免窗口在后台等情况下 rAF 不触发。
  fallbackId = window.setTimeout(begin, 160);
  window.requestAnimationFrame(() => {
    delayId = window.setTimeout(begin, 0);
  });
}

frame.addEventListener('load', () => {
  if (probeFailed || !awaitingRemote) {
    return;
  }
  // load 只说明外壳文档加载完，官方 SPA 还可能正在渲染空骨架。正常情况下由
  // remote-snapshot.js 的 xldlRemoteRendered 信号揭开；这里只做兼容兜底。
  window.clearTimeout(revealTimer);
  revealTimer = window.setTimeout(() => {
    if (!probeFailed && awaitingRemote) {
      setStatus('loaded');
    }
  }, READY_FALLBACK_MS);
});

retryButton.addEventListener('click', loadRemotePage);

openTabButton.addEventListener('click', () => {
  chrome.tabs.create({ url: REMOTE_URL });
  window.close();
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (
    !message ||
    message.type !== REMOTE_READY_MESSAGE ||
    !awaitingRemote ||
    probeFailed ||
    typeof sender.url !== 'string' ||
    !sender.url.startsWith('https://pan.xunlei.com/yc')
  ) {
    return;
  }
  setStatus('loaded');
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[SNAPSHOT_KEY]) {
    return;
  }
  const next = changes[SNAPSHOT_KEY].newValue;
  if (isPreviewableSnapshot(next)) {
    writeMirroredSnapshot(next);
  } else {
    forgetMirroredSnapshot();
  }
});

async function boot() {
  if (!preview.classList.contains('has-snapshot')) {
    await restoreCachedPreview();
  }
  scheduleRemoteLoad();
}

const mirroredPreviewPainted = primeMirroredPreview();
window.addEventListener('resize', fitFrame);
if (mirroredPreviewPainted) {
  // 首帧已经从同步镜像画出；后台恢复并开始刷新，不再等待 storage.session 交接。
  restoreCachedPreview();
  scheduleRemoteLoad();
} else {
  boot();
}
