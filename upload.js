'use strict';

/*
 * 右键发送面板（upload.html）的扩展壳：默认用于独立窗口，?surface=popup 时
 * 由后台直接作为 action popup 打开，与左键主页同为 371×600 的原生工具栏弹窗。
 * 需要用户交互时收起扩展状态栏并去掉周边留白，让官方界面等比铺满整个原生弹窗，
 * 不再保留两侧空白；准备中/错误状态仍显示紧凑状态栏。
 * - 从 storage.session 读取 background 写入的 pendingUpload，按状态展示顶部提示。
 * - 每个新请求生成带 taskLink + xldl_send 标记的官方地址；同一请求的状态更新不重载 iframe。
 * - 官方页面在本机 400×647.06 的设计尺寸上等比缩放居中，窗口拖动后仍完整显示。
 * - 普通校验错误 / 断网 / 手动处理中状态由此处反馈；真正的链接解析和任务创建由官方页面完成。
 */

const PENDING_UPLOAD_KEY = 'pendingUpload';
const DESIGN_WIDTH = 400;
const DESIGN_HEIGHT = 647.06;
const STAGE_GUTTER = 24;
const FOCUS_GUTTER = 0;
const FOCUS_PHASES = new Set([
  'login',
  'parsing',
  'confirming',
  'selection',
  'submitting',
  'success',
  'manual',
]);
const isActionPopupSurface =
  new URLSearchParams(window.location.search).get('surface') === 'popup';
if (isActionPopupSurface) {
  document.documentElement.classList.add('surface-action-popup');
}

const STATUS_BY_PHASE = {
  preparing: {
    state: 'pending',
    badge: '正在检查',
    title: '正在检查下载链接…',
    detail: '如果是需要下载的种子附件，会先取得 .torrent 文件再交给迅雷。',
  },
  pending: {
    state: 'pending',
    badge: '正在发送',
    title: '正在发送到远程下载…',
    detail: '正在打开迅雷官方发送页，请稍候。',
  },
  login: {
    state: 'login',
    badge: '等待登录',
    title: '请先登录迅雷账号',
    detail: '登录完成后会自动继续发送，无需再次右键。',
  },
  parsing: {
    state: 'parsing',
    badge: '正在处理',
    title: '正在解析下载链接…',
    detail: '链接已交给迅雷官方页面处理，正在等待下载确认。',
  },
  confirming: {
    state: 'manual',
    badge: '等待确认',
    title: '请选择要下载的文件',
    detail: '在下方迅雷确认框里勾选需要的文件，再点击「立即下载」。',
  },
  selection: {
    state: 'manual',
    badge: '等待勾选',
    title: '请先勾选要下载的文件',
    detail: '请勾选文件（可点「全选」），再点「立即下载」',
  },
  submitting: {
    state: 'submitting',
    badge: '正在创建',
    title: '正在创建远程下载任务…',
    detail: '已确认下载内容，请稍候。',
  },
  success: {
    state: 'success',
    badge: '已完成',
    title: '已发送到迅雷远程下载',
    detail: '任务已创建，可在 NAS 或迅雷 App 中查看下载进度。',
  },
  manual: {
    state: 'manual',
    badge: '需要确认',
    title: '请在迅雷页面完成确认',
    detail: '请查看迅雷页面中的链接或下载确认框。',
  },
  error: {
    state: 'error',
    badge: '发送失败',
    title: '发送失败',
    detail: '迅雷官方页面返回了错误，请检查链接后重试。',
  },
};

const app = document.getElementById('app');
const stage = document.getElementById('stage');
const frame = document.getElementById('remote-frame');
const phaseBadge = document.getElementById('phase-badge');
const statusTitle = document.getElementById('status-title');
const statusDetail = document.getElementById('status-detail');
const closeButton = document.getElementById('close-button');
const overlay = document.getElementById('overlay');
const overlayIcon = document.getElementById('overlay-icon');
const overlayTitle = document.getElementById('overlay-title');
const overlayDetail = document.getElementById('overlay-detail');
const overlayAction = document.getElementById('overlay-action');
const stageTip = document.getElementById('stage-tip');

