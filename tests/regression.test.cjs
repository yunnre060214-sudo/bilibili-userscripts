const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = name => fs.readFileSync(path.join(__dirname, '..', name + '.user.js'), 'utf8');
const repoFile = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

function load(name, marker, injection, extra = {}) {
  const context = vm.createContext({
    console,
    URL,
    Request,
    Response,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    location: {
      href: 'https://www.bilibili.com/video/BV1234567890',
      pathname: '/video/BV1234567890',
    },
    document: {},
    window: {},
    localStorage: { getItem: () => null },
    ...extra,
  });

  const code = source(name);
  assert.ok(code.includes(marker), `missing marker in ${name}`);
  vm.runInContext(code.replace(marker, injection), context);
  return context.api;
}

function xhrClass() {
  return class extends EventTarget {
    open(method, url) { this.url = url; }
    send() { this.sent = (this.sent || 0) + 1; }
    abort() { this.aborted = true; }
    complete(payload, type = '') {
      this.responseType = type;
      this.response = type === 'json' ? payload : JSON.stringify(payload);
      Object.defineProperty(this, 'responseText', {
        configurable: true,
        get: () => {
          if (type === 'json') throw new DOMException('InvalidStateError');
          return this.response;
        },
      });
      this.dispatchEvent(new Event('load'));
    }
  };
}

function network(extra = {}) {
  return load(
    'biliforge',
    '    App.init();',
    '    globalThis.api = NetworkManager;',
    extra
  );
}

function liveQuality(extra = {}) {
  return load(
    'biliforge',
    '    App.init();',
    `    globalThis.api = {
      quality: LiveQualityController,
      failureGuard: LiveFailureGuard,
      cdn: LiveCDNOptimizer,
      network: NetworkManager,
    };`,
    extra
  );
}

function exporter(extra = {}) {
  return load(
    'bilibili-comment-thread-exporter',
    '  boot();',
    `globalThis.api = {
      runtime,
      CONFIG,
      EXPORT_ACTIONS,
      findMoreButtonTrigger,
      findCommentActionRendererInPath,
      findBiliCommentMenuHost,
      getReplyDataFromElement,
      resolveCommentExportContext,
      ensureMenuAction,
      fetchThread,
      runExport,
      normalizeReply,
      formatThreadMarkdown,
      buildThreadGraph,
      beginExportTask,
      cancelActiveTask,
      makeContextKey,
      getReplyLike,
      setRequest(fn) { dependencies.requestJson = fn; },
      setDelay(fn) { dependencies.waitBetweenPages = fn; },
    };`,
    extra
  );
}

function anti(extra = {}) {
  return load(
    'biliecho',
    '  init();',
    `globalThis.api = {
      patchXhr,
      requestJson,
      STATE,
      setObserve(fn) { observeAddCommentResponse = fn; },
      setFetch(fn) { requestJsonByFetch = fn; },
      setGm(fn) { requestJsonByGm = fn; canUseGmXhr = () => true; },
    };`,
    extra
  );
}

test('BiliForge returns a valid empty 204 for blocked fetch', async () => {
  const response = await network().makeBlockedFetchResult('empty', 'tracker');
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
});

test('BiliForge allows a reused XHR after an earlier blocked URL', () => {
  const XHR = xhrClass();
  const api = network({ window: { XMLHttpRequest: XHR } });
  api.addRule('test', url => url.includes('blocked') ? { block: true } : null);
  api.patchXHR();

  const xhr = new XHR();
  xhr.open('GET', '/blocked');
  xhr.send();
  xhr.open('GET', '/allowed');
  xhr.send();

  assert.equal(xhr.sent, 1);
});

test('stable releases keep each public and migration userscript aligned', () => {
  const primaryEcho = source('biliecho');
  const legacyEcho = source('bilibili-comment-anti-fraud-pro');
  const primaryForge = source('biliforge');
  const legacyForge = source('make-bilibili-great-again-promax');
  const exporterCode = source('bilibili-comment-thread-exporter');

  for (const [code, version] of [[primaryEcho, '1.1.0'], [legacyEcho, '1.1.0'], [primaryForge, '1.1.0'], [legacyForge, '1.1.0'], [exporterCode, '1.4.0']]) {
    assert.equal(code.match(/^\/\/ @version\s+([^\s]+)$/m)?.[1], version);
  }

  assert.equal(legacyEcho, primaryEcho);
  assert.equal(legacyForge, primaryForge);
  assert.match(primaryForge, /version:\s*'1\.1\.0'/);
  assert.match(exporterCode, /version:\s*"1\.4\.0"/);
});

test('README declares current product versions and preserves the first stable baseline', () => {
  const readme = repoFile('README.md');

  assert.match(readme, /BiliForge \*\*1\.1\.0\*\*/);
  assert.match(readme, /BiliEcho \*\*1\.1\.0\*\*/);
  assert.match(readme, /评论楼层导出器 \*\*1\.4\.0\*\*/);
  assert.match(readme, /1\.0\.0 是三个脚本共同的首个正式稳定基线/);
});

