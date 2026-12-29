'use strict';

/*
 * 迅雷官方页面里的发送代理（只对带 xldl_send 标记的发送窗口 iframe 生效）。
 *
 * 用户右键“发送到迅雷远程下载”后，后台打开 upload.html，其中的官方页面地址带：
 *   taskLink=<链接>&xldl_send=<本次请求 ID>
 * 标记会原样保留在官方登录重定向里。普通打开迅雷页面的地址没有该标记，脚本直接退出。
 *
 * 流程：
 * 1. /yc/login：只上报“等待登录”，不读取/填写账号；登录完成后由脚本回到发送地址。
 * 2. /yc/upload/：等官方页面自己预填好 taskLink（官方只预填、不提交），脚本触发“确定”。
 * 3. 官方解析后出现文件列表/“立即下载”确认框时停止自动操作，由用户勾选文件并点击“立即下载”。
 * 4. 官方页面有时在首次点击“立即下载”时还没收到设备磁盘信息，会弹出
 *    “无法获取磁盘大小”。这是官方的瞬态提示，不是空间不足或任务创建失败：
 *    脚本收起该提示，短暂等待后替用户重试刚才已经确认过的“立即下载”，最多 5 次。
 *    重试仍失败时保留官方提示，由用户稍后手动再点一次；绝不主动发起首次提交。
 *    若重试到点时“立即下载”正随弹窗短暂重建，会有限等待按钮恢复后继续；
 *    超过宽限仍无按钮则停止等待并提示手动处理，不把重试无声丢掉。
 * 5. 只监听官方任务创建成功/失败提示并上报，供 upload.html 顶部状态条展示。
 *
 * 这里只操作当前发送窗口的官方页面；不请求迅雷接口、不读取密码、不跳过会员/频率限制。
 */