let pending = null;
let overlayHandler = null;
let offline = false;
let focusStage = false;

function fitFrame() {
  const viewportWidth = stage.clientWidth;
  const viewportHeight = stage.clientHeight;
  if (!viewportWidth || !viewportHeight) {
    return;
  }
  const gutter = isActionPopupSurface
    ? (focusStage ? FOCUS_GUTTER : 6)
    : STAGE_GUTTER;
  const availableWidth = Math.max(1, viewportWidth - gutter);
  const availableHeight = Math.max(1, viewportHeight - gutter);
  const scale = Math.min(
    availableWidth / DESIGN_WIDTH,
    availableHeight / DESIGN_HEIGHT
  );
  const offsetX = (viewportWidth - DESIGN_WIDTH * scale) / 2;
  const offsetY = (viewportHeight - DESIGN_HEIGHT * scale) / 2;
  frame.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
}

function showOverlay(options) {
  overlayIcon.textContent = options.icon || '!';
  overlayTitle.textContent = options.title;
  overlayDetail.textContent = options.detail;
  overlayAction.textContent = options.actionLabel;
  overlayHandler = options.onAction;
  overlay.hidden = false;
}

function hideOverlay() {
  overlay.hidden = true;
  overlayHandler = null;
}

function setStageTip(text) {
  stageTip.textContent = text || '';
  stageTip.hidden = !text;
}

function setFocusStage(enabled) {
  const next = Boolean(enabled) && isActionPopupSurface;
  if (focusStage === next) {
    return;
  }
  focusStage = next;
  document.documentElement.classList.toggle('is-focus-stage', focusStage);
  requestAnimationFrame(fitFrame);
}

function setHeader(status) {
  app.dataset.state = status.state;
  phaseBadge.textContent = status.badge;
  statusTitle.textContent = status.title;
  statusDetail.textContent = status.detail;
}

function resetFrame() {
  frame.removeAttribute('src');
  frame.dataset.requestId = '';
  frame.classList.remove('is-ready');
  stage.classList.remove('is-ready');
}

function loadFrame(request) {
  // 种子附件模式不把论坛附件地址交给官方预填，避免官方先把它解析成普通文件；
  // 官方上传页加载后由 upload-agent.js 通过本地上传入口注入 .torrent 字节。
  const targetLink =
    request.mode === 'torrent' ? '' : request.targets.join('\n');
  frame.dataset.requestId = request.id;
  frame.classList.remove('is-ready');
  stage.classList.remove('is-ready');
  frame.src = XLRemoteLinks.buildUploadUrl(targetLink, request.id);
}