test('README exporter version matches the userscript header', () => {
  const script = source('bilibili-comment-thread-exporter');
  const readme = repoFile('README.md');

  const scriptVersion = script.match(/^\/\/ @version\s+([^\s]+)$/m)?.[1];
  const readmeHeadingVersion = readme.match(/^## 评论楼层导出器\s+([^\s]+)$/m)?.[1];
  const readmeBulletVersion = readme.match(/^- 评论楼层导出器 \*\*([^*]+)\*\*：/m)?.[1];

  assert.ok(scriptVersion, 'missing exporter @version');
  assert.equal(readmeHeadingVersion, scriptVersion);
  assert.equal(readmeBulletVersion, scriptVersion);
});

test('stable exporter keeps the event-driven architecture and no legacy scanners', () => {
  const code = source('bilibili-comment-thread-exporter');
  assert.match(code, /@version\s+1\.4\.0/);
  assert.doesNotMatch(code, /function\s+patchFetch\b/);
  assert.doesNotMatch(code, /function\s+patchXhr\b/);
  assert.doesNotMatch(code, /function\s+observePage\b/);
  assert.doesNotMatch(code, /function\s+scanPageForCommentTargets\b/);
  assert.doesNotMatch(code, /function\s+ensureShell\b/);
});

function exporterDownloadHarness(withGmDownload = true, handler = 'Tampermonkey', version = '5.5.0', options = {}) {
  const toasts = [];
  const timers = [];
  const downloads = [];
  let abortCount = 0;
  let anchorClicks = 0;
  const copies = [];
  const setTimer = (callback, delay) => {
    const timer = { callback, delay, cancelled: false };
    timers.push(timer);
    return timer;
  };
  const clearTimer = (timer) => { if (timer) timer.cancelled = true; };
  const document = {
    readyState: 'loading',
    title: '测试视频',
    addEventListener() {},
    querySelector: () => null,
    getElementById: id => toasts.find(element => element.id === id && element.isConnected),
    createElement: tag => {
      const element = {
        tagName: tag.toUpperCase(),
        style: {},
        isConnected: false,
        children: [],
        listeners: {},
        _text: '',
        appendChild(child) {
          this.children.push(child);
          child.isConnected = true;
          return child;
        },
        addEventListener(type, handler) { this.listeners[type] = handler; },
        click() {
          if (this.tagName === 'A') anchorClicks += 1;
          this.listeners.click?.({ preventDefault() {}, stopPropagation() {} });
        },
        remove() { this.isConnected = false; },
      };
      Object.defineProperty(element, 'textContent', {
        get() {
          return this.children.length
            ? this.children.map(child => child.textContent || '').join('')
            : this._text;
        },
        set(value) {
          this._text = String(value ?? '');
          this.children = [];
        },
      });
      return element;
    },
    body: {
      appendChild(element) {
        element.isConnected = true;
        if (element.tagName === 'DIV') toasts.push(element);
      },
    },
  };
  class TestURL extends URL {
    static createObjectURL() { return 'blob:test'; }
    static revokeObjectURL() {}
  }
  const api = exporter({
    Blob,
    URL: TestURL,
    document,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    window: { setTimeout: setTimer, clearTimeout: clearTimer },
    ...(withGmDownload ? { GM_info: { scriptHandler: handler, version, downloadMode: options.downloadMode ?? "browser" } } : {}),
    GM_setClipboard(text, format, done) { copies.push({ text, format, done }); },
    ...(withGmDownload ? { GM_download(details) {
      downloads.push(details);
      if (options.throwOnDownload) throw new Error('boom');
      return { abort() { abortCount += 1; } };
    } } : {}),
  });
  const root = {
    rpid_str: '1', root: 0, oid: 123, type: 1,
    member: { mid: '9', uname: '根用户' },
    content: { message: '根评论' },
  };
  api.setRequest(async () => ({ code: 0, data: { root, replies: [], page: { count: 0 } } }));
  const context = { oid: '123', type: 1, rootId: '1', selectedReplyId: '1', seedReply: root };
  const action = api.EXPORT_ACTIONS[0];

  return {
    api, context, action, copies,
    copyAction: api.EXPORT_ACTIONS.find(item => item.id === "copy-md"),
    get downloadDetails() { return downloads.at(-1); },
    get downloads() { return downloads; },
    get abortCount() { return abortCount; },
    get anchorClicks() { return anchorClicks; },
    get latestToast() { return toasts.findLast(toast => toast.isConnected)?.textContent; },
    get timerDelays() { return timers.filter(timer => !timer.cancelled).map(timer => timer.delay); },
    fireTimer(delay) { timers.find(timer => timer.delay === delay && !timer.cancelled)?.callback(); },
    clickClose() { toasts.findLast(item => item.isConnected)?.children.find(el => el.textContent === '关闭')?.click(); },
    clickSave() {
      const toast = toasts.findLast(item => item.isConnected);
      const button = toast?.children?.find(child => child.tagName === 'A' && child.textContent === '保存文件');
      assert.equal(button?.href, 'blob:test');
      assert.ok(button, 'fallback toast must offer a save button');
      button.click();
    },
  };
}

test('exporter reports success only after the download completes', async () => {
  const harness = exporterDownloadHarness();
  const task = harness.api.runExport(harness.context, harness.action);
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(harness.downloadDetails, 'Tampermonkey must receive the Markdown download');
  assert.match(harness.downloadDetails.name, /\.md$/);
  assert.equal(harness.downloadDetails.url instanceof Blob, true);
  assert.equal(harness.downloadDetails.timeout, 60000);
  assert.doesNotMatch(harness.latestToast, /已导出/);

  harness.downloadDetails.onload();
  await task;
  assert.match(harness.latestToast, /已导出 Markdown/);
});

test('a browser download error keeps the file ready for an explicit save', async () => {
  const harness = exporterDownloadHarness();
  const task = harness.api.runExport(harness.context, harness.action);
  await new Promise(resolve => setImmediate(resolve));

  harness.downloadDetails.onerror({ error: 'not_succeeded' });
  await task;
  assert.equal(harness.anchorClicks, 0);
  assert.match(harness.latestToast, /未能启动或完成下载/);
  assert.match(harness.latestToast, /保存文件/);
  assert.doesNotMatch(harness.latestToast, /已导出/);
  harness.clickSave();
  assert.equal(harness.anchorClicks, 1);
  assert.match(harness.latestToast, /已向浏览器发出保存请求/);
});

test('a missing completion callback aborts the attempt, unlocks the menu and ignores late success', async () => {
  const harness = exporterDownloadHarness();
  const item = {
    style: {}, isConnected: true, textContent: '导出为 MD',
    setAttribute(name, value) { if (name === 'aria-busy') this.busy = value; },
  };
  const task = harness.api.runExport(harness.context, harness.action, item);
  await new Promise(resolve => setImmediate(resolve));
  harness.fireTimer(60000);
  await task;
  assert.equal(harness.abortCount, 1);
  assert.equal(item.busy, 'false');
  assert.match(harness.latestToast, /未收到下载完成回执/);
  assert.match(harness.latestToast, /保存文件/);
  harness.downloadDetails.onload();
  assert.doesNotMatch(harness.latestToast, /已导出/);
});

test('a new export aborts an earlier pending download and ignores its late error', async () => {
  const harness = exporterDownloadHarness();
  const item = {
    style: {}, isConnected: true, textContent: '导出为 MD',
    setAttribute(name, value) { if (name === 'aria-busy') this.busy = value; },
  };
  const first = harness.api.runExport(harness.context, harness.action, item);
  await new Promise(resolve => setImmediate(resolve));
  const oldDownload = harness.downloadDetails;

  const second = harness.api.runExport(harness.context, harness.action, item);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.downloads.length, 2);
  assert.equal(harness.abortCount, 1);
  assert.equal(item.busy, 'true');
  assert.equal(item.style.pointerEvents, 'none');

  harness.downloadDetails.onload();
  await second;
  oldDownload.onerror({ error: 'not_succeeded' });
  await first;
  assert.match(harness.latestToast, /已导出 Markdown/);
});

