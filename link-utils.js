'use strict';

/*
 * 链接识别与发送地址工具。
 * background.js（Service Worker）和 upload-agent.js（迅雷页面内容脚本）共用，
 * 也可以用 Node 直接 require 做单元测试，不依赖 DOM 或扩展 API。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.XLRemoteLinks = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MAX_LINKS = 50;
  const MAX_SCAN_LENGTH = 200000;
  const OFFICIAL_UPLOAD_URL = 'https://pan.xunlei.com/yc/upload/';
  const SEND_PARAM = 'xldl_send';
  const MARKER_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/;
  // URL 的合法 ASCII 字符集；遇到空格、引号、中文标点或中文正文就停止，避免把
  // “https://…torrent。欢迎下载”里的说明文字一并截进链接。中文域名/路径在网页
  // 链接里通常已是 punycode/percent-encoding，raw 中文只可能出现在显示名称参数里，
  // 截在名称前不影响下载地址本身。
  const LINK_PATTERN =
    /(?:magnet:\?[A-Za-z0-9\-._~:/?#\[\]@!$&()*+,;=%|]+|(?:https?|ftp|thunder|ed2k):\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&()*+,;=%|]+)/gi;
  const TRAILING_CHARS = '.,;:!?，。；：！？、）】》」』';
  // 有些站点/帖子只给出裸的 BitTorrent 信息哈希。40 位十六进制是最常见的
  // v1 infohash，32 位 Base32 是同一哈希的另一种写法；两者都可以自动补成
  // 标准 magnet 链接，再交给官方上传页。
  const HEX_INFO_HASH_PATTERN = /^[A-Fa-f0-9]{40}$/;
  const BASE32_INFO_HASH_PATTERN = /^[A-Z2-7]{32}$/;
  const EMBEDDED_INFO_HASH_PATTERN =
    /(^|[^A-Za-z0-9])([A-Fa-f0-9]{40}|[A-Z2-7]{32})(?![A-Za-z0-9])/g;

  function isSupportedLink(value) {
    if (typeof value !== 'string') {
      return false;
    }
    const candidate = value.trim();
    if (!candidate || /\s/.test(candidate)) {
      return false;
    }
    if (/^magnet:\?/i.test(candidate)) {
      return candidate.length > 'magnet:?'.length;
    }
    if (/^(?:https?|ftp):\/\//i.test(candidate)) {
      try {
        const parsed = new URL(candidate);
        return (
          (parsed.protocol === 'http:' ||
            parsed.protocol === 'https:' ||
            parsed.protocol === 'ftp:') &&
          Boolean(parsed.hostname)
        );
      } catch (error) {
        return false;
      }
    }
    return /^(?:thunder|ed2k):\/\/\S+$/i.test(candidate);
  }

  /*
   * 尝试把非标准链接补全为官方可识别的形式：
   * - 裸 40 位十六进制 infohash → magnet:?xt=urn:btih:<HASH>
   * - 裸 32 位 Base32 infohash → magnet:?xt=urn:btih:<BASE32>
   * - urn:btih:<hash> / xt=urn:btih:<hash> → 完整 magnet
   * 已是标准链接时原样返回；无法安全判断的文本返回空字符串，不做猜测。
   */
  function completeLink(value) {
    if (typeof value !== 'string') {
      return '';
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return '';
    }
    if (isSupportedLink(trimmed)) {
      return trimmed;
    }
    const token = stripTrailingPunctuation(trimmed)
      .replace(/^[("'“”‘’「」『』<\[{【《]+/, '')
      .replace(/[)"”’」』>\]}】》]+$/, '');
    let hash = '';
    if (HEX_INFO_HASH_PATTERN.test(token)) {
      hash = token.toUpperCase();
    } else if (BASE32_INFO_HASH_PATTERN.test(token)) {
      hash = token;
    } else {
      const prefixed = token.match(/^(?:urn:btih:|xt=urn:btih:)([A-Za-z0-9]+)$/i);
      if (prefixed) {
        if (HEX_INFO_HASH_PATTERN.test(prefixed[1])) {
          hash = prefixed[1].toUpperCase();
        } else if (BASE32_INFO_HASH_PATTERN.test(prefixed[1])) {
          hash = prefixed[1];
        }
      }
    }
    return hash ? `magnet:?xt=urn:btih:${hash}` : '';
  }

  // 从“下载地址：https://…。”这类选中文本里剥离句末标点，同时保留成对的英文括号。
  function stripTrailingPunctuation(value) {
    let result = String(value || '').trim();
    while (result.length > 0) {
      const last = result[result.length - 1];
      if (last === ')') {
        const opens = (result.match(/\(/g) || []).length;
        const closes = (result.match(/\)/g) || []).length;
        if (opens >= closes) {
          break;
        }
      } else if (!TRAILING_CHARS.includes(last)) {
        break;
      }
      result = result.slice(0, -1);
    }
    return result;
  }

  /*
   * 分析用户选中的文本：支持多行、一行多个链接、magnet、http(s)、ftp、thunder、ed2k，
   * 以及嵌在说明文字里的裸 BitTorrent infohash（自动补全为 magnet）。
   * 返回去重后的前 50 个链接，以及原始识别总数（用于提示超过官方单次上限）。
   */
  function parseText(text) {
    const source = String(text || '').slice(0, MAX_SCAN_LENGTH);
    const seen = new Set();
    const all = [];

    function add(candidate) {
      const cleaned = stripTrailingPunctuation(candidate);
      const completed = completeLink(cleaned);
      if (!completed || !isSupportedLink(completed) || seen.has(completed)) {
        return;
      }
      seen.add(completed);
      all.push(completed);
    }

    function addBareHashes(segment) {
      const pattern = new RegExp(EMBEDDED_INFO_HASH_PATTERN.source, 'g');
      let match;
      while ((match = pattern.exec(segment)) !== null) {
        add(completeLink(match[2]));
      }
    }

    const lines = source.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      if (isSupportedLink(line)) {
        add(line);
        continue;
      }
      const completedLine = completeLink(line);
      if (completedLine) {
        add(completedLine);
        continue;
      }
      // 标准链接先整体匹配；只在链接之外的文字片段里寻找裸哈希，
      // 避免把 magnet/URL 内部的 40 位字符串重复识别成另一条链接。
      const pattern = new RegExp(LINK_PATTERN.source, 'gi');
      let lastIndex = 0;
      let match;
      while ((match = pattern.exec(line)) !== null) {
        if (match.index > lastIndex) {
          addBareHashes(line.slice(lastIndex, match.index));
        }
        add(match[0]);
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex < line.length) {
        addBareHashes(line.slice(lastIndex));
      }
    }

    return { targets: all.slice(0, MAX_LINKS), total: all.length };
  }

  function extractTargets(text) {
    return parseText(text).targets;
  }

  function buildUploadUrl(targetLink, marker, baseUrl) {
    const url = new URL(baseUrl || OFFICIAL_UPLOAD_URL);
    url.searchParams.set('taskLink', String(targetLink || ''));
    if (marker) {
      url.searchParams.set(SEND_PARAM, marker);
    }
    return url.href;
  }

  function getSendMarker(url) {
    try {
      const marker = new URL(url).searchParams.get(SEND_PARAM);
      return marker && MARKER_PATTERN.test(marker) ? marker : '';
    } catch (error) {
      return '';
    }
  }

  /*
   * 种子文件辅助函数。
   * 有些论坛的附件地址本身只是 forum.php?mod=attachment…，直接交给迅雷会把它
   * 当成普通链接解析。后台可以在用户授予该站点可选权限后先下载附件：确认
   * 响应/内容确实是合法的 bencode 种子，再把原始字节交给官方上传页的本地上传入口。
   */
  function looksLikeTorrentPrefix(input) {
    const bytes =
      input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : new Uint8Array(input || []);
    if (bytes.length < 3 || bytes[0] !== 0x64) {
      return false;
    }
    // bencode 字典以 d 开头，键必须是字符串，所以前缀应形如 d<十进制长度>:
    let position = 1;
    let digits = 0;
    while (position < bytes.length) {
      const value = bytes[position];
      if (value < 0x30 || value > 0x39) {
        break;
      }
      digits += 1;
      position += 1;
    }
    return (
      digits > 0 &&
      position < bytes.length &&
      bytes[position] === 0x3a
    );
  }

  function looksLikeTorrentBytes(input) {
    const bytes =
      input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : new Uint8Array(input || []);
    const length = bytes.length;
    if (length < 8 || bytes[0] !== 0x64) {
      return false;
    }

    let position = 1;
    let stringStart = 0;
    let stringLength = 0;

    function isDigit(value) {
      return value >= 0x30 && value <= 0x39;
    }

    function parseString() {
      const start = position;
      let value = 0;
      let digits = 0;
      while (position < length && isDigit(bytes[position])) {
        if (digits >= 10) {
          return false;
        }
        value = value * 10 + bytes[position] - 0x30;
        digits += 1;
        position += 1;
      }
      if (
        digits === 0 ||
        (digits > 1 && bytes[start] === 0x30) ||
        position >= length ||
        bytes[position] !== 0x3a ||
        value > length - position - 1
      ) {
        return false;
      }
      position += 1;
      stringStart = position;
      stringLength = value;
      position += value;
      return true;
    }

    function skipInteger() {
      position += 1;
      let negative = false;
      if (position < length && bytes[position] === 0x2d) {
        negative = true;
        position += 1;
      }
      if (position >= length || !isDigit(bytes[position])) {
        return false;
      }
      let zero = false;
      if (bytes[position] === 0x30) {
        zero = true;
        position += 1;
        if (position < length && isDigit(bytes[position])) {
          return false;
        }
      } else {
        while (position < length && isDigit(bytes[position])) {
          position += 1;
        }
      }
      if (
        position >= length ||
        bytes[position] !== 0x65 ||
        (negative && zero)
      ) {
        return false;
      }
      position += 1;
      return true;
    }

    function compareKeys(
      firstStart,
      firstLength,
      secondStart,
      secondLength
    ) {
      const shared = Math.min(firstLength, secondLength);
      for (let index = 0; index < shared; index += 1) {
        const difference =
          bytes[firstStart + index] - bytes[secondStart + index];
        if (difference !== 0) {
          return difference;
        }
      }
      return firstLength - secondLength;
    }

    function skipValue(depth) {
      if (depth > 64 || position >= length) {
        return false;
      }
      const marker = bytes[position];
      if (marker === 0x69) {
        return skipInteger();
      }
      if (marker === 0x64) {
        position += 1;
        let previousStart = -1;
        let previousLength = 0;
        while (position < length && bytes[position] !== 0x65) {
          if (!parseString()) {
            return false;
          }
          const keyStart = stringStart;
          const keyLength = stringLength;
          if (
            previousStart >= 0 &&
            compareKeys(
              previousStart,
              previousLength,
              keyStart,
              keyLength
            ) >= 0
          ) {
            return false;
          }
          previousStart = keyStart;
          previousLength = keyLength;
          if (!skipValue(depth + 1)) {
            return false;
          }
        }
        if (position >= length || bytes[position] !== 0x65) {
          return false;
        }
        position += 1;
        return true;
      }
      if (marker === 0x6c) {
        position += 1;
        while (position < length && bytes[position] !== 0x65) {
          if (!skipValue(depth + 1)) {
            return false;
          }
        }
        if (position >= length || bytes[position] !== 0x65) {
          return false;
        }
        position += 1;
        return true;
      }
      if (isDigit(marker)) {
        return parseString();
      }
      return false;
    }

    let previousKeyStart = -1;
    let previousKeyLength = 0;
    let hasInfoDictionary = false;
    while (position < length && bytes[position] !== 0x65) {
      if (!parseString()) {
        return false;
      }
      const keyStart = stringStart;
      const keyLength = stringLength;
      if (
        previousKeyStart >= 0 &&
        compareKeys(
          previousKeyStart,
          previousKeyLength,
          keyStart,
          keyLength
        ) >= 0
      ) {
        return false;
      }
      previousKeyStart = keyStart;
      previousKeyLength = keyLength;
      if (
        keyLength === 4 &&
        bytes[keyStart] === 0x69 &&
        bytes[keyStart + 1] === 0x6e &&
        bytes[keyStart + 2] === 0x66 &&
        bytes[keyStart + 3] === 0x6f
      ) {
        if (position >= length || bytes[position] !== 0x64) {
          return false;
        }
        hasInfoDictionary = true;
      }
      if (!skipValue(1)) {
        return false;
      }
    }
    if (!hasInfoDictionary || position >= length || bytes[position] !== 0x65) {
      return false;
    }
    position += 1;
    return position === length;
  }

  function filenameFromContentDisposition(value) {
    const source = String(value || '');
    const extended = source.match(/filename\*\s*=\s*([^;]+)/i);
    if (extended) {
      let raw = extended[1].trim().replace(/^"|"$/g, '');
      const parts = raw.split("'");
      if (parts.length >= 3) {
        raw = parts.slice(2).join("'");
      }
      try {
        return decodeURIComponent(raw);
      } catch (error) {
        return raw;
      }
    }
    const plain = source.match(/filename\s*=\s*("((?:\\.|[^"])*)"|([^;]*))/i);
    if (!plain) {
      return '';
    }
    return (plain[2] !== undefined ? plain[2] : plain[3] || '')
      .trim()
      .replace(/\\(.)/g, '$1');
  }

  function normalizeTorrentFilename(raw, fallbackUrl) {
    let name = String(raw || '').split(/[\\/]/).pop() || '';
    if (!name && fallbackUrl) {
      try {
        const segment = new URL(fallbackUrl).pathname.split('/').pop() || '';
        name = decodeURIComponent(segment);
      } catch (error) {
        name = '';
      }
    }
    name = name
      .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
    if (!name || name === '.' || name === '..') {
      name = 'download';
    }
    if (!/\.torrent$/i.test(name)) {
      name += '.torrent';
    } else {
      name = name.slice(0, -8) + '.torrent';
    }
    if (name.length > 160) {
      const stem = name.slice(0, -8).slice(0, 150).replace(/[. ]+$/g, '');
      name = (stem || 'download') + '.torrent';
    }
    return name;
  }

  return {
    MAX_LINKS,
    OFFICIAL_UPLOAD_URL,
    SEND_PARAM,
    isSupportedLink,
    completeLink,
    stripTrailingPunctuation,
    parseText,
    extractTargets,
    buildUploadUrl,
    getSendMarker,
    looksLikeTorrentPrefix,
    looksLikeTorrentBytes,
    filenameFromContentDisposition,
    normalizeTorrentFilename,
  };
});
