'use strict';

/*
 * v2.5.0：在本机缓存迅雷远程页最后一次已登录的真实界面快照，并在官方页真正渲染
 * 出内容后通知原生面板揭开（避免 iframe load 只加载到空骨架时就闪出画面）。
 *
 * 只读取当前已经渲染好的 DOM 作为下一轮打开原生面板时的首帧占位，不模拟接口、
 * 不缓存登录凭据，也不把内容发往任何外部服务。页面已经落到登录页时主动移除旧
 * 快照，避免已登录用户下次打开仍先看到登录页；真正的登录态、设备、任务列表
 * 始终由随后加载的官方 iframe 实时获取并覆盖。
 */
(function () {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.runtime) {
    return;
  }
  // 发送页含临时 taskLink/表单状态，不缓存。
  if (/^\/yc\/upload(?:\/|$)/.test(location.pathname)) {
    return;
  }

  const ancestors = Array.from(location.ancestorOrigins || []);
  const inExtensionFrame = ancestors.some((origin) =>
    origin.startsWith('chrome-extension://')
  );
  // 只记录主页面，或本扩展原生弹窗里的官方 iframe；跳过官方页里可能存在的
  // 其它嵌套 frame，避免小尺寸子界面覆盖主界面快照。
  if (window.top !== window && !inExtensionFrame) {
    return;
  }

  const SNAPSHOT_KEY = 'remoteUiSnapshot';
  const SNAPSHOT_VERSION = 1;
  const MAX_SNAPSHOT_LENGTH = 2 * 1024 * 1024;
  const SETTLE_MS = 450;
  const SECOND_CAPTURE_MS = 1300;
  const READY_POLL_MS = 80;
  const READY_STABLE_MS = 300;

  let observer = null;
  let timer = 0;
  let savedSignature = '';
  let savedViewKey = '';
  let savedCount = 0;
  let captureStartedAt = 0;
  let capturing = false;
  let lastStableSnapshot = null;
  let captureResources = new Map();
  let readySignature = '';
  let readySince = 0;
  let reportedSignature = '';

  function stripPunctuation(value) {
    return String(value || '')
      .trim()
      .replace(/^[\s"'“”‘’「」『』<>]+/, '')
      .replace(/[\s"'“”‘’「」『』<>.,;!?，。；：！？]+$/, '');
  }

  function toAbsoluteUrl(value) {
    const source = String(value || '').trim();
    if (!source || /^(?:#|data:|blob:|javascript:|mailto:|tel:)/i.test(source)) {
      return '';
    }
    try {
      const url = new URL(source, document.baseURI);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return url.href;
      }
    } catch (error) {
      // 无法解析的地址直接移除，静态占位不需要它。
    }
    return '';
  }

  // 官方页有些插画/图标本身就是 data:image，例如左下角的蓝色小鸟。
  // 这类内嵌图片不访问网络，必须原样保留在快照里，不能按外链清理掉。
  function inlineImageDataUrl(value) {
    const source = String(value || '').trim();
    if (!source || source.length > 512 * 1024) {
      return '';
    }
    if (
      !/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;[^,]*)?,/i.test(
        source
      )
    ) {
      return '';
    }
    return source;
  }

  function toDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  }

  // 快照里的 CSS/图片/字体全部内嵌成 data URL，使下一次打开面板时即使断网、
  // 官方静态资源变慢也无需再下载，第一帧就是完整界面。
  function localResourceUrl(rawUrl, baseUrl) {
    const source = String(rawUrl || '').trim();
    if (!source || /^(?:#|data:|blob:|javascript:|about:|mailto:|tel:)/i.test(source)) {
      return '';
    }
    try {
      const url = new URL(source, baseUrl);
      if (
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.origin === location.origin
      ) {
        return url.href;
      }
    } catch (error) {
      // 无效地址不处理。
    }
    return '';
  }

  async function fetchAsDataUrl(absoluteUrl) {
    if (captureResources.has(absoluteUrl)) {
      return captureResources.get(absoluteUrl);
    }
    const pending = fetch(absoluteUrl, {
      credentials: 'same-origin',
      cache: 'force-cache',
    })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return response.blob();
      })
      .then(toDataUrl)
      .catch(() => '');
    captureResources.set(absoluteUrl, pending);
    return pending;
  }

  async function rewriteCssUrls(cssText, baseUrl) {
    const text = String(cssText || '');
    const matches = Array.from(text.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi));
    const replacements = new Map();
    for (const match of matches) {
      const rawUrl = match[2];
      if (replacements.has(rawUrl)) {
        continue;
      }
      const original = toAbsoluteUrl(rawUrl);
      const local = localResourceUrl(rawUrl, baseUrl);
      let replacement = original ? `url("${original.replace(/"/g, '\\"')}")` : '';
      if (local) {
        const dataUrl = await fetchAsDataUrl(local);
        if (dataUrl) {
          replacement = `url("${dataUrl}")`;
        }
      }
      replacements.set(rawUrl, replacement || match[0]);
    }
    return text.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, quote, rawUrl) => {
      return replacements.get(rawUrl) || whole;
    });
  }

  async function sanitizeSnapshotElement(element) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name.startsWith('on')) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'style') {
        const css = await rewriteCssUrls(value, document.baseURI);
        if (css) {
          element.setAttribute(attribute.name, css);
        } else {
          element.removeAttribute(attribute.name);
        }
        continue;
      }
      if (
        name === 'integrity' ||
        name === 'nonce' ||
        name === 'crossorigin' ||
        name === 'ping' ||
        name === 'action' ||
        name === 'formaction' ||
        name === 'srcset' ||
        name === 'value' ||
        name === 'autofocus'
      ) {
        // 不保留脚本 nonce/SRI、表单目标以及可能含用户输入的内容。
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'href') {
        const absolute = toAbsoluteUrl(value);
        if (absolute) {
          element.setAttribute(attribute.name, absolute);
        } else {
          element.removeAttribute(attribute.name);
        }
        continue;
      }
      if (
        name === 'src' ||
        name === 'poster' ||
        name === 'data-src' ||
        name === 'data-original'
      ) {
        const inlineImage = inlineImageDataUrl(value);
        if (inlineImage) {
          element.setAttribute(attribute.name, inlineImage);
          continue;
        }
        const absolute = toAbsoluteUrl(value);
        if (absolute) {
          const local = localResourceUrl(value, document.baseURI);
          const dataUrl = local ? await fetchAsDataUrl(local) : '';
          element.setAttribute(attribute.name, dataUrl || absolute);
        } else {
          element.removeAttribute(attribute.name);
        }
      }
    }
    if (element.tagName === 'STYLE') {
      element.textContent = await rewriteCssUrls(element.textContent || '', document.baseURI);
    }
  }

  async function buildSnapshotHtml() {
    captureResources = new Map();
    const clone = document.documentElement.cloneNode(true);
    if (!clone || !clone.querySelector('body')) {
      return '';
    }

    clone
      .querySelectorAll(
        'script, noscript, template, object, embed, iframe, frame, frameset, audio, video, source, track, canvas'
      )
      .forEach((element) => element.remove());

    for (const element of [clone, ...clone.querySelectorAll('*')]) {
      if (element.tagName === 'LINK') {
        const rel = (element.getAttribute('rel') || '').toLowerCase();
        if (rel !== 'stylesheet') {
          element.remove();
          continue;
        }
        const href = localResourceUrl(element.getAttribute('href') || '', document.baseURI);
        let css = '';
        let sourceUrl = document.baseURI;
        if (href) {
          try {
            const response = await fetch(href, {
              credentials: 'same-origin',
              cache: 'force-cache',
            });
            if (response.ok) {
              css = await response.text();
              sourceUrl = href;
            }
          } catch (error) {
            // 单个样式表失败时不影响快照其余部分。
          }
        }
        if (!css) {
          element.remove();
          continue;
        }
        const style = document.createElement('style');
        style.setAttribute('data-snapshot-style', '');
        style.textContent = await rewriteCssUrls(css, sourceUrl);
        element.replaceWith(style);
        continue;
      }
      if (
        element.tagName === 'META' &&
        /refresh|content-security-policy/i.test(
          `${element.getAttribute('http-equiv') || ''}`
        )
      ) {
        element.remove();
        continue;
      }
      await sanitizeSnapshotElement(element);
    }

    // 页内 CSS/字体可能用 "/yc/..." 这类根相对地址；srcdoc 使用官方 origin 作为
    // base，使这些资源仍从迅雷官方静态地址加载（Chrome 缓存里通常已有）。
    const head = clone.querySelector('head');
    if (head) {
      const base = document.createElement('base');
      base.href = `${location.origin}/yc/`;
      head.insertBefore(base, head.firstChild);
    }

    return `<!doctype html>\n${clone.outerHTML}`;
  }

  function isRendered() {
    const text = (document.body && document.body.innerText
      ? document.body.innerText
      : ''
    ).trim();
    return (
      document.readyState === 'complete' &&
      Boolean(document.querySelector('#app')) &&
      text.length >= 8
    );
  }

  function currentSignature() {
    const text = (document.body && document.body.innerText
      ? document.body.innerText
      : ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    return `${location.href}|${document.title}|${text}`;
  }

  function currentViewKey() {
    return `${location.href}|${document.title}`;
  }

  function isAuthenticatedView() {
    try {
      const url = new URL(location.href);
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

  // 只在本扩展原生面板里的官方 iframe 中上报：readyState=complete 只代表外壳加载完，
  // 还要等 #app 渲染出真实文字且签名稳定，popup.js 才把实时页揭开替代本地快照。
  function reportWhenRendered() {
    if (!inExtensionFrame) {
      return;
    }
    if (!isRendered()) {
      readySignature = '';
      readySince = 0;
      return;
    }
    const now = Date.now();
    const signature = currentSignature();
    if (signature !== readySignature) {
      readySignature = signature;
      readySince = now;
      return;
    }
    if (now - readySince < READY_STABLE_MS || signature === reportedSignature) {
      return;
    }
    chrome.runtime
      .sendMessage({
        type: 'xldlRemoteRendered',
        url: location.href,
        title: document.title,
      })
      .then(() => {
        reportedSignature = signature;
      })
      .catch(() => {});
  }

  async function tryCapture() {
    timer = 0;
    if (capturing) {
      return;
    }
    if (!isRendered()) {
      if (Date.now() - captureStartedAt < 20000) {
        timer = setTimeout(tryCapture, 300);
      }
      return;
    }

    const viewKey = currentViewKey();
    if (!isAuthenticatedView()) {
      // 已经落到官方登录页：不再把登录页写成“上次界面”，并把旧的已登录快照
      // 清掉，等同一文档 SPA 登录成功切回 /home 后再重新抓取。
      savedSignature = currentSignature();
      savedViewKey = viewKey;
      savedCount = 2;
      lastStableSnapshot = null;
      try {
        await chrome.storage.local.remove(SNAPSHOT_KEY);
      } catch (error) {
        // ignore
      }
      return;
    }

    const signature = currentSignature();
    const capturedUrl = location.href;
    const capturedTitle = document.title;
    if (signature !== savedSignature || viewKey !== savedViewKey) {
      savedSignature = signature;
      savedViewKey = viewKey;
      savedCount = 0;
      captureStartedAt = Date.now();
    }
    if (savedCount >= 2) {
      return;
    }
    savedCount += 1;
    capturing = true;

    try {
      const html = await buildSnapshotHtml();
      // 构建期间页面可能刚好从默认路由跳到真实界面；旧 DOM 的快照不能用
      // 新路由的名字保存，丢弃这一轮并等待稳定后重抓。
      if (signature !== currentSignature()) {
        savedCount = 0;
        savedSignature = '';
        scheduleCapture(SETTLE_MS);
        return;
      }
      if (!html || html.length > MAX_SNAPSHOT_LENGTH) {
        console.warn('[remote-snapshot] skipped capture', html ? html.length : 0);
        return;
      }
      lastStableSnapshot = {
        html,
        url: capturedUrl,
        title: capturedTitle,
        capturedAt: Date.now(),
      };
      await chrome.storage.local.set({
        [SNAPSHOT_KEY]: {
          version: SNAPSHOT_VERSION,
          url: capturedUrl,
          title: capturedTitle,
          capturedAt: lastStableSnapshot.capturedAt,
          html,
        },
      });
    } catch (error) {
      // 快照只是加速首帧，存储失败不影响官方页本身。
      console.warn('[remote-snapshot] capture failed', String(error));
    } finally {
      capturing = false;
    }

    // 首页数据常在首屏之后异步补齐，因此同一界面再抓一次稳定后的版本。
    if (savedCount === 1 && signature === savedSignature) {
      timer = setTimeout(tryCapture, SECOND_CAPTURE_MS);
    }
  }

  function scheduleCapture(delay) {
    if (savedCount >= 2) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(tryCapture, delay);
  }

  function startObserving() {
    if (observer) {
      observer.disconnect();
    }
    observer = new MutationObserver(() => {
      if (savedCount < 2) {
        scheduleCapture(SETTLE_MS);
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
  }

  captureStartedAt = Date.now();
  startObserving();
  scheduleCapture(SETTLE_MS);
  setTimeout(() => scheduleCapture(0), 1800);
  setInterval(reportWhenRendered, READY_POLL_MS);

  // 登录后 SPA 可能在同一文档切到 /home：地址或标题变化时重新记录新界面。
  setInterval(() => {
    const viewKey = currentViewKey();
    if (savedViewKey && viewKey !== savedViewKey && savedCount >= 1) {
      savedCount = 0;
      savedSignature = '';
      savedViewKey = viewKey;
      captureStartedAt = Date.now();
      startObserving();
      scheduleCapture(SETTLE_MS);
    }
  }, 800);

  // 页面隐藏/卸载前如果已构建的稳定快照仍属于当前路由，再存一次（best effort）。
  window.addEventListener('pagehide', () => {
    if (
      !isRendered() ||
      !lastStableSnapshot ||
      lastStableSnapshot.url !== location.href ||
      lastStableSnapshot.title !== document.title
    ) {
      return;
    }
    try {
      chrome.storage.local.set({
        [SNAPSHOT_KEY]: {
          version: SNAPSHOT_VERSION,
          url: lastStableSnapshot.url,
          title: lastStableSnapshot.title,
          capturedAt: lastStableSnapshot.capturedAt,
          html: lastStableSnapshot.html,
        },
      });
    } catch (error) {
      // ignore
    }
  });
})();