test('native, disabled and unknown download modes require a manual save', async () => {
  for (const downloadMode of ['native', 'disabled', '']) {
    const harness = exporterDownloadHarness(true, 'Tampermonkey', '5.5.0', { downloadMode });
    await harness.api.runExport(harness.context, harness.action);
    assert.equal(harness.downloads.length, 0);
    assert.equal(harness.anchorClicks, 0);
    assert.doesNotMatch(harness.latestToast, /已导出/);
    harness.clickSave();
    assert.equal(harness.anchorClicks, 1);
    assert.ok(!harness.timerDelays.includes(120000), "the visible link must stay reusable");
    assert.doesNotMatch(harness.latestToast, /已导出/);
    harness.clickClose();
    assert.ok(harness.timerDelays.includes(120000));
    assert.equal(harness.latestToast, undefined);
  }
});

test('old or unsupported managers keep the manual download option', async () => {
  for (const args of [[false], [true, 'Violentmonkey'], [true, 'Tampermonkey', '5.3.3']]) {
    const harness = exporterDownloadHarness(...args);
    await harness.api.runExport(harness.context, harness.action);
    assert.equal(harness.downloads.length, 0);
    assert.equal(harness.anchorClicks, 0);
    assert.match(harness.latestToast, /保存文件/);
    harness.clickSave();
    assert.equal(harness.anchorClicks, 1);
    assert.doesNotMatch(harness.latestToast, /已导出/);
  }
});

test('exporter uses GM_download on Tampermonkey 5.4.0', async () => {
  const harness = exporterDownloadHarness(true, 'Tampermonkey', '5.4.0');
  const task = harness.api.runExport(harness.context, harness.action);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(harness.downloads.length, 1);
  assert.equal(harness.downloadDetails.url instanceof Blob, true);
  assert.equal(harness.anchorClicks, 0);
  harness.downloadDetails.onload();
  await task;
  assert.match(harness.latestToast, /已导出 Markdown/);
});

test('a stale onload after abort does not report success', async () => {
  const harness = exporterDownloadHarness();
  const first = harness.api.runExport(harness.context, harness.action);
  await new Promise(resolve => setImmediate(resolve));
  const oldDownload = harness.downloadDetails;

  const second = harness.api.runExport(harness.context, harness.action);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.abortCount, 1);

  oldDownload.onload();
  await first;
  assert.doesNotMatch(harness.latestToast, /已导出/);

  harness.downloadDetails.onerror({ error: 'not_succeeded' });
  await second;
  assert.match(harness.latestToast, /未能启动或完成下载/);
  assert.doesNotMatch(harness.latestToast, /已导出/);
});

test('exporter reports a startup failure when GM_download throws synchronously', async () => {
  const harness = exporterDownloadHarness(true, 'Tampermonkey', '5.5.0', { throwOnDownload: true });
  await harness.api.runExport(harness.context, harness.action);

  assert.equal(harness.downloads.length, 1);
  assert.equal(harness.anchorClicks, 0);
  assert.match(harness.latestToast, /油猴未能启动下载/);
  assert.match(harness.latestToast, /保存文件/);
  assert.doesNotMatch(harness.latestToast, /已导出/);
});

test('exporter falls back to a browser link on Tampermonkey config errors', async () => {
  for (const reason of ['not_whitelisted', 'not_permitted', 'not_enabled', 'not_supported']) {
    const harness = exporterDownloadHarness();
    const task = harness.api.runExport(harness.context, harness.action);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(harness.anchorClicks, 0);
    harness.downloadDetails.onerror({ error: reason });
    await task;
    assert.equal(harness.anchorClicks, 0, reason);
    assert.match(harness.latestToast, /保存文件/);
    assert.doesNotMatch(harness.latestToast, /已导出/);
    harness.clickSave();
    assert.equal(harness.anchorClicks, 1, reason);
  }
});

test('copy waits for clipboard confirmation and does not trigger a download', async () => {
  const harness = exporterDownloadHarness();
  const task = harness.api.runExport(harness.context, harness.copyAction);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.copies.length, 1);
  assert.equal(harness.copies[0].format, 'text');
  assert.match(harness.copies[0].text, /## 评论楼层/);
  assert.match(harness.copies[0].text, /根评论/);
  assert.equal(harness.downloads.length, 0);
  assert.doesNotMatch(harness.latestToast, /已复制/);
  harness.copies[0].done();
  await task;
  assert.match(harness.latestToast, /已复制到剪贴板/);
});

