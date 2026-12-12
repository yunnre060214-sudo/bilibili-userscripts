// ==UserScript==
// @name         Bilibili Comment Thread Exporter
// @name:zh-CN   B站评论楼层导出器
// @namespace    https://space.bilibili.com/1937432404
// @version      1.4.0
// @updateURL    https://raw.githubusercontent.com/yunnre060214-sudo/bilibili-userscripts/refs/heads/main/bilibili-comment-thread-exporter.user.js
// @downloadURL  https://raw.githubusercontent.com/yunnre060214-sudo/bilibili-userscripts/refs/heads/main/bilibili-comment-thread-exporter.user.js
// @description  Download video subtitles and a complete Bilibili comment thread together as Markdown from the native three-dot menu.
// @description:zh-CN 在 B 站评论三点菜单中下载或复制 Markdown，在楼层上方附上当前分 P 的字幕正文，并保留精确回复关系。油猴菜单可单独下载 SRT 或复制字幕。
// @author       素晴
// @match        https://www.bilibili.com/video/*
// @connect      api.bilibili.com
// @connect      bilibili.com
// @connect      hdslb.com
// @grant        GM_addElement
// @grant        GM_download
// @grant        GM_info
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  const META = Object.freeze({
    id: "bce-thread-exporter",
    version: "1.4.0",
    installGuard: "__bceCommentExporterV1Installed",
  });

  const CONFIG = Object.freeze({
    commentType: 1,
    replyPageSize: 20,
    maxReplyPages: 250,
    pageDelayMs: 250,
    requestMaxAttempts: 3,
    retryBaseDelayMs: 350,
    requestTimeoutMs: 30000,
    subtitleRequestTimeoutMs: 8000,
    subtitleTrackLimit: 3,
    subtitleParagraphChars: 260,
    subtitleParagraphSeconds: 60,
    subtitleParagraphGapSeconds: 2,
    menuContextTtlMs: 8000,
    menuInjectionDelaysMs: Object.freeze([0, 25, 75, 150, 300, 600, 1000]),
    parentExcerptLength: 60,
    parentExcerptMinDepth: 2,
    childPreviewLimit: 12,
    breadcrumbMinDepth: 4,
    breadcrumbMaxSegments: 6,
    clipboardMaxReplies: 200,
    clipboardMaxBytes: 256 * 1024,
    clipboardConfirmTimeoutMs: 10000,
  });

  const API = Object.freeze({
    replyThread: "https://api.bilibili.com/x/v2/reply/reply",
    videoView: "https://api.bilibili.com/x/web-interface/view",
    players: Object.freeze([
      "https://api.bilibili.com/x/player/wbi/v2",
      "https://api.bilibili.com/x/player/v2",
    ]),
  });

  const DOM = Object.freeze({
    actionRendererTag: "bili-comment-action-buttons-renderer",
    menuTag: "bili-comment-menu",
    moreId: "more",
    menuOptions: "#options",
    menuHost: "#more > bili-comment-menu, bili-comment-menu",
    exportItemClass: "bce-menu-export-item",
  });

  const MIME = Object.freeze({
    markdown: "text/markdown;charset=utf-8",
  });

  const EXPORT_ACTIONS = Object.freeze([
    Object.freeze({
      id: "download-md",
      label: "导出为 MD",
      title: "下载视频字幕与本楼 Markdown 文件，按住 Shift 只保存评论",
      successText: "已导出 Markdown",
    }),
    Object.freeze({
      id: "copy-md",
      label: "复制到剪贴板",
      title: "复制本楼与视频字幕的 Markdown，按住 Shift 只复制评论，限 200 条回复及 256 KiB",
      successText: "已复制到剪贴板",
    }),
  ]);

  const runtime = {
    menu: {
      context: null,
      observer: null,
      observedRoot: null,
      observerTimer: 0,
      injectionTimers: [],
    },
    export: {
      activeTask: null,
      nextTaskId: 0,
      itemTasks: new WeakMap(),
    },
    ui: { toastTimer: 0, releaseSaveLink: null },
  };

  const dependencies = {
    requestJson: requestJsonWithRetry,
    waitBetweenPages: delay,
  };

  boot();

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------

  function boot() {
    if (document[META.installGuard]) return;
    installCommentMenuIntegration();
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("下载当前分 P 字幕（SRT）", () => exportSubtitles("srt"));
      GM_registerMenuCommand("复制当前分 P 字幕正文", () => exportSubtitles("text"));
    }
    onReady(() => {
      cleanupLegacyUi();
      document.documentElement?.setAttribute("data-bce-version", META.version);
    });
  }

  function onReady(callback) {
    if (document.readyState === "interactive" || document.readyState === "complete") {
      callback();
      return;
    }
    document.addEventListener("DOMContentLoaded", callback, { once: true });
  }

  function cleanupLegacyUi() {
    document.getElementById(`${META.id}-shell`)?.remove();
    document.getElementById(`${META.id}-style`)?.remove();

    document.querySelectorAll?.(".bce-inline-btn").forEach((element) => element.remove());
    document.querySelectorAll?.("[data-bce-export-root]").forEach((element) => {
      element.removeAttribute("data-bce-export-root");
    });
  }

  // ---------------------------------------------------------------------------
  // Native Bilibili comment-menu integration
  // ---------------------------------------------------------------------------

  function installCommentMenuIntegration() {
    if (document[META.installGuard]) return;
    document[META.installGuard] = true;
    document.addEventListener("pointerdown", handleCommentMenuOpen, true);
    document.addEventListener("click", handleCommentMenuOpen, true);
  }

  function handleCommentMenuOpen(event) {
    const path = getComposedPath(event);
    if (!findMoreButtonTrigger(path)) return;

    const actionRenderer = findCommentActionRendererInPath(path);
    if (!actionRenderer) return;

    const baseContext = resolveCommentExportContext(actionRenderer, path);
    const context = {
      ...baseContext,
      source: captureVideoSource(baseContext || { oid: "" }),
      actionRenderer,
      menuHost: findBiliCommentMenuHost(path, actionRenderer),
      capturedAt: Date.now(),
    };

    activateMenuContext(context);
  }

  function getComposedPath(event) {
    return typeof event?.composedPath === "function"
      ? event.composedPath()
      : [event?.target].filter(Boolean);
  }

  function findMoreButtonTrigger(path) {
    for (const node of path) {
      if (!isElementNode(node)) continue;

      const tag = tagNameOf(node);
      if (tag === "bili-icon") {
        const icon = String(node.getAttribute?.("icon") || "").toLowerCase();
        if (icon.includes("more_vertical")) return node;
      }

      if (tag === "button" && String(node.parentElement?.id || "").toLowerCase() === DOM.moreId) {
        return node;
      }
    }
    return null;
  }

  function findCommentActionRendererInPath(path) {
    return path.find((node) => tagNameOf(node) === DOM.actionRendererTag) || null;
  }

  function findBiliCommentMenuHost(path, actionRenderer) {
    const moreContainer = path.find((node) =>
      isElementNode(node) &&
      String(node.id || "").toLowerCase() === DOM.moreId &&
      typeof node.querySelector === "function"
    );

    return moreContainer?.querySelector?.(DOM.menuTag) ||
      actionRenderer?.shadowRoot?.querySelector?.(DOM.menuHost) ||
      null;
  }

  function activateMenuContext(context) {
    runtime.menu.context = context;
    stopMenuObserver();
    for (const timer of runtime.menu.injectionTimers) clearTimeout(timer);
    runtime.menu.injectionTimers = [];

    for (const delayMs of CONFIG.menuInjectionDelaysMs) {
      const timer = window.setTimeout(() => {
        if (runtime.menu.context !== context) return;
        injectMenuActions(context);
      }, delayMs);
      runtime.menu.injectionTimers.push(timer);
    }
  }

  function injectMenuActions(context) {
    if (!isMenuContextFresh(context)) return false;

    const options = resolveMenuOptions(context);
    if (!options) return false;

    for (const action of EXPORT_ACTIONS) {
      ensureMenuAction(options, context, action);
    }

    watchMenuRoot(context.menuHost, context);
    return true;
  }

  function isMenuContextFresh(context) {
    return Boolean(
      context &&
      Date.now() - context.capturedAt <= CONFIG.menuContextTtlMs
    );
  }

  function resolveMenuOptions(context) {
    if ((!context.menuHost || !context.menuHost.isConnected) && context.actionRenderer?.shadowRoot) {
      context.menuHost = context.actionRenderer.shadowRoot.querySelector(DOM.menuHost);
    }

    return context.menuHost?.shadowRoot?.querySelector?.(DOM.menuOptions) || null;
  }

  function ensureMenuAction(options, context, action) {
    const selector = `.${DOM.exportItemClass}[data-bce-action="${action.id}"]`;
    const contextKey = makeContextKey(context);
    const existing = options.querySelector?.(selector);

    if (existing?.dataset?.bceContextKey === contextKey) {
      existing.__bceContext = context;
      return existing;
    }
    existing?.remove?.();

    const item = createNativeStyleMenuItem(options);
    item.classList?.add(DOM.exportItemClass);
    item.dataset.bceAction = action.id;
    item.dataset.bceContextKey = contextKey;
    item.__bceContext = context;
    item.textContent = action.label;
    item.title = action.title;
    item.style.cursor = "pointer";

    bindMenuActionEvents(item, action);
    options.appendChild(item);
    return item;
  }

  function createNativeStyleMenuItem(options) {
    const nativeItem = options.querySelector?.("li");
    const item = nativeItem ? nativeItem.cloneNode(false) : document.createElement("li");

    item.removeAttribute?.("id");
    item.removeAttribute?.("href");
    item.removeAttribute?.("target");
    return item;
  }

  function bindMenuActionEvents(item, action) {
    const stopNativeAction = (event) => {
      event.stopPropagation();
      event.stopImmediatePropagation?.();
    };

    item.addEventListener("pointerdown", stopNativeAction);
    item.addEventListener("mousedown", stopNativeAction);
    item.addEventListener("click", (event) => {
      event.preventDefault();
      stopNativeAction(event);
      const menuContext = item.__bceContext;
      const comment = menuContext.oid ? menuContext : readPageCommentContext(menuContext.actionRenderer);
      if (!comment) {
        showToast("无法读取本楼编号。请刷新视频页后重试。", "error");
        return;
      }
      runExport({
        ...comment,
        source: { ...menuContext.source, aid: comment.oid, type: comment.type },
      }, action, item, !event.shiftKey);
    });
  }

  function watchMenuRoot(menuHost, context) {
    const root = menuHost?.shadowRoot;
    if (!root || typeof MutationObserver !== "function") return;

    if (
      runtime.menu.observer &&
      runtime.menu.observedRoot === root &&
      runtime.menu.context === context
    ) {
      return;
    }

    stopMenuObserver();

    const observer = new MutationObserver(() => {
      if (runtime.menu.context !== context) return;
      injectMenuActions(context);
    });

    observer.observe(root, { childList: true, subtree: true });

    runtime.menu.observer = observer;
    runtime.menu.observedRoot = root;
    runtime.menu.observerTimer = window.setTimeout(
      stopMenuObserver,
      CONFIG.menuContextTtlMs
    );
  }

  function stopMenuObserver() {
    runtime.menu.observer?.disconnect();
    runtime.menu.observer = null;
    runtime.menu.observedRoot = null;

    if (runtime.menu.observerTimer) {
      clearTimeout(runtime.menu.observerTimer);
      runtime.menu.observerTimer = 0;
    }
  }

  function makeContextKey(context) {
    return [
      context.oid,
      context.type,
      context.rootId,
      context.selectedReplyId,
      context.source?.bvid || "",
      context.source?.page || 1,
    ].join(":");
  }

  // ---------------------------------------------------------------------------
  // Bilibili comment data adapter
  // ---------------------------------------------------------------------------

  function getReplyDataFromElement(element) {
    const pageElement = element?.wrappedJSObject || element;
    // Current Bilibili components receive the reply in the Lit .data property.
    for (const data of [pageElement?.data, element?.__data, pageElement?.__data]) {
      if (!data || typeof data !== "object") continue;

      const candidates = [data.reply, data.root, data.comment, data.data?.reply, data.data?.root, data.data, data];
      const reply = candidates.find((candidate) =>
        candidate && typeof candidate === "object" && getReplyId(candidate)
      );
      if (reply) return reply;
    }
    return null;
  }

  function resolveCommentExportContext(actionRenderer, path = []) {
    const action = actionRenderer?.wrappedJSObject || actionRenderer;
    const comments = path.find((element) => tagNameOf(element) === "bili-comments");
    const [commentType, commentOid] = (comments?.getAttribute("data-params") || "").split(",");
    const renderers = [actionRenderer, ...path.filter((element) =>
      /^bili-comment-(?:reply-|thread-)?renderer$/.test(tagNameOf(element))
    )];
    for (const renderer of renderers) {
      const reply = getReplyDataFromElement(renderer);
      if (!reply) continue;

      const pageRenderer = renderer.wrappedJSObject || renderer;
      const oid = String(reply.oid_str || reply.oid || pageRenderer.oid || action?.oid || commentOid || "");
      if (!oid) return null;

      const selectedReplyId = getReplyId(reply);
      const rootValue = reply.root_str ?? reply.root;
      const rootId = !rootValue || String(rootValue) === "0" ? selectedReplyId : String(rootValue);

      return {
        oid,
        type: normalizeCommentType(reply.type ?? pageRenderer.type ?? action?.type ?? commentType),
        rootId,
        selectedReplyId,
        seedReply: reply,
      };
    }
    return null;
  }

  function readPageCommentContext(renderer) {
    if (!renderer?.isConnected) return null;

    // Only the data lookup runs in the page's JavaScript world. Requests and delivery stay in the userscript.
    const requestEvent = "bce:read-comment-context";
    const responseEvent = "bce:comment-context";
    const source = `(() => {
      const CONFIG = { commentType: ${CONFIG.commentType} };
      ${tagNameOf}
      ${getReplyId}
      ${getReplyDataFromElement}
      ${normalizeCommentType}
      ${resolveCommentExportContext}
      (${installPageCommentReader})(${JSON.stringify(requestEvent)}, ${JSON.stringify(responseEvent)});
    })();`;
    let context = null;
    const receive = (event) => {
      if (typeof event.detail !== "string") return;
      try {
        const comment = JSON.parse(event.detail);
        if ([comment?.oid, comment?.rootId, comment?.selectedReplyId].every((id) => /^[1-9]\d*$/.test(id))) {
          context = comment;
        }
      } catch {
        // Ignore malformed messages from the page.
      }
    };

    renderer.addEventListener(responseEvent, receive);
    let script;
    try {
      const parent = document.head || document.documentElement;
      if (typeof GM_addElement === "function") {
        script = GM_addElement(parent, "script", { textContent: source });
      }
      if (!script) {
        script = document.createElement("script");
        script.textContent = source;
        parent.appendChild(script);
      }
      renderer.dispatchEvent(new Event(requestEvent, { bubbles: true, composed: true }));
    } catch {
      // The menu remains usable for another attempt if the page blocks the lookup.
    } finally {
      script?.remove();
      renderer.removeEventListener(responseEvent, receive);
    }
    return context;
  }

  function installPageCommentReader(requestEvent, responseEvent) {
    const read = (event) => {
      const path = event.composedPath();
      const renderer = path[0];
      if (tagNameOf(renderer) !== "bili-comment-action-buttons-renderer") return;
      const context = resolveCommentExportContext(renderer, path);
      if (!context) return;

      const { seedReply } = context;
      const { parent_str, parent, member, ctime, like, reply_control, rcount, count, content } = seedReply;
      context.seedReply = {
        rpid_str: context.selectedReplyId,
        root_str: seedReply.root_str ?? seedReply.root ?? "0",
        parent_str, parent, member, ctime, like, reply_control, rcount, count, content,
      };
      renderer.dispatchEvent(new CustomEvent(responseEvent, { detail: JSON.stringify(context) }));
    };
    document.addEventListener(requestEvent, read, { capture: true, once: true });
    queueMicrotask(() => document.removeEventListener(requestEvent, read, true));
  }

  function normalizeCommentType(value) {
    const type = Number(value);
    return Number.isFinite(type) && type > 0 ? type : CONFIG.commentType;
  }

  // ---------------------------------------------------------------------------
  // Export orchestration and task lifecycle
  // ---------------------------------------------------------------------------

  async function exportSubtitles(format) {
    const aid = location.pathname.match(/^\/video\/av(\d+)/i)?.[1] || "";
    const source = captureVideoSource({ oid: aid });
    if (!source.aid && !source.bvid) {
      showToast("请在视频播放页获取字幕。", "warning");
      return;
    }
    const task = beginExportTask();
    try {
      showProgress("正在获取视频字幕…", task);
      const subtitles = await fetchVideoSubtitles(source, task, format === "srt");
      throwIfCancelled(task);
      if (subtitles.status !== "ok") {
        showToast(subtitles.reason, "warning");
        return;
      }
      const label = `P${source.page} · ${subtitles.label}`;
      if (format === "text") {
        const text = groupSubtitleCues(subtitles.cues).join("\n\n");
        showToast("正在复制字幕…");
        await copyText(text, task, true);
        throwIfCancelled(task);
        showToast(`已复制字幕正文（${label}）`, "success");
        return;
      }

      const { text, count } = formatSrt(subtitles.cues);
      const skipped = subtitles.cues.length - count;
      const detail = `${label} · ${count} 条` + (skipped ? `，跳过 ${skipped} 条无有效时间轴的字幕` : "");
      const name = `${safeFileName(source.title || source.bvid || aid)}-P${source.page}.srt`;
      showToast("正在保存 SRT…");
      const result = await downloadText(name, text, "application/x-subrip;charset=utf-8", task);
      throwIfCancelled(task);
      if (result.save) {
        showToast(`${result.message}。SRT 已准备好（${detail}）`, "warning", result.save);
      } else {
        showToast(`已导出 SRT（${detail}）`, skipped ? "warning" : "success");
      }
    } catch (error) {
      if (!isCancelledError(error)) showToast(error.message, "error");
    } finally {
      finishExportTask(task);
    }
  }

  function validTime(cue) {
    if (cue.from == null || cue.to == null) return false;
    const start = Math.round(cue.from * 1000);
    const end = Math.round(cue.to * 1000);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start;
  }

  function srtTime(seconds) {
    const ms = Math.round(seconds * 1000);
    const pad = value => String(Math.floor(value)).padStart(2, "0");
    return [pad(ms / 3600000), pad(ms / 60000 % 60), pad(ms / 1000 % 60)].join(":") +
      "," + String(ms % 1000).padStart(3, "0");
  }

  function formatSrt(cues) {
    const blocks = [];
    for (const cue of cues) {
      if (!validTime(cue)) continue;
      const range = srtTime(cue.from) + " --> " + srtTime(cue.to);
      const text = cue.text.split("\n").filter(line => line.trim()).join("\r\n");
      blocks.push([blocks.length + 1, range, text].join("\r\n"));
    }
    return { text: blocks.join("\r\n\r\n") + "\r\n\r\n", count: blocks.length };
  }

  async function runExport(context, action, sourceItem, includeSubtitles = true) {
    const task = beginExportTask();
    const copying = action.id === "copy-md";
    if (sourceItem) runtime.export.itemTasks.set(sourceItem, task);
    setMenuItemBusy(sourceItem, true, action.label);
    showProgress("正在获取完整楼层…", task);

    try {
      const exportContext = { ...context, source: context.source || captureVideoSource(context) };
      const thread = await fetchThread(exportContext, {
        task,
        maxReplies: copying ? CONFIG.clipboardMaxReplies : undefined,
        progress: (current, total) => {
          const totalText = total > 0 ? ` / ${total}` : "";
          const message = `正在获取回复 ${current}${totalText}`;

          if (sourceItem?.isConnected && runtime.export.itemTasks.get(sourceItem) === task) {
            sourceItem.textContent = message;
          }
          showProgress(message, task);
        },
      });

      throwIfCancelled(task);

      if (includeSubtitles) {
        showProgress("正在获取视频字幕…", task);
        thread.subtitles = await fetchVideoSubtitles(thread.source, task);
        throwIfCancelled(task);
      }

      const markdown = formatThreadMarkdown(thread);
      const replyCountText = `${thread.exporter.actualReplyCount} 条回复`;
      const subtitleText = !includeSubtitles ? "，仅评论" : thread.subtitles.status === "ok"
        ? "，含视频字幕"
        : "，字幕未附上，原因见正文";
      const completeText = thread.exporter.truncated
        ? "，分页提前停止"
        : thread.exporter.countMismatch ? "，接口计数有差额" : "";
      const detailText = `${replyCountText}${subtitleText}${completeText}`;
      if (copying) {
        showToast("正在复制 Markdown…");
        await copyText(markdown, task);
      } else {
        showToast("正在保存 Markdown…");
        const result = await deliverMarkdown(thread, markdown, task);
        throwIfCancelled(task);
        if (result.save) {
          showToast(`${result.message}。Markdown 已准备好（${detailText}），点击“保存文件”`, "warning", result.save);
          return;
        }
      }
      throwIfCancelled(task);

      showToast(
        `${action.successText}：${detailText}`,
        thread.exporter.complete && thread.subtitles?.status !== "failed" ? "success" : "warning"
      );
    } catch (error) {
      if (!isCancelledError(error)) {
        showToast(error?.message || String(error), error?.name === "BceClipboardLimitError" ? "warning" : "error");
      }
    } finally {
      finishExportTask(task);
      if (!sourceItem || runtime.export.itemTasks.get(sourceItem) === task) {
        if (sourceItem) runtime.export.itemTasks.delete(sourceItem);
        setMenuItemBusy(sourceItem, false, action.label);
      }
    }
  }

  function deliverMarkdown(thread, markdown, task) {
    return downloadText(
      buildMarkdownFileName(thread),
      markdown,
      MIME.markdown,
      task
    );
  }

  function buildMarkdownFileName(thread) {
    return `${safeFileName(thread.source.title || "bilibili")}-rpid-${thread.source.rootRpid}.md`;
  }

  function beginExportTask() {
    cancelActiveTask();

    const task = {
      id: ++runtime.export.nextTaskId,
      cancelled: false,
      abortCurrentRequest: null,
    };

    runtime.export.activeTask = task;
    return task;
  }

  function finishExportTask(task) {
    clearTaskAbort(task);
    if (runtime.export.activeTask === task) {
      runtime.export.activeTask = null;
    }
  }

  function cancelActiveTask() {
    const task = runtime.export.activeTask;
    if (!task) return;

    task.cancelled = true;

    try {
      task.abortCurrentRequest?.();
    } catch (_) {
      // Transport abort failures do not change the cancellation state.
    }

    task.abortCurrentRequest = null;
    runtime.export.activeTask = null;
  }

  function bindTaskAbort(task, abort) {
    if (!task) return;

    if (task.cancelled) {
      abort();
      return;
    }

    task.abortCurrentRequest = abort;
  }

  function clearTaskAbort(task, abort) {
    if (!task) return;
    if (!abort || task.abortCurrentRequest === abort) {
      task.abortCurrentRequest = null;
    }
  }

  function throwIfCancelled(task) {
    if (task?.cancelled) throw new BceCancelledError();
  }

  function isCancelledError(error) {
    return error?.name === "BceCancelledError";
  }

  function setMenuItemBusy(item, busy, normalLabel) {
    if (!item) return;

    item.setAttribute?.("aria-busy", busy ? "true" : "false");
    item.style.pointerEvents = busy ? "none" : "";

    if (!busy && item.isConnected) {
      item.textContent = normalLabel;
    }
  }

  // ---------------------------------------------------------------------------
  // Thread retrieval and accumulation
  // ---------------------------------------------------------------------------

  async function fetchThread(context, options = {}) {
    const task = options.task;
    const progress = options.progress;
    const maxReplies = options.maxReplies ?? Infinity;
    const accumulator = createReplyAccumulator();

    let rootReply = null;
    let expectedReplyCount = 0;
    let truncated = false;
    let pagesFetched = 0;
    let paginationStopReason = "";

    for (let pageNumber = 1; pageNumber <= CONFIG.maxReplyPages; pageNumber += 1) {
      throwIfCancelled(task);

      const payload = await fetchReplyPage(context, pageNumber, task);
      throwIfCancelled(task);
      pagesFetched = pageNumber;

      const data = payload?.data || {};
      if (data.root) rootReply = data.root;
      expectedReplyCount = readExpectedReplyCount(data, expectedReplyCount);
      if (expectedReplyCount > maxReplies) {
        throw new BceClipboardLimitError(`接口显示回复超过 ${maxReplies} 条`);
      }

      const pageReplies = Array.isArray(data.replies) ? data.replies : [];
      const countBefore = accumulator.size;

      for (const reply of pageReplies) {
        accumulator.addTree(reply);
        if (accumulator.size > maxReplies) {
          throw new BceClipboardLimitError(`回复超过 ${maxReplies} 条`);
        }
      }

      progress?.(accumulator.size, expectedReplyCount);

      const stopReason = getPaginationStopReason({
        pageReplies,
        countBefore,
        currentCount: accumulator.size,
        expectedReplyCount,
        pageNumber,
      });

      if (stopReason) {
        paginationStopReason = stopReason;
        truncated = isIncompleteStop(stopReason, accumulator.size, expectedReplyCount);
        break;
      }

      await dependencies.waitBetweenPages(CONFIG.pageDelayMs, task);
    }

    throwIfCancelled(task);

    rootReply = resolveRootReply(rootReply, context);

    const root = normalizeReply(rootReply);
    const replies = accumulator.values().map(normalizeReply);
    const selected = resolveSelectedReply(context, root, replies);

    const actualReplyCount = replies.length;
    const complete = !truncated &&
      (expectedReplyCount === 0 || actualReplyCount >= expectedReplyCount);

    return buildThreadResult({
      context,
      root,
      replies,
      selected,
      complete,
      stopReason: paginationStopReason,
      truncated,
      pagesFetched,
      expectedReplyCount,
      actualReplyCount,
      duplicateReplyCount: accumulator.duplicateCount,
    });
  }

  function fetchReplyPage(context, pageNumber, task) {
    return dependencies.requestJson(
      buildApiUrl(API.replyThread, {
        type: context.type || CONFIG.commentType,
        oid: context.oid,
        root: context.rootId,
        pn: pageNumber,
        ps: CONFIG.replyPageSize,
        jsonp: "jsonp",
      }),
      task
    );
  }

  function createReplyAccumulator() {
    const repliesById = new Map();
    const order = [];
    let duplicateCount = 0;

    return {
      get size() {
        return repliesById.size;
      },

      get duplicateCount() {
        return duplicateCount;
      },

      addTree(reply) {
        duplicateCount += collectReplyTree(reply, repliesById, order);
      },

      values() {
        return order.map((id) => repliesById.get(id));
      },
    };
  }

  function collectReplyTree(reply, repliesById, order) {
    if (!reply || typeof reply !== "object") return 0;

    let duplicateCount = 0;
    const stack = [reply];

    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || typeof current !== "object") continue;

      const id = getReplyId(current);
      if (id) {
        if (!repliesById.has(id)) {
          repliesById.set(id, current);
          order.push(id);
        } else {
          duplicateCount += 1;
          repliesById.set(id, mergeReply(repliesById.get(id), current));
        }
      }

      if (Array.isArray(current.replies)) {
        for (let index = current.replies.length - 1; index >= 0; index -= 1) {
          stack.push(current.replies[index]);
        }
      }
    }

    return duplicateCount;
  }

  function mergeReply(existing, incoming) {
    if (!existing) return incoming;
    if (!incoming) return existing;

    return {
      ...existing,
      ...incoming,
      member: {
        ...(existing.member || {}),
        ...(incoming.member || {}),
      },
      content: {
        ...(existing.content || {}),
        ...(incoming.content || {}),
      },
      reply_control: {
        ...(existing.reply_control || {}),
        ...(incoming.reply_control || {}),
      },
    };
  }

  function readExpectedReplyCount(data, fallback) {
    const count = Number(data?.page?.count);
    return Number.isFinite(count) && count >= 0 ? count : fallback;
  }

  function getPaginationStopReason({
    pageReplies,
    countBefore,
    currentCount,
    expectedReplyCount,
    pageNumber,
  }) {
    if (pageReplies.length === 0) return "empty-page";
    if (expectedReplyCount > 0 && currentCount >= expectedReplyCount) return "complete";
    if (currentCount === countBefore) return "duplicate-page";
    if (pageNumber === CONFIG.maxReplyPages) return "page-limit";
    return "";
  }

  function isIncompleteStop(reason, actualCount, expectedCount) {
    if (reason === "complete") return false;
    if (reason === "empty-page") return false;
    if (reason === "duplicate-page") return true;
    if (reason === "page-limit") return expectedCount === 0 || actualCount < expectedCount;
    return false;
  }

  function resolveRootReply(rootReply, context) {
    if (rootReply) return rootReply;

    const seedRoot = String(
      context.seedReply?.root_str ??
      context.seedReply?.root ??
      "0"
    );

    if (seedRoot === "0") return context.seedReply;

    return {
      rpid_str: String(context.rootId),
      rpid: Number(context.rootId),
      root: 0,
      parent: 0,
      member: {},
      content: { message: "" },
    };
  }

  function resolveSelectedReply(context, root, replies) {
    const selectedReplyId = String(context.selectedReplyId || "");

    if (selectedReplyId === root.rpid) return root;

    return replies.find((reply) => reply.rpid === selectedReplyId) ||
      normalizeReply(context.seedReply);
  }

  function buildThreadResult({
    context,
    root,
    replies,
    selected,
    complete,
    stopReason,
    truncated,
    pagesFetched,
    expectedReplyCount,
    actualReplyCount,
    duplicateReplyCount,
  }) {
    return {
      exporter: {
        name: "Bilibili Comment Thread Exporter",
        version: META.version,
        exportedAt: new Date().toISOString(),
        complete,
        truncated,
        paginationComplete: !truncated,
        stopReason,
        countMismatch: expectedReplyCount > actualReplyCount,
        countGap: Math.max(0, expectedReplyCount - actualReplyCount),
        pageSize: CONFIG.replyPageSize,
        maxPages: CONFIG.maxReplyPages,
        pagesFetched,
        expectedReplyCount,
        actualReplyCount,
        duplicateReplyCount: toNonNegativeInt(duplicateReplyCount),
      },
      source: {
        ...(context.source || captureVideoSource(context)),
        oid: String(context.oid),
        aid: String(context.oid),
        type: Number(context.type || CONFIG.commentType),
        rootRpid: String(context.rootId),
        selectedRpid: String(context.selectedReplyId || context.rootId),
      },
      selected: selected?.rpid ? selected : null,
      root,
      replies,
    };
  }

  // ---------------------------------------------------------------------------
  // Video subtitles (independent of vCaptions or other extensions)
  // ---------------------------------------------------------------------------

  function captureVideoSource(context) {
    const url = new URL(location.href);
    const page = Number(url.searchParams.get("p") || 1);
    return {
      title: getVideoTitle(),
      url: cleanVideoUrl(url.href),
      bvid: getBvidFromLocation(),
      aid: String(context.oid),
      type: normalizeCommentType(context.type),
      page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    };
  }

  async function fetchVideoSubtitles(source, task, requireTiming = false) {
    try {
      throwIfCancelled(task);
      if (source.type !== CONFIG.commentType) {
        return { status: "unavailable", reason: "此评论区不属于普通视频，未附字幕。" };
      }

      const view = await requestSubtitleJson(
        buildApiUrl(API.videoView, source.aid ? { aid: source.aid } : { bvid: source.bvid }), task, false, "获取视频信息"
      );
      const video = view?.data;
      if (!video?.aid || (source.aid && String(video.aid) !== String(source.aid))) {
        throw new Error("视频信息与评论所属视频不一致");
      }
      if (source.bvid && video.bvid && source.bvid !== video.bvid) {
        throw new Error("页面已切换，无法确认评论对应的视频字幕");
      }
      source.aid = String(video.aid);
      if (!source.bvid && video.bvid) source.bvid = String(video.bvid);
      if (video.title) source.title = String(video.title);

      const pages = Array.isArray(video.pages) ? video.pages : [];
      const page = source.page || 1;
      const part = pages.find((item) => Number(item.page) === page) ||
        (page === 1 && pages.length === 0 && video.cid ? { cid: video.cid, page: 1 } : null);
      if (!part?.cid) throw new Error(`无法确定 P${page} 的视频 CID`);

      source.cid = String(part.cid);
      source.part = String(part.part || "");
      const params = { aid: source.aid, cid: source.cid };
      let lastError = null;
      let gotSubtitleList = false;
      let sawTracksWithoutUrls = false;
      const tracks = [];
      const seenUrls = new Set();

      for (const endpoint of API.players) {
        throwIfCancelled(task);
        try {
          const player = await requestSubtitleJson(
            buildApiUrl(endpoint, params), task, false, "获取字幕列表"
          );
          const subtitles = player?.data?.subtitle?.subtitles;
          if (!Array.isArray(subtitles)) throw new Error("播放器未返回字幕列表");
          gotSubtitleList = true;
          if (subtitles.length === 0) break;
          sawTracksWithoutUrls = true;
          for (const track of subtitles) {
            const url = normalizeSubtitleUrl(track?.subtitle_url);
            if (!url || seenUrls.has(url)) continue;
            seenUrls.add(url);
            tracks.push({ ...track, url });
          }
          if (tracks.length > 0) break;
        } catch (error) {
          if (isCancelledError(error)) throw error;
          lastError = error;
        }
      }

      if (tracks.length === 0) {
        if (!gotSubtitleList) throw lastError || new Error("无法获取字幕列表");
        return {
          status: "unavailable",
          reason: sawTracksWithoutUrls
            ? "检测到字幕轨道，但未返回可下载链接；请确认登录状态或视频访问权限。"
            : "当前分 P 未提供平台字幕轨道。",
        };
      }

      tracks.sort((left, right) => subtitleTrackPriority(left) - subtitleTrackPriority(right));
      for (const track of tracks.slice(0, CONFIG.subtitleTrackLimit)) {
        throwIfCancelled(task);
        try {
          const payload = await requestSubtitleJson(track.url, task, true, "下载字幕正文");
          if (!Array.isArray(payload?.body)) throw new Error("字幕正文格式异常");
          const cues = normalizeSubtitleCues(payload.body);
          if (cues.length === 0) throw new Error("字幕正文为空");
          if (requireTiming && !cues.some(validTime)) throw new Error("字幕没有有效的起止时间");
          return {
            status: "ok",
            language: String(track.lan || ""),
            label: String(track.lan_doc || track.lan || "未知语言"),
            autoGenerated: isAutomaticSubtitle(track),
            cues,
          };
        } catch (error) {
          if (isCancelledError(error)) throw error;
          lastError = error;
        }
      }
      throw lastError || new Error("无法下载字幕正文");
    } catch (error) {
      if (isCancelledError(error)) throw error;
      return { status: "failed", reason: `字幕获取失败：${error?.message || String(error)}。` };
    }
  }

  async function requestSubtitleJson(url, task, anonymous = false, stage = "字幕请求") {
    throwIfCancelled(task);
    try {
      const payload = await dependencies.requestJson(url, task, {
        timeoutMs: CONFIG.subtitleRequestTimeoutMs,
        maxAttempts: 2,
        expectBiliEnvelope: !anonymous,
        anonymous,
      });
      throwIfCancelled(task);
      return payload;
    } catch (error) {
      throwIfCancelled(task);
      if (isCancelledError(error)) throw error;
      // Include the stage and host, keeping signed subtitle URLs out of exports.
      throw new BceTransportError(
        `${stage}失败（${new URL(url).hostname}）：${error?.message || String(error)}`,
        error?.retryable
      );
    }
  }

  function normalizeSubtitleUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      const url = new URL(value, "https://www.bilibili.com");
      if (url.protocol === "http:") url.protocol = "https:";
      if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
      if (!/\.(?:hdslb|bilibili)\.com$/i.test(url.hostname)) return "";
      return url.href;
    } catch (_) {
      return "";
    }
  }

  function isAutomaticSubtitle(track) {
    return /^ai[-_]/i.test(String(track.lan || "")) ||
      Number(track.ai_type) > 0 || /自动|智能|AI/i.test(String(track.lan_doc || ""));
  }

  function subtitleTrackPriority(track) {
    const chinese = /^(?:ai[-_])?(?:zh|cmn)(?:[-_]|$)/i.test(String(track.lan || "")) ||
      /中文|汉语|普通话/.test(String(track.lan_doc || ""));
    return (chinese ? 0 : 10) + (isAutomaticSubtitle(track) ? 1 : 0);
  }

  function normalizeSubtitleCues(body) {
    return body.flatMap((cue, index) => {
      if (typeof cue?.content !== "string" || !cue.content.trim()) return [];
      const from = cue.from == null ? NaN : Number(cue.from);
      return [{
        from: Number.isFinite(from) && from >= 0 ? from : null,
        to: cue.to != null && Number.isFinite(Number(cue.to)) && Number(cue.to) >= from ? Number(cue.to) : null,
        index,
        text: cue.content.replace(/\r\n?/g, "\n").trim(),
      }];
    }).sort((left, right) =>
      (left.from ?? Infinity) - (right.from ?? Infinity) || left.index - right.index
    );
  }

  function appendVideoSubtitles(lines, thread) {
    const subtitles = thread.subtitles;
    if (!subtitles) return;
    lines.push("", "## 视频字幕正文", "");
    const source = thread.source;
    lines.push(`> 当前分 P：P${source.page || 1}` +
      (source.part ? ` · ${escapeSubtitleText(source.part)}` : "") +
      (source.cid ? ` · CID ${source.cid}` : ""), "");
    if (subtitles.status !== "ok") {
      lines.push(escapeSubtitleText(subtitles.reason || "未获取到字幕。"));
      return;
    }
    lines.push(`> 字幕：${escapeSubtitleText(subtitles.label)}` +
      (subtitles.autoGenerated ? "（自动生成，可能存在识别误差）" : ""), "");
    for (const paragraph of groupSubtitleCues(subtitles.cues)) {
      appendPlainText(lines, paragraph);
      lines.push("");
    }
  }

  function escapeSubtitleText(text) {
    return escapeMarkdownBodyLine(text);
  }

  // ---------------------------------------------------------------------------
  // Data normalization and Markdown rendering
  // ---------------------------------------------------------------------------

  function normalizeReply(reply) {
    if (!reply || typeof reply !== "object") return emptyNormalizedReply();

    const content = reply.content || {};
    const member = reply.member || {};
    const ctime = Number(reply.ctime) || 0;

    return {
      rpid: getReplyId(reply),
      root: String(reply.root_str ?? reply.root ?? "0"),
      parent: String(reply.parent_str ?? reply.parent ?? "0"),
      user: {
        mid: member.mid == null ? "" : String(member.mid),
        name: member.uname || "",
        avatar: member.avatar || "",
      },
      time: {
        ctime,
        local: ctime ? formatTime(ctime) : "",
      },
      like: getReplyLike(reply),
      location: String(reply.reply_control?.location || ""),
      replyCount: toNonNegativeInt(reply.rcount ?? reply.count),
      message: content.message || "",
      pictures: normalizePictures(content.pictures),
      emotes: content.emote ? Object.keys(content.emote) : [],
      jumpUrls: content.jump_url ? Object.keys(content.jump_url) : [],
    };
  }

  function emptyNormalizedReply() {
    return {
      rpid: "",
      root: "0",
      parent: "0",
      user: { mid: "", name: "", avatar: "" },
      time: { ctime: 0, local: "" },
      like: 0,
      location: "",
      replyCount: 0,
      message: "",
      pictures: [],
      emotes: [],
      jumpUrls: [],
    };
  }

  function normalizePictures(pictures) {
    if (!Array.isArray(pictures)) return [];

    return pictures.map((picture) => safePictureUrl(picture?.img_src || picture?.src || "")).filter(Boolean);
  }

  function formatThreadMarkdown(thread) {
    const output = [];
    const graph = buildThreadGraph(thread);
    appendThreadMetadata(output, thread, graph);
    appendVideoSubtitles(output, thread);
    output.push("", '<a id="comment-thread"></a>', "", "## 评论楼层", "");
    output.push("> 按时间平铺；编号链接定位具体评论；“推断回复”依据 root 补全；L 为距根层级，“断链”只表示分支内层级。", "");
    appendReplyMarkdown(output, graph.rootNode, graph);
    for (const node of graph.replyNodes) appendReplyMarkdown(output, node, graph);
    if (graph.replyNodes.length === 0) output.push("_没有获取到二级回复。_", "");
    appendExportDiagnostics(output, thread, graph);
    appendMissingParentIndex(output, graph);
    appendRelationIssueIndex(output, graph);
    appendLargeChildrenIndexes(output, graph);
    output.push("", `_Exported by Bilibili Comment Thread Exporter ${META.version}_`);
    return output.join("\n");
  }

  function appendThreadMetadata(lines, thread, graph) {
    const source = thread.source;
    const stats = thread.exporter;
    lines.push(`# ${escapeMarkdown(String(source.title || "Bilibili 评论楼层").replace(/\s+/g, " "))}`, "");
    lines.push(`- 视频：[${escapeMarkdown(source.bvid || `av${source.oid || source.aid || ""}`)}](${cleanVideoUrl(source.url)}) · P${source.page || 1}` +
      (source.part ? ` · ${escapeMarkdown(source.part)}` : "") + (source.cid ? ` · CID ${source.cid}` : ""));
    const directCount = (graph.childrenById.get(graph.rootId) || []).length;
    lines.push(`- 楼层：根评论 rpid ${source.rootRpid || ""} · 回复数：${stats.actualReplyCount}` +
      ` · 直接回复 ${directCount} 条 · 其他回复 ${graph.replyNodes.length - directCount} 条`);
    lines.push(`- 导出时间：${stats.exportedAt ? formatTime(Date.parse(stats.exportedAt) / 1000) : formatTime(Date.now() / 1000)}`);
    const selectedNode = graph.nodeById.get(String(source.selectedRpid || ""));
    if (selectedNode && !selectedNode.isRoot) {
      lines.push(`- 导出入口：[${selectedNode.label}](#${selectedNode.anchor}) · rpid ${source.selectedRpid}`);
    }
    if (!stats.complete || graph.integrity.missing || graph.integrity.abnormal) {
      lines.push("- 完整性提示：存在计数差额、分页停止或回复关系缺口，详见[导出诊断](#export-diagnostics)。");
    }
    lines.push("", "[跳至评论楼层](#comment-thread) · [导出诊断](#export-diagnostics)");
  }

  function appendExportDiagnostics(lines, thread, graph) {
    const stats = thread.exporter;
    lines.push("", '<a id="export-diagnostics"></a>', "", "## 导出诊断与关系索引", "");
    const summary = [`实际回复 ${stats.actualReplyCount} / 接口计数 ${stats.expectedReplyCount || 0}`];
    if (stats.pagesFetched != null) summary.push(`请求 ${stats.pagesFetched} 页`);
    const stopLabels = { complete: "达到接口计数", "empty-page": "遇到空页", "duplicate-page": "重复页且无新增回复", "page-limit": "达到分页上限" };
    if (stats.stopReason) summary.push(`结束原因：${stopLabels[stats.stopReason] || stats.stopReason}`);
    lines.push(`- ${summary.join(" · ")}`);
    lines.push(`- 关系完整度：${graph.integrity.explicitResolved} / ${graph.integrity.total}（明确 parent 可解析）` +
      ` · 推断关系：${graph.integrity.inferred} · 缺失父消息：${graph.missingParents.length}（涉及 ${graph.integrity.missing} 条回复）` +
      ` · 异常关系：${graph.integrity.abnormal} · 重复 rpid：${toNonNegativeInt(stats.duplicateReplyCount)}`);
    if (stats.truncated || (!stats.complete && !stats.countMismatch)) {
      lines.push("- 分页提前停止，结果可能不完整；请结合结束原因判断。");
    }
    if (stats.countMismatch) {
      lines.push(`- 接口计数差额：${stats.countGap} 条。接口计数与实际返回不一致，原因无法确定；不等同于脚本分页截断。`);
    }
  }

  function buildThreadGraph(thread) {
    const rootReply = thread.root || emptyNormalizedReply();
    const rootId = String(rootReply.rpid || thread.source?.rootRpid || "");
    const replies = Array.isArray(thread.replies) ? thread.replies.filter(Boolean) : [];

    const orderedReplies = replies
      .map((reply, originalIndex) => ({ reply, originalIndex }))
      .sort((left, right) => {
        const leftTime = Number(left.reply?.time?.ctime) || 0;
        const rightTime = Number(right.reply?.time?.ctime) || 0;
        if (leftTime !== rightTime) return leftTime - rightTime;
        if (left.originalIndex !== right.originalIndex) return left.originalIndex - right.originalIndex;
        return compareReplyIds(left.reply?.rpid, right.reply?.rpid);
      })
      .map((item) => item.reply);

    const width = Math.max(4, String(orderedReplies.length + 1).length);
    const rootNode = createThreadNode(rootReply, 1, width, true);
    const replyNodes = orderedReplies.map((reply, index) => createThreadNode(reply, index + 2, width, false));
    const nodeById = new Map();
    if (rootNode.id) nodeById.set(rootNode.id, rootNode);
    for (const node of replyNodes) if (node.id) nodeById.set(node.id, node);

    const graph = {
      rootId,
      rootNode,
      replyNodes,
      nodeById,
      parentById: new Map(),
      relationById: new Map(),
      childrenById: new Map(),
      missingChildrenByParent: new Map(),
      issuesById: new Map(),
      missingParents: [],
      pathSummaryById: new Map(),
      parentExcerptById: new Map(),
      integrity: null,
    };

    for (const node of replyNodes) {
      const relation = resolveRelationDescriptor(node.reply, rootId);
      graph.relationById.set(node.id, relation);

      if (relation.declaredRoot && rootId && relation.declaredRoot !== rootId) {
        addRelationIssue(graph, node.id, "cross-root");
      }

      if (!relation.parentId) continue;
      graph.parentById.set(node.id, relation.parentId);

      if (relation.parentId === node.id) {
        addRelationIssue(graph, node.id, "self-cycle");
        continue;
      }

      if (nodeById.has(relation.parentId)) {
        if (!graph.childrenById.has(relation.parentId)) graph.childrenById.set(relation.parentId, []);
        graph.childrenById.get(relation.parentId).push(node);
      } else {
        if (!graph.missingChildrenByParent.has(relation.parentId)) graph.missingChildrenByParent.set(relation.parentId, []);
        graph.missingChildrenByParent.get(relation.parentId).push(node);
      }
    }

    for (const children of graph.childrenById.values()) {
      children.sort((left, right) => left.sequence - right.sequence);
    }

    analyzeDepthsAndCycles(graph);
    buildLocalDepths(graph);
    assignAuthorIdentity(graph, thread.source?.selectedRpid);
    detectTemporalAnomalies(graph);
    buildPathSummaries(graph);

    graph.missingParents = Array.from(graph.missingChildrenByParent, ([parentId, children]) => ({
      parentId,
      children: [...children].sort((left, right) => left.sequence - right.sequence),
    })).sort((left, right) => (left.children[0]?.sequence || 0) - (right.children[0]?.sequence || 0));

    graph.integrity = buildRelationIntegrity(graph);
    return graph;
  }

  function compareReplyIds(leftValue, rightValue) {
    const left = String(leftValue || "");
    const right = String(rightValue || "");
    const leftNumber = Number(left);
    const rightNumber = Number(right);

    if (Number.isSafeInteger(leftNumber) && Number.isSafeInteger(rightNumber) && leftNumber !== rightNumber) {
      return leftNumber - rightNumber;
    }
    return left.localeCompare(right);
  }

  function createThreadNode(reply, sequence, width, isRoot) {
    const label = String(sequence).padStart(width, "0");
    return {
      id: String(reply?.rpid || ""),
      reply,
      sequence,
      label,
      anchor: `msg-${label}`,
      isRoot,
      depth: isRoot ? 0 : null,
    };
  }

  function resolveRelationDescriptor(reply, rootId) {
    const selfId = String(reply?.rpid || "");
    const explicitParent = normalizeRelationId(reply?.parent);
    const declaredRoot = normalizeRelationId(reply?.root);

    if (explicitParent) {
      return { parentId: explicitParent, source: "explicit", declaredRoot };
    }
    if (declaredRoot && declaredRoot !== selfId) {
      return { parentId: declaredRoot, source: "root", declaredRoot };
    }
    if (rootId && rootId !== selfId) {
      return { parentId: rootId, source: "thread-root", declaredRoot };
    }
    return { parentId: "", source: "unknown", declaredRoot };
  }

  function normalizeRelationId(value) {
    const id = String(value ?? "").trim();
    return !id || id === "0" ? "" : id;
  }

  function addRelationIssue(graph, nodeId, issue) {
    if (!nodeId || !issue) return;
    if (!graph.issuesById.has(nodeId)) graph.issuesById.set(nodeId, new Set());
    graph.issuesById.get(nodeId).add(issue);
  }

  function analyzeDepthsAndCycles(graph) {
    const depthById = new Map();
    if (graph.rootId) depthById.set(graph.rootId, 0);

    for (const node of graph.replyNodes) {
      if (depthById.has(node.id)) continue;

      const path = [];
      const indexById = new Map();
      let currentId = node.id;
      let baseDepth = null;
      let cycleStart = -1;

      while (currentId) {
        if (depthById.has(currentId)) {
          baseDepth = depthById.get(currentId);
          break;
        }
        if (indexById.has(currentId)) {
          cycleStart = indexById.get(currentId);
          break;
        }

        indexById.set(currentId, path.length);
        path.push(currentId);

        const parentId = graph.parentById.get(currentId);
        if (!parentId || !graph.nodeById.has(parentId)) {
          baseDepth = null;
          break;
        }
        currentId = parentId;
      }

      if (cycleStart >= 0) {
        for (const cycleId of path.slice(cycleStart)) addRelationIssue(graph, cycleId, "cycle");
        for (const pathId of path) depthById.set(pathId, null);
        continue;
      }

      let depth = baseDepth;
      for (let index = path.length - 1; index >= 0; index -= 1) {
        if (depth == null) {
          depthById.set(path[index], null);
        } else {
          depth += 1;
          depthById.set(path[index], depth);
        }
      }
    }

    graph.rootNode.depth = 0;
    for (const node of graph.replyNodes) {
      node.depth = depthById.get(node.id) ?? null;
    }
  }

  function buildLocalDepths(graph) {
    const queue = [];
    for (const node of [graph.rootNode, ...graph.replyNodes]) {
      node.chainDepth = node.depth;
      node.missingAncestor = "";
      const parentId = graph.parentById.get(node.id);
      if (!node.isRoot && node.depth == null && (!parentId || !graph.nodeById.has(parentId))) {
        node.chainDepth = 1;
        node.missingAncestor = parentId || "";
        queue.push(node);
      }
    }
    for (let index = 0; index < queue.length; index += 1) {
      const node = queue[index];
      for (const child of graph.childrenById.get(node.id) || []) {
        if (child.chainDepth != null) continue;
        child.chainDepth = node.chainDepth + 1;
        child.missingAncestor = node.missingAncestor;
        queue.push(child);
      }
    }
  }

  function assignAuthorIdentity(graph, selectedId) {
    const counts = new Map();
    const nodes = [graph.rootNode, ...graph.replyNodes];
    for (const node of nodes) {
      const mid = String(node.reply?.user?.mid || "");
      node.authorKey = mid ? `mid:${mid}` : `message:${node.id}`;
      counts.set(node.authorKey, (counts.get(node.authorKey) || 0) + 1);
    }
    const seen = new Map();
    const rootMid = String(graph.rootNode.reply?.user?.mid || "");
    for (const node of nodes) {
      node.authorTotal = counts.get(node.authorKey);
      node.authorOrdinal = (seen.get(node.authorKey) || 0) + 1;
      seen.set(node.authorKey, node.authorOrdinal);
      node.isLayerAuthor = Boolean(rootMid && String(node.reply?.user?.mid || "") === rootMid);
      node.isSelected = !node.isRoot && node.id === String(selectedId || "");
    }
  }

  function detectTemporalAnomalies(graph) {
    for (const node of graph.replyNodes) {
      const parentId = graph.parentById.get(node.id);
      const parentNode = parentId ? graph.nodeById.get(parentId) : null;
      if (!parentNode) continue;

      const childTime = Number(node.reply?.time?.ctime) || 0;
      const parentTime = Number(parentNode.reply?.time?.ctime) || 0;
      if (childTime > 0 && parentTime > 0 && childTime < parentTime) {
        addRelationIssue(graph, node.id, "time-reversal");
      }
    }
  }

  function buildPathSummaries(graph) {
    const queue = [];
    for (const node of [graph.rootNode, ...graph.replyNodes]) {
      const parentId = graph.parentById.get(node.id);
      if (node.chainDepth == null || (parentId && graph.nodeById.has(parentId))) continue;
      graph.pathSummaryById.set(node.id, { length: 1, head: [node.id], tail: [node.id], full: [node.id], missingAncestor: node.missingAncestor });
      queue.push(node);
    }
    for (let index = 0; index < queue.length; index += 1) {
      const node = queue[index];
      const parentSummary = graph.pathSummaryById.get(node.id);
      for (const child of graph.childrenById.get(node.id) || []) {
        if (child.chainDepth == null || graph.pathSummaryById.has(child.id)) continue;
        const length = parentSummary.length + 1;
        graph.pathSummaryById.set(child.id, {
          length,
          head: parentSummary.head.length < 2 ? [...parentSummary.head, child.id] : parentSummary.head,
          tail: [...parentSummary.tail, child.id].slice(-3),
          full: length <= CONFIG.breadcrumbMaxSegments && parentSummary.full ? [...parentSummary.full, child.id] : null,
          missingAncestor: parentSummary.missingAncestor,
        });
        queue.push(child);
      }
    }
  }

  function buildRelationIntegrity(graph) {
    const summary = {
      total: graph.replyNodes.length,
      explicitResolved: 0,
      inferred: 0,
      missing: 0,
      unknown: 0,
      abnormal: 0,
    };

    for (const node of graph.replyNodes) {
      const relation = graph.relationById.get(node.id);
      const parentResolved = Boolean(relation?.parentId && graph.nodeById.has(relation.parentId));

      const issues = graph.issuesById.get(node.id) || new Set();
      const relationBroken = issues.has("self-cycle") || issues.has("cycle");

      if (!relation?.parentId) summary.unknown += 1;
      if (relation?.parentId && !parentResolved) summary.missing += 1;
      if (relation?.source === "explicit" && parentResolved && !relationBroken) summary.explicitResolved += 1;
      if ((relation?.source === "root" || relation?.source === "thread-root") && parentResolved && !relationBroken) summary.inferred += 1;
      if (issues.size > 0) summary.abnormal += 1;
    }

    return summary;
  }

  function appendReplyMarkdown(lines, node, graph) {
    if (!node?.reply) return;
    const reply = node.reply;
    const name = reply.user?.name || `mid:${reply.user?.mid || "unknown"}`;
    const metadata = [];
    if (node.isLayerAuthor) metadata.push("层主");
    if (node.authorTotal > 1) metadata.push(`第 ${node.authorOrdinal} 次发言`);
    if (node.isSelected) metadata.push("导出入口");
    if (reply.user?.mid) metadata.push(`UID ${escapeMarkdown(reply.user.mid)}`);
    if (reply.time?.local) metadata.push(escapeMarkdown(reply.time.local));
    metadata.push(`点赞 ${toNonNegativeInt(reply.like)}`);
    if (reply.location) metadata.push(escapeMarkdown(reply.location));
    if (node.depth != null) metadata.push(`L${node.depth}`);
    else if (node.chainDepth != null) metadata.push(`断链 L${node.chainDepth}（分支内）`);
    lines.push(`<a id="${node.anchor}"></a> **[${node.label}] ${escapeMarkdown(name)}**` + (metadata.length ? ` · ${metadata.join(" · ")}` : ""), "");
    const relations = [];
    appendParentRelation(relations, node, graph);
    appendChildrenRelation(relations, node, graph);
    const breadcrumb = buildBreadcrumb(node, graph);
    if (breadcrumb) relations.push(`> 路径：${breadcrumb}`);
    relations.forEach((line, index) => lines.push(line + (index < relations.length - 1 ? "  " : "")));
    if (relations.length) lines.push("");
    appendPlainText(lines, reply.message || "(无正文)");
    const pictures = (reply.pictures || []).map(safePictureUrl).filter(Boolean);
    if (pictures.length) lines.push("", `配图：${pictures.map((url, index) => `[图 ${index + 1}](${url})`).join(" · ")}`);
    lines.push("");
  }

  function appendParentRelation(lines, node, graph) {
    if (node.isRoot) {
      lines.push("> 根评论");
      return;
    }

    const relation = graph.relationById.get(node.id);
    const issues = graph.issuesById.get(node.id) || new Set();

    if (issues.has("self-cycle") || issues.has("cycle")) {
      lines.push(`> 回复关系异常：检测到循环引用，原 parent 为 \`${escapeMarkdown(relation?.parentId || "")}\``);
      appendRelationWarnings(lines, node, graph);
      return;
    }

    if (!relation?.parentId) {
      lines.push("> 回复对象：未知");
      appendRelationWarnings(lines, node, graph);
      return;
    }

    const parentNode = graph.nodeById.get(relation.parentId);
    if (!parentNode) {
      const prefix = relation.source === "explicit" ? "回复父消息" : "推断父消息";
      lines.push(`> ${prefix}：\`rpid ${escapeMarkdown(relation.parentId)}\`（未获取到、已删除或未包含在本次导出中）`);
      appendRelationWarnings(lines, node, graph);
      return;
    }

    const parentName = parentNode.reply.user?.name || `mid:${parentNode.reply.user?.mid || "unknown"}`;
    const excerpt = shouldShowParentExcerpt(node)
      ? getParentExcerpt(parentNode, graph)
      : "";
    const prefix = relation.source === "explicit" ? "回复" : "推断回复";
    const suffix = relation.source === "explicit" ? "" : "（parent 缺失，依据 root）";
    lines.push(`> ${prefix} [${parentNode.label}](#${parentNode.anchor}) ${escapeMarkdown(parentName)}` + (excerpt ? `：「${excerpt}」` : "") + suffix);
    appendRelationWarnings(lines, node, graph);
  }

  function appendRelationWarnings(lines, node, graph) {
    const issues = graph.issuesById.get(node.id);
    if (!issues || issues.size === 0) return;

    const warnings = [];
    if (issues.has("cross-root")) warnings.push("声明 root 与当前楼层根评论不一致");
    if (issues.has("time-reversal")) warnings.push("子评论时间早于父评论");
    if (warnings.length > 0) lines.push(`> 关系警告：${warnings.join("；")}`);
  }

  function appendChildrenRelation(lines, node, graph) {
    const children = graph.childrenById.get(node.id) || [];
    if (node.isRoot || children.length === 0) return;

    const preview = children.slice(0, CONFIG.childPreviewLimit).map((child) => {
      const childName = child.reply.user?.name || `mid:${child.reply.user?.mid || "unknown"}`;
      return `[${child.label}](#${child.anchor}) ${escapeMarkdown(childName)}`;
    });

    if (children.length <= CONFIG.childPreviewLimit) {
      lines.push(`> 直接回复（${children.length}）：${preview.join("；")}`);
      return;
    }

    lines.push(`> 直接回复（${children.length}）：${preview.join("；")}；另有 ${children.length - CONFIG.childPreviewLimit} 条，见 [完整索引](#children-${node.label})`);
  }

  function shouldShowParentExcerpt(node) {
    return node.depth == null || node.depth >= CONFIG.parentExcerptMinDepth;
  }

  function getParentExcerpt(parentNode, graph) {
    if (graph.parentExcerptById.has(parentNode.id)) return graph.parentExcerptById.get(parentNode.id);

    const compact = String(parentNode.reply?.message || "").replace(/\s+/g, " ").trim();
    if (!compact) {
      graph.parentExcerptById.set(parentNode.id, "");
      return "";
    }

    const chars = Array.from(compact);
    const excerpt = escapeMarkdown(
      chars.length > CONFIG.parentExcerptLength
        ? chars.slice(0, CONFIG.parentExcerptLength).join("") + "…"
        : compact
    );
    graph.parentExcerptById.set(parentNode.id, excerpt);
    return excerpt;
  }

  function buildBreadcrumb(node, graph) {
    if (node.isRoot || node.chainDepth == null) return "";
    if (node.depth != null ? node.depth < CONFIG.breadcrumbMinDepth : node.chainDepth < 2) return "";
    const summary = graph.pathSummaryById.get(node.id);
    if (!summary || summary.length < 2) return "";
    const linkById = (id) => {
      const target = graph.nodeById.get(id);
      return target ? `[${target.label}](#${target.anchor})` : "";
    };
    const parts = summary.full ? summary.full.map(linkById) : [...summary.head.map(linkById), "…", ...summary.tail.map(linkById)];
    if (summary.missingAncestor) parts.unshift(`缺失父消息 rpid ${escapeMarkdown(summary.missingAncestor)}`);
    return parts.filter(Boolean).join(" → ");
  }

  function appendMissingParentIndex(lines, graph) {
    if (graph.missingParents.length === 0) return;

    lines.push("", "### 缺失父消息索引", "");
    lines.push("以下父消息没有出现在本次导出数据中，子评论仍被保留：", "");

    for (const group of graph.missingParents) {
      const children = group.children.map((child) => {
        const name = child.reply.user?.name || `mid:${child.reply.user?.mid || "unknown"}`;
        return `[${child.label}](#${child.anchor}) ${escapeMarkdown(name)}`;
      });
      lines.push(`- 父 rpid \`${escapeMarkdown(group.parentId)}\` → ${children.join("；")}`);
    }
  }

  function appendRelationIssueIndex(lines, graph) {
    const abnormalNodes = graph.replyNodes.filter((node) => (graph.issuesById.get(node.id)?.size || 0) > 0);
    if (abnormalNodes.length === 0) return;

    lines.push("", "### 关系异常索引", "");
    for (const node of abnormalNodes) {
      const issues = graph.issuesById.get(node.id) || new Set();
      const labels = [];
      if (issues.has("self-cycle")) labels.push("自引用");
      if (issues.has("cycle") && !issues.has("self-cycle")) labels.push("循环引用");
      if (issues.has("cross-root")) labels.push("跨楼层 root");
      if (issues.has("time-reversal")) labels.push("时间倒挂");
      lines.push(`- [${node.label}](#${node.anchor}) ${escapeMarkdown(node.reply.user?.name || "未知用户")}：${labels.join("；")}`);
    }
  }

  function appendLargeChildrenIndexes(lines, graph) {
    const largeNodes = graph.replyNodes.filter((node) => {
      const children = graph.childrenById.get(node.id) || [];
      return children.length > CONFIG.childPreviewLimit;
    });
    if (largeNodes.length === 0) return;

    lines.push("", "### 大分叉完整索引", "");
    for (const node of largeNodes) {
      const children = graph.childrenById.get(node.id) || [];
      lines.push(`<a id="children-${node.label}"></a>`);
      lines.push(`#### [${node.label}] 的直接回复（${children.length}）`, "");
      for (const child of children) {
        const name = child.reply.user?.name || `mid:${child.reply.user?.mid || "unknown"}`;
        lines.push(`- [${child.label}](#${child.anchor}) ${escapeMarkdown(name)}`);
      }
      lines.push("");
    }
  }

  function escapeMarkdownBodyLine(line) {
    return escapeMarkdown(String(line ?? ""))
      .replace(/^( {0,3})([>#])/g, "$1\\$2")
      .replace(/^( {0,3})([-+])(?=\s|$)/g, "$1\\$2")
      .replace(/^( {0,3})(\d+)([.)])(?=\s)/g, "$1$2\\$3")
      .replace(/^( {0,3})([=-]+)(\s*)$/g, "$1\\$2$3")
      .replace(/^(?: {4,}|\t)[ \t]*/g, (space) => space.replace(/ /g, "&#32;").replace(/\t/g, "&#9;"));
  }

  function appendPlainText(lines, text) {
    const parts = String(text).replace(/\r\n?/g, "\n").split("\n");
    parts.forEach((line, index) => {
      lines.push(line ? escapeMarkdownBodyLine(line) + (index < parts.length - 1 && parts[index + 1] ? "  " : "") : "");
    });
  }

  function safePictureUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    const url = normalizeSubtitleUrl(value);
    return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
  }

  function cleanVideoUrl(value) {
    try {
      const url = new URL(value);
      if (url.hostname !== "www.bilibili.com" || !/^\/video\/(?:BV[\da-z]+|av\d+)\/?$/i.test(url.pathname)) return "";
      const page = Number(url.searchParams.get("p"));
      const clean = new URL(url.pathname, "https://www.bilibili.com");
      if (Number.isSafeInteger(page) && page > 1) clean.searchParams.set("p", String(page));
      return clean.href;
    } catch (_) {
      return "";
    }
  }

  function groupSubtitleCues(cues) {
    const paragraphs = [];
    let text = "";
    let start = null;
    let previous = null;
    for (const cue of cues) {
      const gap = previous && cue.from != null && previous.from != null
        ? cue.from - (previous.to ?? previous.from) : 0;
      const duration = start != null && cue.from != null ? cue.from - start : 0;
      const hasBreak = cue.text.includes("\n");
      const gapLimit = previous?.to == null ? 6 : CONFIG.subtitleParagraphGapSeconds;
      if (text && (gap >= gapLimit || duration >= CONFIG.subtitleParagraphSeconds ||
          Array.from(text).length + Array.from(cue.text).length > CONFIG.subtitleParagraphChars ||
          hasBreak || previous?.text.includes("\n"))) {
        paragraphs.push(text);
        text = "";
        start = null;
      }
      if (!text) start = cue.from;
      text += (text ? " " : "") + cue.text;
      previous = cue;
    }
    if (text) paragraphs.push(text);
    return paragraphs;
  }

  async function requestJsonWithRetry(url, task, options = {}) {
    let lastError = null;
    const maxAttempts = options.maxAttempts ?? CONFIG.requestMaxAttempts;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError("maxAttempts 必须为正整数");
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      throwIfCancelled(task);

      try {
        const payload = await requestJsonOnce(url, task, options);
        throwIfCancelled(task);

        validateApiPayload(payload, options.expectBiliEnvelope !== false);
        return payload;
      } catch (error) {
        if (isCancelledError(error)) throw error;

        lastError = error;
        if (!isRetryableError(error) || attempt === maxAttempts) {
          throw error;
        }
      }

      await dependencies.waitBetweenPages(CONFIG.retryBaseDelayMs * attempt, task);
    }

    throw lastError || new Error("接口请求失败");
  }

  function validateApiPayload(payload, expectBiliEnvelope = true) {
    if (!payload || typeof payload !== "object") {
      throw new BceTransportError("接口返回为空", true);
    }

    if (expectBiliEnvelope && Object.prototype.hasOwnProperty.call(payload, "code") && Number(payload.code) !== 0) {
      throw new BceApiError(
        Number(payload.code),
        payload.message || payload.msg || `接口返回异常：${payload.code}`
      );
    }
  }

  function isRetryableError(error) {
    return error?.retryable !== false;
  }

  function requestJsonOnce(url, task, options) {
    throwIfCancelled(task);

    return typeof GM_xmlhttpRequest === "function"
      ? requestJsonByGm(url, task, options)
      : requestJsonByFetch(url, task, options);
  }

  function requestJsonByGm(url, task, options = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let requestHandle = null;

      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTaskAbort(task, abortRequest);
        callback(value);
      };

      const abortRequest = () => {
        try {
          requestHandle?.abort?.();
        } finally {
          finish(reject, new BceCancelledError());
        }
      };

      requestHandle = GM_xmlhttpRequest({
        method: "GET",
        url,
        responseType: "json",
        anonymous: Boolean(options.anonymous),
        withCredentials: !options.anonymous,
        timeout: options.timeoutMs || CONFIG.requestTimeoutMs,
        headers: {
          Accept: "application/json, text/plain, */*",
        },
        onload: (response) => {
          if (response.status < 200 || response.status >= 300) {
            const retryable = response.status === 429 || response.status >= 500;
            finish(
              reject,
              new BceTransportError(
                `网络请求失败：HTTP ${response.status}`,
                retryable
              )
            );
            return;
          }

          if (response.response && typeof response.response === "object") {
            finish(resolve, response.response);
            return;
          }

          try {
            finish(resolve, JSON.parse(response.responseText));
          } catch (error) {
            finish(
              reject,
              new BceTransportError(
                `接口返回不是 JSON：${error.message}`,
                true
              )
            );
          }
        },
        onerror: () => finish(
          reject,
          new BceTransportError("网络请求失败", true)
        ),
        ontimeout: () => finish(
          reject,
          new BceTransportError("网络请求超时", true)
        ),
        onabort: () => finish(reject, new BceCancelledError()),
      });

      if (!settled) bindTaskAbort(task, abortRequest);
    });
  }

  function requestJsonByFetch(url, task, options = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs || CONFIG.requestTimeoutMs);
    const abortRequest = () => controller.abort();
    bindTaskAbort(task, abortRequest);

    return fetch(url, {
      credentials: options.anonymous ? "omit" : "include",
      headers: {
        Accept: "application/json, text/plain, */*",
      },
      signal: controller.signal,
    })
      .then((response) => {
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          throw new BceTransportError(
            `网络请求失败：HTTP ${response.status}`,
            retryable
          );
        }
        return response.json();
      })
      .catch((error) => {
        if (task?.cancelled) throw new BceCancelledError();
        if (timedOut) throw new BceTransportError("网络请求超时", true);
        if (error?.name === "AbortError") throw new BceCancelledError();
        throw error;
      })
      .finally(() => {
        clearTimeout(timer);
        clearTaskAbort(task, abortRequest);
      });
  }

  class BceCancelledError extends Error {
    constructor() {
      super("导出已取消");
      this.name = "BceCancelledError";
      this.retryable = false;
    }
  }

  class BceClipboardLimitError extends Error {
    constructor(reason) {
      super(`未复制：${reason}，请使用“导出为 MD”。`);
      this.name = "BceClipboardLimitError";
    }
  }

  class BceTransportError extends Error {
    constructor(message, retryable) {
      super(message);
      this.name = "BceTransportError";
      this.retryable = Boolean(retryable);
    }
  }

  class BceApiError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "BceApiError";
      this.code = code;
      this.retryable = code === -412 || code === -509;
    }
  }

  // ---------------------------------------------------------------------------
  // Shared utilities and output
  // ---------------------------------------------------------------------------

  function buildApiUrl(base, params) {
    const url = new URL(base);

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    return url.toString();
  }

  function getReplyId(reply) {
    return reply ? String(reply.rpid_str || reply.rpid || "") : "";
  }

  function getReplyLike(reply) {
    return toNonNegativeInt(reply?.like);
  }

  function toNonNegativeInt(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0;
  }

  function isElementNode(node) {
    return Boolean(node && node.nodeType === 1);
  }

  function tagNameOf(node) {
    return String(node?.tagName || "").toLowerCase();
  }

  function getBvidFromLocation() {
    const match = String(location.pathname || "").match(/\/video\/(BV[a-zA-Z0-9]+)/);
    return match ? match[1] : "";
  }

  function getVideoTitle() {
    return (
      document.querySelector?.("h1.video-title, .video-title-href")?.textContent?.trim() ||
      document.querySelector?.("h1")?.textContent?.trim() ||
      String(document.title || "").replace(/_哔哩哔哩_bilibili$/, "").trim()
    );
  }

  function formatTime(seconds) {
    const date = new Date(Number(seconds) * 1000);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("zh-CN", { hour12: false });
  }

  function escapeMarkdown(text) {
    return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/([\\*_\`[\]|~])/g, "\\$1");
  }

  const DOWNLOAD_CONFIRM_TIMEOUT_MS = 60000;
  const BROWSER_DOWNLOAD_URL_TTL_MS = 120000;

  async function downloadText(fileName, text, type, task) {
    const blob = new Blob([text], { type });
    const manager = typeof GM_info === "object" ? GM_info : null;
    const [major, minor] = String(manager?.version || "").split(".").map(Number);
    // Native-mode callbacks do not give this script a browser download record.
    if (
      typeof GM_download === "function" &&
      manager?.scriptHandler === "Tampermonkey" &&
      manager.downloadMode === "browser" &&
      (major > 5 || (major === 5 && minor >= 4))
    ) {
      try {
        await downloadWithManager(fileName, blob, task);
        return {};
      } catch (error) {
        throwIfCancelled(task);
        return { message: error.message, save: { fileName, blob } };
      }
    }
    return { message: "等待手动保存", save: { fileName, blob } };
  }

  function downloadWithManager(fileName, blob, task) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let download;
      const timer = window.setTimeout(timeoutDownload, DOWNLOAD_CONFIRM_TIMEOUT_MS);

      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTaskAbort(task, abortDownload);
        if (error) reject(error);
        else resolve();
      }

      function stopDownload(error) {
        if (settled) return;
        finish(error);
        try {
          download?.abort?.();
        } catch (_) {
          // The save result is already settled.
        }
      }

      function abortDownload() {
        stopDownload(new BceCancelledError());
      }

      function timeoutDownload() {
        stopDownload(new Error("未收到下载完成回执"));
      }

      try {
        download = GM_download({
          url: blob,
          name: fileName,
          conflictAction: "uniquify",
          timeout: DOWNLOAD_CONFIRM_TIMEOUT_MS,
          onload: () => finish(),
          onerror: (error) => finish(new Error(formatDownloadError(error))),
          ontimeout: timeoutDownload,
        });
        if (!settled) bindTaskAbort(task, abortDownload);
      } catch (_) {
        finish(new Error("油猴未能启动下载"));
      }
    });
  }

  function releaseSaveLink() {
    runtime.ui.releaseSaveLink?.();
    runtime.ui.releaseSaveLink = null;
  }

  function appendManualSave(toast, text, { fileName, blob }) {
    // A trusted click on a real download link does not depend on a synthetic click.
    const canPick = typeof window.showSaveFilePicker === "function";
    let link = null;
    try {
      const url = URL.createObjectURL(blob);
      runtime.ui.releaseSaveLink = () => {
        // Don't revoke while the browser is still consuming a recently followed link.
        window.setTimeout(() => URL.revokeObjectURL(url), BROWSER_DOWNLOAD_URL_TTL_MS);
      };
      link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.textContent = canPick ? "浏览器下载" : "保存文件";
      link.style.cssText = "pointer-events:auto;display:inline-block;margin-left:10px;padding:4px 8px;background:#fff;color:#222;border-radius:4px;text-decoration:underline;cursor:pointer";
      link.addEventListener("click", (event) => {
        event.stopPropagation(); // Keep the genuine link's native default action.
        text.textContent = "已向浏览器发出保存请求，请查看下载记录；也可右键链接另存为。";
      });
    } catch (_) {
      text.textContent = canPick ? "浏览器下载链接不可用，请点击“保存文件”。" : "无法创建文件链接，请检查浏览器文件保存权限。";
    }
    if (canPick) {
      const saveButton = appendToastButton(toast, "保存文件", async () => {
        if (saveButton.disabled) return;
        saveButton.disabled = true;
        let handle;
        let stream;
        try {
          // Invoke the system picker in the original user gesture, before any await.
          handle = await window.showSaveFilePicker({ suggestedName: fileName });
          stream = await handle.createWritable();
          await stream.write(blob);
          await stream.close();
          text.textContent = fileName.endsWith(".srt") ? "已保存 SRT 文件。" : "已保存 Markdown 文件。";
        } catch (error) {
          if (stream) { try { await stream.abort(); } catch (_) { /* already closed */ } }
          if (!handle && error?.name === "AbortError") {
            text.textContent = "已取消保存，文件仍可重试。";
          } else {
            const reason = String(error?.name || "保存失败");
            text.textContent = link ? `未能保存（${reason}）。可重试或点击“浏览器下载”。` : `未能保存（${reason}），请重试。`;
          }
        } finally {
          saveButton.disabled = false;
        }
      });
    }
    if (link) toast.appendChild(link);
    appendToastButton(toast, "关闭", () => {
      releaseSaveLink();
      toast.remove();
    });
  }

  function formatDownloadError(info) {
    const reason = typeof info === "string" ? info : info?.error;
    const messages = {
      not_enabled: "油猴下载功能未启用",
      not_whitelisted: ".md 扩展名未加入油猴下载白名单",
      not_permitted: "油猴缺少浏览器下载权限",
      not_supported: "当前油猴或浏览器不支持下载",
      not_succeeded: "浏览器未能启动或完成下载",
    };
    return messages[reason] || "自动下载未完成";
  }

  function copyText(text, task, subtitlesOnly = false) {
    const fallback = subtitlesOnly ? "下载 SRT" : "导出为 MD";
    if (new Blob([text]).size > CONFIG.clipboardMaxBytes) {
      if (subtitlesOnly) throw new Error("字幕超过 256 KiB，请使用油猴菜单下载 SRT。");
      throw new BceClipboardLimitError(`Markdown 超过 ${CONFIG.clipboardMaxBytes / 1024} KiB`);
    }
    throwIfCancelled(task);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        finish(new Error(`未收到复制确认，请检查剪贴板或使用“${fallback}”。`));
      }, CONFIG.clipboardConfirmTimeoutMs);

      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTaskAbort(task, cancelCopy);
        if (error) reject(error);
        else resolve();
      }

      function cancelCopy() {
        finish(new BceCancelledError());
      }

      function copyFailed() {
        finish(new Error(`无法写入剪贴板，请使用“${fallback}”。`));
      }

      bindTaskAbort(task, cancelCopy);
      if (settled) return;
      try {
        if (typeof GM_setClipboard === "function") {
          GM_setClipboard(text, "text", () => finish());
        } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(() => finish(), copyFailed);
        } else {
          copyFailed();
        }
      } catch (_) {
        copyFailed();
      }
    });
  }

  function safeFileName(value) {
    return String(value || "bilibili-comment-thread")
      .replace(/[\\/:*?"<>|]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
  }

  function showProgress(message, task) {
    showToast(message, "progress", null, task);
  }

  function showToast(message, kind, save, task) {
    if (!document.body) return;

    if (runtime.ui.toastTimer) clearTimeout(runtime.ui.toastTimer);
    runtime.ui.toastTimer = 0;
    releaseSaveLink();
    const toast = document.getElementById(`${META.id}-toast`) || document.createElement("div");
    toast.id = `${META.id}-toast`;
    toast.textContent = "";
    const text = document.createElement("span");
    text.textContent = String(message || "");
    toast.appendChild(text);
    if (save) appendManualSave(toast, text, save);
    toast.style.cssText = [
      "position:fixed",
      "z-index:2147483647",
      "right:18px",
      "bottom:18px",
      "max-width:min(460px,calc(100vw - 36px))",
      "padding:10px 13px",
      "border-radius:8px",
      "box-shadow:0 8px 28px rgba(0,0,0,.22)",
      "font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif",
      "color:#fff",
      `background:${getToastBackground(kind)}`,
      save ? "pointer-events:auto" : "pointer-events:none",
    ].join(";");

    if (!toast.isConnected) document.body.appendChild(toast);
    if (save) return;
    if (kind === "progress") {
      appendToastButton(toast, "取消", () => {
        if (runtime.export.activeTask !== task) return;
        cancelActiveTask();
        showToast("已取消获取。");
      });
      return;
    }
    runtime.ui.toastTimer = window.setTimeout(() => {
      if (toast.isConnected) toast.remove();
    }, toastDuration(kind));
  }

  function appendToastButton(toast, label, action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.style.cssText = [
      "margin-left:10px",
      "pointer-events:auto",
      "cursor:pointer",
      "border:0",
      "border-radius:4px",
      "padding:4px 8px",
      "background:#fff",
      "color:#222",
      "font:inherit",
    ].join(";");
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      action();
    });
    toast.appendChild(button);
    return button;
  }

  function toastDuration(kind) {
    if (kind === "error") return 8000;
    if (kind === "warning") return 20000;
    return 2600;
  }

  function getToastBackground(kind) {
    if (kind === "error") return "rgba(190,35,35,.94)";
    if (kind === "warning") return "rgba(174,104,0,.94)";
    return "rgba(0,0,0,.84)";
  }

  function delay(ms, task) {
    throwIfCancelled(task);
    return new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        clearTaskAbort(task, abort);
        reject(new BceCancelledError());
      };
      const timer = window.setTimeout(() => {
        clearTaskAbort(task, abort);
        try {
          throwIfCancelled(task);
          resolve();
        } catch (error) {
          reject(error);
        }
      }, ms);
      bindTaskAbort(task, abort);
    });
  }
})();