(function () {
  const api = globalThis.XLRemoteLinks;
  if (!api || typeof chrome === 'undefined' || !chrome.runtime) {
    return;
  }

  const requestId = api.getSendMarker(location.href);
  if (!requestId) {
    return;
  }

  const POLL_MS = 250;
  const READY_TIMEOUT_MS = 20000;
  const FILL_SETTLE_MS = 450;
  const SUBMIT_TIMEOUT_MS = 12000;
  const CONFIRM_TIMEOUT_MS = 25000;
  const TORRENT_PARSE_TIMEOUT_MS = 15000;
  // 官方设备信息由页面后台轮询取得。用户第一次点“立即下载”时可能还没返回，
  // 此时官方只弹“无法获取磁盘大小”并在本地阻断，没有向 NAS 提交任务。
  // 与页面内其它弹窗不同，这类提示由独立 Vue 实例挂到 body，重试时会产生新节点。
  const DISK_INFO_TITLE = '无法获取磁盘大小';
  const DISK_RETRY_DELAYS_MS = [900, 1500, 2200, 3000, 4000];
  const DISK_RETRY_MISSING_GRACE_MS = 2000;
  const ERROR_HINTS = [
    '请输入正确的链接地址',
    '非会员暂不支持批量添加下载链接',
    '暂不支持',
    '不支持',
    '任务创建失败',
    '创建任务失败',
    '解析失败',
    '添加失败',
    '下载失败',
    '请求失败',
    '网络异常',
    '服务异常',
    '请先登录',
    '登录已失效',
    '登录失效',
    '达到上限',
    '已达上限',
  ];

  let stopped = false;
  let pageStartedAt = Date.now();
  let filledAt = 0;
  let submitClicked = false;
  let submitStartedAt = 0;
  let confirmReached = false;
  let manualReported = false;
  let lastReportedPhase = '';
  let inactiveRetries = 0;
  let torrentInjected = false;
  let torrentInjectedAt = 0;
  const handledDiskDialogs = new WeakSet();
  let diskRetryAt = 0;
  let diskRetriesScheduled = 0;
  let diskRetryExhausted = false;
  let diskRetryMissingSince = 0;

  function countSelectedFiles() {
    let count = 0;
    for (const icon of document.querySelectorAll('.check-icon')) {
      if (
        isVisible(icon) &&
        (icon.classList.contains('qh-icon-checked') ||
          icon.classList.contains('qh-icon-danxuanxuanzhong'))
      ) {
        count += 1;
      }
    }
    for (const checkbox of document.querySelectorAll(
      'input[type="checkbox"]:checked'
    )) {
      if (isVisible(checkbox)) {
        count += 1;
      }
    }
    return count;
  }

  function send(payload) {
    return chrome.runtime
      .sendMessage(
        Object.assign(
          {
            type: 'remote-upload:heartbeat',
            requestId,
          },
          payload
        )
      )
      .catch(() => null);
  }

  async function report(phase, detail) {
    if (lastReportedPhase === phase && !detail) {
      return;
    }
    const response = await send({
      type: 'remote-upload:phase',
      phase,
      detail: detail || '',
    });
    if (response && response.ok) {
      lastReportedPhase = phase;
    }
  }

  function isUploadPath() {
    return /^\/yc\/upload\/?$/.test(location.pathname);
  }

  function isLoginPath() {
    return /^\/yc\/login\/?$/.test(location.pathname);
  }

  function isHomePath() {
    return /^\/yc\/home\/?$/.test(location.pathname);
  }

  function isVisible(element) {
    if (!element || !element.isConnected) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function elementText(element) {
    return String(element.innerText || element.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function findTextarea() {
    const preferred = document.querySelector('textarea.textarea__inner');
    if (preferred && isVisible(preferred)) {
      return preferred;
    }
    return Array.from(document.querySelectorAll('textarea')).find(isVisible) || null;
  }

  function setTextareaValue(textarea, value) {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    ).set;
    try {
      textarea.focus({ preventScroll: true });
    } catch (error) {
      // 聚焦失败不影响赋值。
    }
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function isDisabled(element) {
    return (
      element.disabled === true ||
      element.classList.contains('disabled') ||
      element.classList.contains('is-disabled') ||
      element.getAttribute('aria-disabled') === 'true'
    );
  }

  function findSubmitButton() {
    const candidates = document.querySelectorAll(
      '.file-upload__button, button, a, [role="button"]'
    );
    for (const element of candidates) {
      if (
        isVisible(element) &&
        elementText(element) === '确定' &&
        !isDisabled(element)
      ) {
        return element;
      }
    }
    return null;
  }

  function findConfirmButton(includeDisabled = false) {
    // 官方确认组件里是 div.submit-btn，文本“立即下载”。只点击可见且未禁用的确认按钮。
    const preferred = document.querySelectorAll('.submit-btn');
    const candidates = [...preferred, ...document.querySelectorAll('[role="dialog"] button, .el-dialog button')];
    for (const element of candidates) {
      if (
        isVisible(element) &&
        elementText(element) === '立即下载' &&
        (includeDisabled || !isDisabled(element))
      ) {
        return element;
      }
    }
    return null;
  }

  function findDiskInfoDialog() {
    // 官方 dialog-common 的固定结构：.dialog-common > .content > h2 + p + .buttons。
    // 只认这一条瞬态提示，不动“剩余空间不足”等真实的容量/账号错误。
    const dialogs = document.querySelectorAll('.dialog-common');
    for (const dialog of dialogs) {
      if (!isVisible(dialog)) {
        continue;
      }
      const titleNode = dialog.querySelector('.content > h2');
      const bodyNode = dialog.querySelector('.content > p');
      const title = titleNode ? elementText(titleNode) : '';
      const body = bodyNode ? elementText(bodyNode) : '';
      if (
        title !== DISK_INFO_TITLE ||
        !body.includes('无法获取磁盘剩余空间') ||
        !body.includes('请检查网络连接质量')
      ) {
        continue;
      }
      const button = Array.from(
        dialog.querySelectorAll('.buttons button')
      ).find(
        (item) =>
          isVisible(item) &&
          elementText(item) === '我知道了' &&
          !isDisabled(item)
      );
      return { dialog, button };
    }
    return null;
  }

  function detectFeedback() {
    const nodes = document.querySelectorAll(
      '.el-message, .el-message__content, .el-notification, .el-notification__content, [role="alert"]'
    );
    const messages = [];
    for (const node of nodes) {
      if (!isVisible(node)) {
        continue;
      }
      const text = elementText(node).slice(0, 300);
      if (!text) {
        continue;
      }
      if (!messages.some((item) => item.includes(text) || text.includes(item))) {
        messages.push(text);
      }
    }
    for (const text of messages) {
      if (text.includes('任务创建成功')) {
        return { type: 'success', text };
      }
      if (text.includes('选中文件为空')) {
        return { type: 'empty-selection', text };
      }
      if (ERROR_HINTS.some((hint) => text.includes(hint)) || text.includes('失败') || text.includes('错误')) {
        return { type: 'error', text };
      }
    }
    const bodyText = document.body ? String(document.body.innerText || '') : '';
    if (bodyText.includes('任务创建成功')) {
      return { type: 'success', text: '任务创建成功' };
    }
    return null;
  }

  function base64ToBytes(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  async function handleTorrentPage(response) {
    // 种子模式下官方上传页的 taskLink 为空；脚本通过官方本地上传 input 注入
    // 真实 .torrent 文件。官方自己的 onChange 会 FileReader→解析磁力→预填文本框
    // →自动打开“立即下载”确认框，因此不需要也不能再点普通模式的“确定”。
    if (!torrentInjected) {
      const input =
        document.querySelector('input#upload[type="file"]') ||
        document.querySelector('input[type="file"]');
      if (!input) {
        if (Date.now() - pageStartedAt > READY_TIMEOUT_MS) {
          stopped = true;
          await report('error', '官方发送页加载超时，请检查网络后重新右键发送。');
        }
        return;
      }

      const fileResponse = await send({ type: 'remote-upload:get-torrent' });
      if (
        !fileResponse ||
        !fileResponse.ok ||
        typeof fileResponse.data !== 'string' ||
        !fileResponse.data
      ) {
        stopped = true;
        await report('error', '种子文件数据已失效，请重新右键发送这个附件。');
        return;
      }

      try {
        const bytes = base64ToBytes(fileResponse.data);
        const file = new File([bytes], fileResponse.name || 'download.torrent', {
          type: fileResponse.mime || 'application/x-bittorrent',
        });
        const transfer = new DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (error) {
        stopped = true;
        await report(
          'manual',
          '未能把种子文件交给迅雷页面，请在官方页面手动选择本地种子文件。'
        );
        return;
      }

      torrentInjected = true;
      torrentInjectedAt = Date.now();
      submitStartedAt = torrentInjectedAt;
      filledAt = torrentInjectedAt;
      await report('parsing', '');
      return;
    }

    const textarea = findTextarea();
    const parsedMagnet =
      textarea && /^magnet:\?/i.test(String(textarea.value || '').trim());
    const confirmButton = findConfirmButton();
    if (!parsedMagnet && !confirmButton) {
      if (Date.now() - torrentInjectedAt > TORRENT_PARSE_TIMEOUT_MS) {
        stopped = true;
        await report(
          'manual',
          '迅雷官方页面未能自动解析这个种子，请在页面中手动选择种子文件或确认。'
        );
      }
      return;
    }

    if (!confirmReached) {
      if (confirmButton) {
        confirmReached = true;
        // 只提示用户选择文件，不代替用户点击“立即下载”。
        await report(countSelectedFiles() > 0 ? 'confirming' : 'selection', '');
      } else if (
        Date.now() - torrentInjectedAt > CONFIRM_TIMEOUT_MS &&
        !manualReported
      ) {
        manualReported = true;
        await report(
          'manual',
          '未找到「立即下载」确认框，请在迅雷页面手动选择要下载的文件。'
        );
      }
      return;
    }

    // 文件选择与下载确认由用户完成；这里只继续监听官方结果。
  }

  async function handleDiskInfoRecovery() {
    const now = Date.now();
    const diskDialog = confirmReached ? findDiskInfoDialog() : null;

    if (diskDialog) {
      if (handledDiskDialogs.has(diskDialog.dialog) || diskRetryExhausted) {
        return true;
      }
      if (!diskDialog.button) {
        return true;
      }
      if (diskRetriesScheduled >= DISK_RETRY_DELAYS_MS.length) {
        // 自动重试用完，保留这次官方提示和“立即下载”按钮，交给用户手动重试。
        // 此时保持原有的确认界面，不额外弹出扩展错误层或阻断官方页面。
        diskRetryExhausted = true;
        diskRetryAt = 0;
        return true;
      }

      // 记下已处理的节点；点击后官方会保留约 300ms 的退场动画，不能重复点。
      handledDiskDialogs.add(diskDialog.dialog);
      diskRetryMissingSince = 0;
      diskRetryAt = now + DISK_RETRY_DELAYS_MS[diskRetriesScheduled];
      diskRetriesScheduled += 1;
      // 先隐藏再点官方“我知道了”，让关闭回调正常执行，同时避免错误提示遮挡确认框。
      diskDialog.dialog.style.setProperty('display', 'none', 'important');
      diskDialog.button.click();
      return true;
    }

    if (diskRetryExhausted) {
      // 用户手动关掉最后的提示后，下一次点击“立即下载”可以重新走自动恢复。
      diskRetryExhausted = false;
      diskRetriesScheduled = 0;
      diskRetryAt = 0;
      diskRetryMissingSince = 0;
    }

    if (!confirmReached || !diskRetryAt) {
      return false;
    }
    if (now < diskRetryAt) {
      return true;
    }

    const confirmButton = findConfirmButton(true);
    if (!confirmButton) {
      // 官方弹窗退场时确认框可能短暂重建。先给一个有限宽限，不能直接丢掉重试。
      if (!diskRetryMissingSince) {
        diskRetryMissingSince = now;
      }
      if (now - diskRetryMissingSince < DISK_RETRY_MISSING_GRACE_MS) {
        diskRetryAt = now + POLL_MS;
        return true;
      }
      diskRetryAt = 0;
      diskRetryMissingSince = 0;
      await report(
        'manual',
        '未找到「立即下载」按钮，请手动查看迅雷页面并确认是否已提交。'
      );
      return true;
    }
    diskRetryMissingSince = 0;
    diskRetryAt = 0;
    if (isDisabled(confirmButton)) {
      diskRetryAt = now + 400;
      return true;
    }
    // 仅重试用户已经点过的“立即下载”；成功与否仍以官方页面提示为准。
    confirmButton.click();
    return true;
  }

  async function handleUploadPage(response) {
    const feedback = detectFeedback();
    if (
      feedback &&
      feedback.type === 'empty-selection' &&
      countSelectedFiles() === 0
    ) {
      await report('selection', '');
      return;
    }
    if (feedback && feedback.type === 'error') {
      stopped = true;
      await report('error', feedback.text);
      return;
    }
    if (feedback && feedback.type === 'success') {
      stopped = true;
      await report('success', '');
      return;
    }

    if (await handleDiskInfoRecovery()) {
      return;
    }

    if (confirmReached) {
      const selected = countSelectedFiles();
      if (selected === 0 && lastReportedPhase !== 'selection') {
        await report('selection', '');
      } else if (selected > 0 && lastReportedPhase === 'selection') {
        await report('confirming', '');
      }
    }

    if (response.mode === 'torrent') {
      await handleTorrentPage(response);
      return;
    }

    const textarea = findTextarea();
    if (!textarea) {
      if (Date.now() - pageStartedAt > READY_TIMEOUT_MS) {
        stopped = true;
        await report('error', '官方发送页加载超时，请检查网络后重新右键发送。');
      }
      return;
    }

    if (!filledAt) {
      const value = response.targets.join('\n');
      // 官方 onMounted 会把 taskLink 预填到文本框，但不会点击“确定”。
      // 这里再次写入同一内容，避免官方路由时序变化导致文本框仍为空。
      setTextareaValue(textarea, value);
      filledAt = Date.now();
      await report('parsing', '');
      return;
    }

    if (Date.now() - filledAt < FILL_SETTLE_MS) {
      return;
    }

    if (!submitClicked) {
      const expected = response.targets.join('\n');
      if (textarea.value !== expected && !textarea.value.trim()) {
        setTextareaValue(textarea, expected);
        filledAt = Date.now();
        return;
      }
      const submitButton = findSubmitButton();
      if (submitButton) {
        submitClicked = true;
        submitStartedAt = Date.now();
        submitButton.click();
      } else if (Date.now() - filledAt > SUBMIT_TIMEOUT_MS) {
        stopped = true;
        await report('manual', '未找到可点击的「确定」按钮，请在迅雷页面手动确认链接并继续。');
      }
      return;
    }

    if (!confirmReached) {
      const confirmButton = findConfirmButton();
      if (confirmButton) {
        confirmReached = true;
        // 官方确认框里可能需要勾选文件；由用户选择后再点击“立即下载”。
        await report(countSelectedFiles() > 0 ? 'confirming' : 'selection', '');
      } else if (
        Date.now() - submitStartedAt > CONFIRM_TIMEOUT_MS &&
        !manualReported
      ) {
        manualReported = true;
        await report('manual', '未找到「立即下载」确认框，请在迅雷页面手动选择要下载的文件。');
      }
      return;
    }

    // 文件选择与下载确认由用户完成；这里只继续监听官方结果。
  }

  async function tick() {
    if (stopped) {
      return;
    }
    const response = await send({ type: 'remote-upload:heartbeat' });
    if (!response) {
      inactiveRetries += 1;
      if (inactiveRetries <= 12) {
        return;
      }
      stopped = true;
      return;
    }
    if (!response.active) {
      if (response.retry && inactiveRetries < 16) {
        inactiveRetries += 1;
        return;
      }
      stopped = true;
      return;
    }
    inactiveRetries = 0;

    if (isLoginPath()) {
      stopped = true;
      await report('login', '');
      return;
    }

    if (!isUploadPath()) {
      // 登录成功后官方先到 /yc/home，且可能保留原查询串；这里带回发送页。
      if (
        isHomePath() &&
        (response.phase === 'pending' || response.phase === 'login') &&
        response.uploadUrl
      ) {
        stopped = true;
        location.replace(response.uploadUrl);
        return;
      }
      if (isHomePath() && confirmReached) {
        // “回到首页”本身不是任务创建成功。只认首页上仍然可见的官方成功/失败提示；
        // 用户点返回或取消后离开确认页时，不把这次发送误报为成功。
        const feedback = detectFeedback();
        if (feedback) {
          stopped = true;
          await report(feedback.type, feedback.type === 'error' ? feedback.text : '');
        }
      }
      return;
    }

    await handleUploadPage(response);
  }

  async function loop() {
    if (stopped) {
      return;
    }
    await tick();
    if (!stopped) {
      window.setTimeout(loop, POLL_MS);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        pageStartedAt = Date.now();
        loop();
      },
      { once: true }
    );
  } else {
    pageStartedAt = Date.now();
    loop();
  }
})();