test('an oversized thread stops collecting replies without touching the clipboard', async () => {
  for (const [declared, observed] of [[300, 20], [200, 201]]) {
    const harness = exporterDownloadHarness();
    let replyRequests = 0;
    harness.api.setRequest(async url => {
      assert.match(url, /reply\/reply/, 'the copy path should stop before requesting subtitles');
      replyRequests++;
      return { code: 0, data: { root: harness.context.seedReply, page: { count: declared },
        replies: Array.from({ length: observed }, (_, i) => ({ rpid_str: String(i + 2) })) } };
    });
    await harness.api.runExport(harness.context, harness.copyAction);
    assert.equal(replyRequests, 1);
    assert.equal(harness.copies.length, 0);
    assert.equal(harness.downloads.length, 0);
    assert.match(harness.latestToast, /未复制：.*回复超过 200 条.*导出为 MD/);
  }
});

test('the copy limit counts UTF-8 bytes even when there are few replies', async () => {
  const harness = exporterDownloadHarness();
  harness.context.seedReply.content.message = '文'.repeat(90000);
  await harness.api.runExport(harness.context, harness.copyAction);
  assert.equal(harness.copies.length, 0);
  assert.match(harness.latestToast, /未复制：Markdown 超过 256 KiB/);
});

test('missing clipboard confirmation does not report success', async () => {
  const harness = exporterDownloadHarness();
  const task = harness.api.runExport(harness.context, harness.copyAction);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.copies.length, 1);
  harness.fireTimer(10000);
  await task;
  assert.match(harness.latestToast, /未收到复制确认/);
  harness.copies[0].done();
  assert.doesNotMatch(harness.latestToast, /已复制/);
});

test('exporter resolves the clicked root comment directly from action renderer __data', () => {
  const api = exporter();
  const action = {
    tagName: 'BILI-COMMENT-ACTION-BUTTONS-RENDERER',
    __data: {
      rpid: 314390848657,
      rpid_str: '314390848657',
      root: 0,
      root_str: '0',
      oid: 117290507045669,
      oid_str: '117290507045669',
      type: 1,
      like: 67,
      member: { mid: '325888754', uname: '狐鸽鸽儿' },
      content: { message: '测试根评论' },
      reply_control: { location: 'IP属地：重庆' },
    },
  };

  const context = api.resolveCommentExportContext(action);
  assert.deepEqual(
    {
      oid: context.oid,
      type: context.type,
      rootId: context.rootId,
      selectedReplyId: context.selectedReplyId,
    },
    {
      oid: '117290507045669',
      type: 1,
      rootId: '314390848657',
      selectedReplyId: '314390848657',
    }
  );
});

test('exporter resolves a sub reply to its root while preserving selected rpid', () => {
  const api = exporter();
  const action = {
    __data: {
      rpid_str: '20002',
      root_str: '20001',
      root: 20001,
      oid_str: '123',
      type: 1,
      content: { message: 'sub' },
      member: {},
    },
  };

  const context = api.resolveCommentExportContext(action);
  assert.equal(context.rootId, '20001');
  assert.equal(context.selectedReplyId, '20002');
});

test('exporter recognizes the actual Bilibili three-dot button path and menu host', () => {
  const api = exporter();
  const menuHost = { tagName: 'BILI-COMMENT-MENU' };
  const more = {
    nodeType: 1,
    id: 'more',
    querySelector: selector => selector === 'bili-comment-menu' ? menuHost : null,
  };
  const button = {
    nodeType: 1,
    tagName: 'BUTTON',
    parentElement: more,
  };
  const action = {
    tagName: 'BILI-COMMENT-ACTION-BUTTONS-RENDERER',
    shadowRoot: { querySelector: () => menuHost },
  };
  const path = [button, more, action];

  assert.equal(api.findMoreButtonTrigger(path), button);
  assert.equal(api.findCommentActionRendererInPath(path), action);
  assert.equal(api.findBiliCommentMenuHost(path, action), menuHost);
});

test('exporter injects download and copy actions once', () => {
  const api = exporter({ document: { createElement: makeLi } });
  const appended = [];
  const template = makeLi();

  const options = {
    querySelector(selector) {
      if (selector === 'li') return template;
      const match = selector.match(/data-bce-action="([^"]+)"/);
      if (!match) return null;
      return appended.find(item =>
        item.classNameSet.has('bce-menu-export-item') &&
        item.dataset.bceAction === match[1]
      ) || null;
    },
    appendChild(item) {
      appended.push(item);
      item.isConnected = true;
    },
  };

  const context = {
    oid: '123',
    type: 1,
    rootId: '10001',
    selectedReplyId: '10001',
  };

  for (const action of api.EXPORT_ACTIONS) {
    api.ensureMenuAction(options, context, action);
  }
  api.ensureMenuAction(options, context, api.EXPORT_ACTIONS[0]);

  assert.deepEqual(appended.map(item => [item.dataset.bceAction, item.textContent]), [
    ['download-md', '导出为 MD'], ['copy-md', '复制到剪贴板'],
  ]);
});

function makeLi() {
  const classNameSet = new Set();
  return {
    tagName: 'LI',
    dataset: {},
    style: {},
    classNameSet,
    classList: { add: value => classNameSet.add(value) },
    textContent: '',
    title: '',
    isConnected: false,
    cloneNode: () => makeLi(),
    removeAttribute() {},
    addEventListener() {},
    setAttribute() {},
    remove() { this.removed = true; },
  };
}