function render() {
  setStageTip('');
  if (!pending) {
    setFocusStage(false);
    setHeader(STATUS_BY_PHASE.pending);
    resetFrame();
    showOverlay({
      icon: '…',
      title: '还没有待发送的链接',
      detail: '请在网页上右键点击种子或下载链接，选择“发送到迅雷远程下载”。',
      actionLabel: '关闭窗口',
      onAction: () => window.close(),
    });
    return;
  }

  const baseStatus =
    STATUS_BY_PHASE[pending.phase] || STATUS_BY_PHASE.pending;
  const status = Object.assign({}, baseStatus);
  if (pending.detail && (pending.phase === 'manual' || pending.phase === 'error')) {
    status.detail = pending.detail;
  }
  if (pending.mode === 'torrent' && pending.phase === 'pending') {
    status.detail = '种子附件已下载完成，正在交给迅雷官方页面处理。';
  }
  if (pending.mode === 'torrent' && pending.phase === 'parsing') {
    status.detail = '种子附件已交给迅雷官方页面解析，请稍候。';
  }
  setHeader(status);

  // 右键识别阶段就被拒绝（不支持协议、空选区、超过 50 个等）。
  if (pending.phase === 'error' && pending.error) {
    setFocusStage(false);
    resetFrame();
    showOverlay({
      icon: '!',
      title: '没有发送成功',
      detail: pending.error,
      actionLabel: '知道了',
      onAction: () => window.close(),
    });
    return;
  }

  if (!Array.isArray(pending.targets) || pending.targets.length === 0) {
    setFocusStage(false);
    resetFrame();
    showOverlay({
      icon: '!',
      title: '链接内容为空',
      detail: '请重新右键点击种子或下载链接后再试。',
      actionLabel: '知道了',
      onAction: () => window.close(),
    });
    return;
  }

  // 官方页面已经返回明确错误：遮罩展示官方提示，避免用户继续等待。
  if (pending.phase === 'error') {
    setFocusStage(false);
    showOverlay({
      icon: '!',
      title: '迅雷没有接受这个链接',
      detail: pending.detail || STATUS_BY_PHASE.error.detail,
      actionLabel: '关闭窗口',
      onAction: () => window.close(),
    });
    return;
  }

  if (pending.phase === 'success') {
    setFocusStage(true);
    hideOverlay();
    return;
  }

  if (pending.phase === 'preparing') {
    setFocusStage(false);
    resetFrame();
    hideOverlay();
    return;
  }

  if (offline || !navigator.onLine) {
    setFocusStage(false);
    app.dataset.state = 'error';
    phaseBadge.textContent = '网络已断开';
    statusTitle.textContent = '无法连接到迅雷服务器';
    statusDetail.textContent = '请检查网络连接，恢复后会自动继续。';
    showOverlay({
      icon: '!',
      title: '网络连接已断开',
      detail: '恢复网络后会自动重试；也可以检查网络后点击下方按钮。',
      actionLabel: '重试',
      onAction: retryAfterOffline,
    });
    return;
  }

  setFocusStage(FOCUS_PHASES.has(pending.phase));
  hideOverlay();
  if (pending.phase === 'selection' || pending.phase === 'manual') {
    setStageTip(status.detail);
  }
  if (frame.dataset.requestId !== pending.id) {
    loadFrame(pending);
  }
}

function retryAfterOffline() {
  if (!navigator.onLine) {
    showOverlay({
      icon: '!',
      title: '网络仍然不可用',
      detail: '请检查网络连接，恢复后再点击“重试”。',
      actionLabel: '重试',
      onAction: retryAfterOffline,
    });
    return;
  }
  offline = false;
  if (pending && Array.isArray(pending.targets) && pending.targets.length > 0 && pending.phase !== 'error') {
    loadFrame(pending);
    render();
  }
}

frame.addEventListener('load', () => {
  if (!pending || pending.phase === 'error' || offline || !navigator.onLine) {
    return;
  }
  frame.classList.add('is-ready');
  stage.classList.add('is-ready');
});

overlayAction.addEventListener('click', () => {
  if (typeof overlayHandler === 'function') {
    overlayHandler();
  }
});

closeButton.addEventListener('click', () => {
  window.close();
});

window.addEventListener('offline', () => {
  offline = true;
  render();
});

window.addEventListener('online', () => {
  offline = false;
  if (pending && Array.isArray(pending.targets) && pending.targets.length > 0 && pending.phase !== 'error') {
    loadFrame(pending);
  }
  render();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'session' || !Object.prototype.hasOwnProperty.call(changes, PENDING_UPLOAD_KEY)) {
    return;
  }
  pending = changes[PENDING_UPLOAD_KEY].newValue || null;
  render();
});

window.addEventListener('resize', fitFrame);
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(fitFrame).observe(stage);
}
fitFrame();
offline = !navigator.onLine;
chrome.storage.session
  .get(PENDING_UPLOAD_KEY)
  .then((stored) => {
    pending = stored[PENDING_UPLOAD_KEY] || null;
    render();
    fitFrame();
  })
  .catch(() => {
    pending = null;
    render();
  });