test('exporter paginates, deduplicates and flattens replies', async () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const reply = (id, parent = '1', extra = {}) => ({
    rpid_str: id,
    root_str: id === '1' ? '0' : '1',
    root: id === '1' ? 0 : 1,
    parent_str: id === '1' ? '0' : parent,
    parent: id === '1' ? 0 : Number(parent),
    ctime: 1789787077,
    like: Number(id),
    member: { mid: id, uname: `用户${id}` },
    content: { message: `回复${id}` },
    reply_control: { location: `IP属地：地区${id}` },
    ...extra,
  });

  const pages = [
    [reply('2', '1', { replies: [reply('3', '2')] })],
    [reply('3', '2'), reply('4', '1')],
    [reply('5', '1')],
  ];

  let requestIndex = 0;
  api.setRequest(async () => ({
    code: 0,
    data: {
      root: reply('1', '0'),
      replies: pages[requestIndex++] || [],
      page: { count: 4 },
    },
  }));
  api.setDelay(async () => {});

  const result = await api.fetchThread({
    oid: '123',
    type: 1,
    rootId: '1',
    selectedReplyId: '3',
    seedReply: reply('3', '2'),
  });

  assert.equal(result.exporter.version, '1.4.0');
  assert.equal(result.exporter.duplicateReplyCount, 1);
  assert.equal(result.exporter.complete, true);
  assert.equal(result.exporter.expectedReplyCount, 4);
  assert.equal(result.exporter.actualReplyCount, 4);
  assert.deepEqual(Array.from(result.replies, item => item.rpid), ['2', '3', '4', '5']);
  assert.equal(result.selected.rpid, '3');
  assert.equal(result.selected.location, 'IP属地：地区3');
  assert.equal(result.root.like, 1);
});

test('exporter marks repeated pagination as incomplete', async () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });
  const root = {
    rpid_str: '1',
    root: 0,
    member: {},
    content: { message: 'root' },
  };
  const child = {
    rpid_str: '2',
    root: 1,
    parent: 1,
    member: {},
    content: { message: 'child' },
  };

  let requests = 0;
  api.setRequest(async () => {
    requests += 1;
    return {
      code: 0,
      data: { root, replies: [child], page: { count: 99 } },
    };
  });
  api.setDelay(async () => {});

  const result = await api.fetchThread({
    oid: '123',
    type: 1,
    rootId: '1',
    selectedReplyId: '1',
    seedReply: root,
  });

  assert.equal(requests, 2);
  assert.equal(result.exporter.complete, false);
  assert.equal(result.exporter.truncated, true);
  assert.equal(result.exporter.actualReplyCount, 1);
});

test('exporter Markdown includes likes, UID, IP location and reply target', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const root = api.normalizeReply({
    rpid_str: '1',
    root: 0,
    parent: 0,
    ctime: 1789787077,
    like: 67,
    member: { mid: '10', uname: '根用户' },
    content: { message: '根评论' },
    reply_control: { location: 'IP属地：重庆' },
  });
  const child = api.normalizeReply({
    rpid_str: '2',
    root: 1,
    parent: 1,
    ctime: 1789787078,
    like: 8,
    member: { mid: '20', uname: '回复用户' },
    content: { message: '回复正文' },
    reply_control: { location: 'IP属地：广东' },
  });

  const markdown = api.formatThreadMarkdown({
    exporter: {
      complete: true,
      actualReplyCount: 1,
      expectedReplyCount: 1,
    },
    source: {
      title: '测试视频',
      url: 'https://www.bilibili.com/video/BV1234567890',
      bvid: 'BV1234567890',
      oid: '123',
      rootRpid: '1',
      selectedRpid: '2',
    },
    selected: child,
    root,
    replies: [child],
  });

  assert.match(markdown, /<a id="msg-0001"><\/a>/);
  assert.match(markdown, /<a id="msg-0002"><\/a>/);
  assert.match(markdown, /点赞 67/);
  assert.match(markdown, /UID 10/);
  assert.match(markdown, /IP属地：重庆/);
  assert.match(markdown, /回复 \[0001\]\(#msg-0001\) 根用户\s*$/m);
  assert.doesNotMatch(markdown, /回复 \[0001\]\(#msg-0001\) 根用户：「根评论」/);
  assert.match(markdown, /直接回复 1 条/);
  assert.doesNotMatch(markdown, /children-0001/);
  assert.match(markdown, /IP属地：广东/);
  assert.doesNotMatch(markdown, /## 选中的评论/);
  assert.doesNotMatch(markdown, /schema v/i);
});

test('stable exporter suppresses shallow redundancy but keeps deep navigation', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const make = (id, parent, message) => api.normalizeReply({
    rpid_str: String(id),
    root: id === 1 ? 0 : 1,
    parent,
    ctime: 1789787000 + id,
    member: { mid: String(id), uname: `用户${id}` },
    content: { message },
  });

  const root = make(1, 0, '这是会被大量 L1 回复重复引用的根评论摘要');
  const replies = [
    make(2, 1, '第一层'),
    make(3, 2, '第二层'),
    make(4, 3, '第三层'),
    make(5, 4, '第四层'),
  ];

  const thread = {
    exporter: { complete: true, actualReplyCount: 4, expectedReplyCount: 4 },
    source: { title: '密度测试', url: '', bvid: '', oid: '1', rootRpid: '1', selectedRpid: '5' },
    root,
    replies,
  };

  const markdown = api.formatThreadMarkdown(thread);

  assert.match(markdown, /回复 \[0001\]\(#msg-0001\) 用户1\s*$/m);
  assert.doesNotMatch(markdown, /回复 \[0001\]\(#msg-0001\) 用户1：「/);

  assert.match(markdown, /回复 \[0002\]\(#msg-0002\) 用户2：「第一层」/);
  assert.match(markdown, /回复 \[0003\]\(#msg-0003\) 用户3：「第二层」/);
  assert.match(markdown, /回复 \[0004\]\(#msg-0004\) 用户4：「第三层」/);

  assert.doesNotMatch(markdown, /路径：\[0001\]\(#msg-0001\) → \[0002\]\(#msg-0002\) → \[0003\]\(#msg-0003\)$/m);
  assert.doesNotMatch(markdown, /路径：\[0001\]\(#msg-0001\) → \[0002\]\(#msg-0002\)$/m);
  assert.match(markdown, /路径：\[0001\]\(#msg-0001\) → \[0002\]\(#msg-0002\) → \[0003\]\(#msg-0003\) → \[0004\]\(#msg-0004\) → \[0005\]\(#msg-0005\)/);
});

test('exporter graph keeps deep reply chains flat and precise', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const make = (id, parent, message) => api.normalizeReply({
    rpid_str: String(id),
    root: id === 1 ? 0 : 1,
    parent,
    ctime: 1789787000 + id,
    member: { mid: String(id), uname: `用户${id}` },
    content: { message },
  });

  const root = make(1, 0, '根');
  const replies = [
    make(2, 1, '第一层'),
    make(3, 2, '第二层'),
    make(4, 3, '第三层'),
    make(5, 4, '第四层'),
    make(6, 5, '第五层'),
    make(7, 6, '第六层'),
  ];

  const thread = {
    exporter: { complete: true, actualReplyCount: 6, expectedReplyCount: 6 },
    source: { title: '深链', url: '', bvid: '', oid: '1', rootRpid: '1', selectedRpid: '7' },
    selected: replies.at(-1),
    root,
    replies,
  };

  const graph = api.buildThreadGraph(thread);
  const markdown = api.formatThreadMarkdown(thread);

  assert.equal(graph.nodeById.get('7').depth, 6);
  assert.match(markdown, /回复 \[0006\]\(#msg-0006\) 用户6：「第五层」/);
  assert.match(markdown, /路径：\[0001\]\(#msg-0001\) → \[0002\]\(#msg-0002\) → … → \[0005\]\(#msg-0005\) → \[0006\]\(#msg-0006\) → \[0007\]\(#msg-0007\)/);
  assert.doesNotMatch(markdown, /^ {4,}/m);
});


test('exporter distinguishes explicit, inferred, missing and abnormal relations', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const make = (id, parent, root = 1, ctime = 1000 + id) => api.normalizeReply({
    rpid_str: String(id),
    root,
    parent,
    ctime,
    member: { mid: String(id), uname: `用户${id}` },
    content: { message: `消息${id}` },
  });

  const thread = {
    exporter: {
      complete: true,
      actualReplyCount: 5,
      expectedReplyCount: 5,
      duplicateReplyCount: 2,
    },
    source: {
      title: '关系校验',
      url: '',
      bvid: '',
      oid: '1',
      rootRpid: '1',
      selectedRpid: '2',
    },
    root: make(1, 0, 0, 1000),
    replies: [
      make(2, 1, 1, 1001),
      make(3, 0, 1, 1002),
      make(4, 999, 1, 1003),
      make(5, 5, 1, 1004),
      make(6, 1, 777, 999),
    ],
  };

  const graph = api.buildThreadGraph(thread);
  const markdown = api.formatThreadMarkdown(thread);

  assert.equal(graph.integrity.total, 5);
  assert.equal(graph.integrity.explicitResolved, 2);
  assert.equal(graph.integrity.inferred, 1);
  assert.equal(graph.integrity.missing, 1);
  assert.equal(graph.integrity.abnormal, 2);

  assert.equal(graph.relationById.get('2').source, 'explicit');
  assert.equal(graph.relationById.get('3').source, 'root');
  assert.equal(graph.relationById.get('4').source, 'explicit');

  assert.ok(graph.issuesById.get('5').has('self-cycle'));
  assert.ok(graph.issuesById.get('6').has('cross-root'));
  assert.ok(graph.issuesById.get('6').has('time-reversal'));

  assert.match(markdown, /关系完整度：2 \/ 5/);
  assert.match(markdown, /推断关系：1/);
  assert.match(markdown, /缺失父消息：1（涉及 1 条回复）/);
  assert.match(markdown, /异常关系：2/);
  assert.match(markdown, /重复 rpid：2/);
  assert.match(markdown, /推断回复 \[0001\]\(#msg-0001\)/);
  assert.match(markdown, /关系异常索引/);
});

test('exporter detects multi-node cycles without recursion', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const make = (id, parent) => api.normalizeReply({
    rpid_str: String(id),
    root: 1,
    parent,
    ctime: 1000 + id,
    member: { mid: String(id), uname: `用户${id}` },
    content: { message: `消息${id}` },
  });

  const graph = api.buildThreadGraph({
    exporter: { complete: true, actualReplyCount: 3, expectedReplyCount: 3 },
    source: { title: '环', url: '', bvid: '', oid: '1', rootRpid: '1', selectedRpid: '2' },
    root: api.normalizeReply({
      rpid_str: '1',
      root: 0,
      parent: 0,
      ctime: 999,
      member: { mid: '1', uname: '根' },
      content: { message: '根' },
    }),
    replies: [
      make(2, 3),
      make(3, 4),
      make(4, 2),
    ],
  });

  assert.equal(graph.nodeById.get('2').depth, null);
  assert.equal(graph.nodeById.get('3').depth, null);
  assert.equal(graph.nodeById.get('4').depth, null);
  assert.ok(graph.issuesById.get('2').has('cycle'));
  assert.ok(graph.issuesById.get('3').has('cycle'));
  assert.ok(graph.issuesById.get('4').has('cycle'));
  assert.equal(graph.integrity.abnormal, 3);
});

test('exporter handles a 1000-level chain with bounded breadcrumbs', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const root = api.normalizeReply({
    rpid_str: '1',
    root: 0,
    parent: 0,
    ctime: 1000,
    member: { mid: '1', uname: '根' },
    content: { message: '根' },
  });

  const replies = [];
  for (let id = 2; id <= 1001; id += 1) {
    replies.push(api.normalizeReply({
      rpid_str: String(id),
      root: 1,
      parent: id - 1,
      ctime: 1000 + id,
      member: { mid: String(id), uname: `用户${id}` },
      content: { message: `消息${id}` },
    }));
  }

  const thread = {
    exporter: { complete: true, actualReplyCount: 1000, expectedReplyCount: 1000 },
    source: { title: '千层深链', url: '', bvid: '', oid: '1', rootRpid: '1', selectedRpid: '1001' },
    root,
    replies,
  };

  const graph = api.buildThreadGraph(thread);
  const markdown = api.formatThreadMarkdown(thread);
  const deepest = graph.nodeById.get('1001');

  assert.equal(deepest.depth, 1000);
  assert.equal(graph.integrity.explicitResolved, 1000);
  assert.equal(graph.integrity.abnormal, 0);
  assert.match(markdown, /路径：\[0001\]\(#msg-0001\) → \[0002\]\(#msg-0002\) → … → \[0999\]\(#msg-0999\) → \[1000\]\(#msg-1000\) → \[1001\]\(#msg-1001\)/);
  assert.doesNotMatch(markdown, /^ {4,}/m);
});

test('exporter keeps a 500-reply fanout bounded in the main body', () => {
  const api = exporter({
    document: { querySelector: () => null, title: '测试视频' },
  });

  const root = api.normalizeReply({
    rpid_str: '1',
    root: 0,
    parent: 0,
    ctime: 1000,
    member: { mid: '1', uname: '根' },
    content: { message: '根' },
  });

  const replies = [];
  for (let id = 2; id <= 501; id += 1) {
    replies.push(api.normalizeReply({
      rpid_str: String(id),
      root: 1,
      parent: 1,
      ctime: 1000 + id,
      member: { mid: String(id), uname: `用户${id}` },
      content: { message: `消息${id}` },
    }));
  }

  const thread = {
    exporter: { complete: true, actualReplyCount: 500, expectedReplyCount: 500 },
    source: { title: '大分叉', url: '', bvid: '', oid: '1', rootRpid: '1', selectedRpid: '1' },
    root,
    replies,
  };

  const graph = api.buildThreadGraph(thread);
  const markdown = api.formatThreadMarkdown(thread);

  assert.equal(graph.childrenById.get('1').length, 500);
  assert.equal(graph.integrity.explicitResolved, 500);
  assert.match(markdown, /直接回复 500 条/);
  assert.doesNotMatch(markdown, /children-0001|大分叉完整索引/);
  assert.equal((markdown.match(/<a id="msg-/g) || []).length, 501);
});

test('starting a new export task cancels and aborts the previous task', () => {
  const api = exporter();
  let aborted = 0;

  const first = api.beginExportTask();
  first.abortCurrentRequest = () => { aborted += 1; };
  const second = api.beginExportTask();

  assert.equal(first.cancelled, true);
  assert.equal(aborted, 1);
  assert.equal(second.cancelled, false);
  assert.equal(api.runtime.export.activeTask, second);
});

test('BiliEcho observes JSON XHR but ignores unrelated reuse', () => {
  const XHR = xhrClass();
  const api = anti({ window: { XMLHttpRequest: XHR } });
  const received = [];

  api.setObserve((url, text) => received.push(JSON.parse(text)));
  api.patchXhr();

  const xhr = new XHR();
  xhr.open('POST', 'https://api.bilibili.com/x/v2/reply/add');
  xhr.send();
  xhr.complete({ code: 0 }, 'json');
  xhr.open('GET', 'https://api.bilibili.com/other');
  xhr.send();
  xhr.complete({ unrelated: true });

  assert.equal(received.length, 1);
  assert.equal(received[0].code, 0);
});

test('BiliEcho cancellation prevents fallback requests after fetch fails', async () => {
  const api = anti();
  let fallback = 0;

  api.setFetch(async () => {
    api.STATE.cancelVersion++;
    throw new Error('offline');
  });
  api.setGm(async () => {
    fallback++;
    return { code: 0 };
  });

  await assert.rejects(
    api.requestJson('https://api.bilibili.com/x/v2/reply', { token: { version: 0 } }),
    { name: 'BfcCancelledError' }
  );
  assert.equal(fallback, 0);
});

test('BiliForge owns the live quality controller', () => {
  const code = source('biliforge');
  assert.match(code, /@version\s+1\.1\.0/);
  assert.match(code, /const LiveQualityController = \{/);
  assert.match(code, /const LiveFailureGuard = \{/);
  assert.match(code, /const LiveCDNOptimizer = \{/);
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', 'bilibili-live-auto-quality.user.js')),
    false
  );
});

test('README BiliForge version matches the userscript header', () => {
  const script = source('biliforge');
  const readme = repoFile('README.md');

  const scriptVersion = script.match(/^\/\/ @version\s+([^\s]+)$/m)?.[1];
  const readmeVersion = readme.match(/^- BiliForge \*\*([^*]+)\*\*：/m)?.[1];

  assert.ok(scriptVersion, 'missing BiliForge @version');
  assert.equal(readmeVersion, scriptVersion);
});

test('BiliForge live quality applies the latest visibility request during menu loading', () => {
  const pending = [];
  const clicks = [];
  const item = (text, rank) => ({
    textContent: text,
    dataset: { qn: rank },
    getAttribute: () => null,
    click: () => clicks.push(text),
  });
  let items = [];
  const high = item('原画', '10000');
  const low = item('流畅', '80');
  const medium = item('高清', '150');
  const doc = {
    hidden: false,
    querySelector: selector => selector.includes('.active') ? medium : { click() {} },
    querySelectorAll: () => items,
  };

  const api = liveQuality({
    document: doc,
    setTimeout: fn => pending.push(fn),
  });

  api.quality.selectQuality('low', false);
  api.quality.selectQuality('high', false);
  items = [high, medium, low];
  assert.equal(pending.length, 1);
  while (pending.length) pending.shift()();

  assert.deepEqual(clicks, ['原画']);
  assert.equal(api.quality.switching, false);
  assert.equal(api.quality.pendingSelection, null);
});

test('BiliForge FailureGuard temporarily blocks auto-high without erasing the user preference', () => {
  const clicks = [];
  const writes = [];
  const high = {
    textContent: '原画',
    dataset: { qn: '10000' },
    getAttribute: () => null,
    click: () => clicks.push('原画'),
  };
  const low = {
    textContent: '流畅',
    dataset: { qn: '80' },
    getAttribute: () => null,
    click: () => clicks.push('流畅'),
  };
  const doc = {
    hidden: false,
    querySelector: selector => selector.includes('.active') ? low : { click() {} },
    querySelectorAll: () => [high, low],
  };
  const win = {
    forceHighestQuality: true,
    localStorage: {
      getItem: key => key === 'forceHighestQuality' ? 'true' : null,
      setItem: (key, value) => writes.push([key, String(value)]),
    },
  };
  const api = liveQuality({ document: doc, window: win });

  api.failureGuard.trip();
  api.quality.selectQuality('high', false);

  assert.equal(api.failureGuard.canAutoHigh(), false);
  assert.equal(win.forceHighestQuality, true);
  assert.deepEqual(writes, []);
  assert.deepEqual(clicks, []);

  api.failureGuard.recover();

  assert.equal(api.failureGuard.canAutoHigh(), true);
  assert.equal(win.forceHighestQuality, true);
  assert.deepEqual(writes, []);
});

test('BiliForge skips redundant live quality clicks and refreshes', () => {
  const clicks = [];
  const pending = [];
  const high = {
    textContent: '原画',
    dataset: { qn: '10000' },
    getAttribute: () => null,
    click: () => clicks.push('原画'),
  };
  const low = {
    textContent: '流畅',
    dataset: { qn: '80' },
    getAttribute: () => null,
    click: () => clicks.push('流畅'),
  };
  const doc = {
    hidden: false,
    querySelector: selector => {
      if (selector.includes('.active')) return high;
      if (selector === '.quality-wrap') return { click() {} };
      return null;
    },
    querySelectorAll: () => [high, low],
  };

  const api = liveQuality({
    document: doc,
    setTimeout: fn => pending.push(fn),
  });

  api.quality.selectQuality('high', true);

  assert.deepEqual(clicks, []);
  assert.deepEqual(pending, []);
});

test('a delayed return to an already selected high quality does not click or refresh', () => {
  const pending = [];
  const clicks = [];
  const high = { textContent: '原画', click: () => clicks.push('high') };
  const low = { textContent: '流畅', click: () => clicks.push('low') };
  let items = [];
  const { quality } = liveQuality({
    document: {
      querySelector: s => s.includes('.active') ? high : { click() {} },
      querySelectorAll: () => items,
    },
    setTimeout: fn => pending.push(fn),
  });
  quality.switchToLow();
  quality.switchToHigh(true);
  items = [high, low];
  pending.shift()();
  assert.deepEqual(clicks, []);
  assert.deepEqual(pending, []);
  assert.equal(quality.switching, false);
});

test('live policies persist, ignore disabled options and invalidate delayed refreshes', () => {
  const commands = new Map(), pending = [], clicks = [], writes = [];
  const win = new EventTarget();
  win.localStorage = { getItem: () => 'visible', setItem: (key, value) => writes.push([key, value]) };
  const doc = new EventTarget();
  doc.hidden = false;
  doc.hasFocus = () => false;
  const option = text => ({ textContent: text, click() { active = this; clicks.push(text); } });
  const low = option('流畅'), high = option('1080p');
  let active = low;
  doc.querySelector = s => s.includes('.active') ? active : option('refresh');
  doc.querySelectorAll = () => [{ ...option('4K'), disabled: true }, high, low];
  const { quality } = liveQuality({
    document: doc, window: win, setTimeout: fn => pending.push(fn),
    GM_registerMenuCommand: (label, fn) => commands.set(label, fn),
  });
  quality.init();
  win.dispatchEvent(new Event('blur'));
  assert.deepEqual(clicks, ['1080p']);
  doc.hidden = true;
  win.dispatchEvent(new Event('focus'));
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(clicks, ['1080p', '流畅']);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(pending.length, 1);
  commands.get('BiliForge 直播 · 手动选择画质')();
  pending.shift()();
  win.dispatchEvent(new Event('blur'));
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(clicks, ['1080p', '流畅', '1080p']);
  assert.deepEqual(writes, [['biliforge.live.qualityPolicy', 'manual']]);
  commands.get('BiliForge 直播 · 失焦或隐藏时降画质')();
  assert.equal(clicks.at(-1), '流畅');
});

test('manual mode aborts an in-flight menu selection and disables forced quality URLs', () => {
  const pending = [], clicks = [];
  let items = [];
  const { quality, cdn, network } = liveQuality({
    location: { host: 'live.bilibili.com' },
    window: { forceHighestQuality: true },
    document: {
      querySelector: s => s.includes('.active') ? { textContent: '原画' } : { click() {} },
      querySelectorAll: () => items,
    },
    setTimeout: fn => pending.push(fn),
  });
  cdn.init();
  const rule = network.rules.get('live-cdn-optimizer');
  const url = 'https://host.bilivideo.com/live-bvc/1/live_123_456_low.m3u8';
  assert.notEqual(rule(url), null);
  quality.switchToLow();
  quality.setPolicy('manual');
  items = [{ textContent: '流畅', click: () => clicks.push('low') }];
  while (pending.length) pending.shift()();
  assert.deepEqual(clicks, []);
  assert.equal(rule(url), null);
});

test('all five primary scripts have matching README install versions and update targets', () => {
  const readme = repoFile('README.md');
  for (const [name, label] of [
    ['biliforge', 'BiliForge'], ['biliframe', 'BiliFrame'], ['biliecho', 'BiliEcho'],
    ['bilibili-comment-thread-exporter', '评论楼层导出器'], ['bilibili-live-prophecy', 'B站直播预言'],
  ]) {
    const script = source(name);
    const version = script.match(/^\/\/ @version\s+(\S+)/m)[1];
    const url = `https://raw.githubusercontent.com/yunnre060214-sudo/bilibili-userscripts/main/${name}.user.js`;
    assert.ok(readme.includes(`[安装 ${label} ${version}](${url})`), label);
    for (const key of ['downloadURL', 'updateURL']) {
      const actual = script.match(new RegExp(`^// @${key}\\s+(\\S+)`, 'm'))[1];
      assert.equal(actual.replace('/refs/heads/main/', '/main/'), url);
    }
  }
});
