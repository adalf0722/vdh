import { downloadName, httpUrl, mediaItem } from "./media.js";
import { removeAbandonedDownloads } from "./download-file.js";
import { executePageTransfer } from "./page-media.js";
import { extensionOwnsNativeDownload, JOBS_KEY, jobIsActive, listNativeDownloads } from "./download-status.js";
import {
  clearDownloadReferrer, documentReferences, downloadRedirect, observeDownloadRedirect,
  observeReferrer, referenceFor, setDownloadReferrer
} from "./download-context.js";
import { isYouTubeMediaRequest, readYouTubePlayer, resolveYouTubeWithBridge, youtubeMedia, youtubePlaybackId } from "./youtube.js";
import { readSocialVideo, socialMedia, socialVideoTarget } from "./social-video.js";

chrome.runtime.onStartup.addListener(() => {
  removeAbandonedDownloads().catch(error => {
    if (error.name !== "NotFoundError") console.warn("暫存影片清理失敗", error);
  });
});

const webUrls = { urls: ["http://*/*", "https://*/*"] };
chrome.webRequest.onSendHeaders.addListener(observeReferrer,
  { ...webUrls, types: ["media", "xmlhttprequest"] }, ["requestHeaders", "extraHeaders"]);
const tabKey = tabId => `media:${tabId}`;
const runnerUrl = chrome.runtime.getURL("runner.html");
let writes = Promise.resolve();
let creatingRunner;
let badgeUpdates = Promise.resolve();

function refreshBadge() {
  badgeUpdates = badgeUpdates.then(async () => {
    const [stored, native] = await Promise.all([chrome.storage.session.get(JOBS_KEY), listNativeDownloads()]);
    const count = (stored[JOBS_KEY] || []).filter(jobIsActive).length + native.length;
    await chrome.action.setBadgeText({ text: count > 999 ? "999+" : count ? String(count) : "" });
  }).catch(error => console.warn("下載圖示更新失敗", error));
  return badgeUpdates;
}

function initializeBadge() {
  void chrome.action.setBadgeBackgroundColor({ color: "#2367dd" }).catch(() => {});
  void refreshBadge();
}

chrome.runtime.onStartup.addListener(initializeBadge);
chrome.runtime.onInstalled.addListener(initializeBadge);
chrome.downloads.onCreated.addListener(file => {
  if (extensionOwnsNativeDownload(file)) void refreshBadge();
});
chrome.downloads.onChanged.addListener(delta => {
  if (delta.state) void refreshBadge();
});
chrome.downloads.onErased.addListener(() => { void refreshBadge(); });

async function ensureRunner() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [runnerUrl] });
  if (contexts.length) return;
  creatingRunner ||= clearDownloadReferrer().then(() => chrome.offscreen.createDocument({
    url: "runner.html",
    reasons: ["BLOBS"],
    justification: "在背景下載影片，並將磁碟暫存檔交給 Chrome 儲存。"
  })).finally(() => { creatingRunner = null; });
  await creatingRunner;
}

async function enqueueJob(job) {
  for (let attempt = 0; ; attempt++) {
    try {
      const accepted = await chrome.runtime.sendMessage({ target: "runner", action: "enqueue", job });
      if (accepted !== true) throw new Error("背景下載尚未就緒，請再試一次。");
      return;
    } catch (error) {
      if (attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

function queueWrite(operation) {
  const pending = writes.then(operation);
  writes = pending.catch(error => console.warn("影片清單更新失敗", error));
  return pending;
}

async function remember(tabId, items) {
  const key = tabKey(tabId);
  const entries = (await chrome.storage.session.get(key))[key] || [];
  const byUrl = new Map(entries.map(item => [item.url, item]));
  for (const item of items) {
    const previous = byUrl.get(item.url);
    const merged = {
      ...previous,
      ...item,
      format: item.format || previous?.format || "",
      kind: previous?.kind === "hls" ? "hls" : item.kind
    };
    if (item.documentId && previous?.documentId !== item.documentId && !item.referrer) delete merged.referrer;
    byUrl.set(item.url, merged);
  }
  const next = Array.from(byUrl.values()).slice(-48);
  if (JSON.stringify(entries) !== JSON.stringify(next)) {
    await chrome.storage.session.set({ [key]: next });
  }
  return next;
}

chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId === 0) queueWrite(() => chrome.storage.session.remove(tabKey(tabId)));
});

chrome.tabs.onRemoved.addListener(tabId => {
  queueWrite(() => chrome.storage.session.remove(tabKey(tabId)));
});

chrome.webRequest.onHeadersReceived.addListener(details => {
  observeDownloadRedirect(details);
  if (details.tabId < 0 || ![200, 206].includes(details.statusCode)) return;
  if (isYouTubeMediaRequest(details.url)) return;
  const source = new URL(details.url);
  if (/\.(?:fbcdn\.net|cdninstagram\.com)$/.test(source.hostname) &&
      (source.searchParams.has("bytestart") || source.searchParams.has("byteend"))) return;
  const header = name => details.responseHeaders?.find(item => item.name.toLowerCase() === name)?.value;
  const mime = header("content-type") || "";
  const item = mediaItem(details.url, mime);
  if (!item) return;
  if (details.documentId) {
    item.documentId = details.documentId;
    const referrer = referenceFor(details.documentId, details.url);
    if (referrer) item.referrer = referrer;
  }
  const range = header("content-range");
  const total = Number(details.statusCode === 206 ? range?.match(/\/(\d+)$/)?.[1] : header("content-length"));
  if (Number.isSafeInteger(total) && total > 0 && item.kind === "file") item.size = total;
  queueWrite(() => remember(details.tabId, [item]));
}, webUrls, ["responseHeaders"]);

function readPlayers() {
  const videos = Array.from(document.querySelectorAll("video")).slice(0, 12);
  const meta = property => document.querySelector(`meta[property="${property}"]`)?.content;
  return videos.map(video => {
    const sources = Array.from(video.querySelectorAll("source[src]")).slice(0, 8)
      .map(source => ({ url: source.src, mime: source.type }));
    if (video.src) sources.push({ url: video.src });
    if (video.currentSrc) sources.push({ url: video.currentSrc });
    let poster = video.poster;
    if (!poster && video.readyState >= 2 && video.videoWidth > 0) {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 240;
        canvas.height = Math.min(180, Math.max(1, Math.round(240 * video.videoHeight / video.videoWidth)));
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        poster = canvas.toDataURL("image/jpeg", .62);
      } catch {
        // Players can display media whose frames are unavailable to canvas.
      }
    }
    if (!poster && videos.length === 1) poster = meta("og:image");
    if (poster) {
      try {
        poster = new URL(poster, document.baseURI).href;
      } catch {
        poster = "";
      }
    }
    return {
      sources,
      poster,
      currentSrc: video.currentSrc,
      title: video.getAttribute("aria-label") || video.title || (videos.length === 1 ? meta("og:title") : ""),
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      height: video.videoHeight
    };
  });
}

async function listSocialVideo(tab, target) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, func: readSocialVideo, args: [target]
  }).catch(() => []);
  const files = socialMedia(target, frame?.result, frame?.documentId);
  return queueWrite(async () => {
    if (socialVideoTarget((await chrome.tabs.get(tab.id)).url)?.key !== target.key) {
      return { available: true, items: [] };
    }
    if (files.length) await remember(tab.id, files);
    return {
      available: true, socialPlatform: target.platform,
      items: files.length ? [{ ...files[0], videoChoices: files.length > 1 ? files : undefined }] : []
    };
  });
}

async function listMedia(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!httpUrl(tab.url)) return { available: false, items: [] };
  const social = socialVideoTarget(tab.url);
  if (social) return listSocialVideo(tab, social);
  const youtubeId = youtubePlaybackId(tab.url);
  if (youtubeId) {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId }, world: "MAIN", func: readYouTubePlayer, args: [youtubeId]
    }).catch(() => []);
    const player = frame?.result;
    let videos = youtubeMedia(player, youtubeId, frame?.documentId);
    let youtubeBridgeUnavailable = false;
    const fullHdFormats = new Set(videos.filter(item => Math.min(item.width, item.height) >= 1080).map(item => item.format));
    if (player?.sabr && !(fullHdFormats.has("mp4") && fullHdFormats.has("webm"))) {
      try {
        const direct = await resolveYouTubeWithBridge(youtubeId);
        videos = youtubeMedia({
          ...player,
          formats: [...player.formats, ...(direct.formats || [])],
          adaptive: [...player.adaptive, ...(direct.adaptive || [])]
        }, youtubeId, frame?.documentId);
      } catch {
        youtubeBridgeUnavailable = true;
      }
    }
    return queueWrite(async () => {
      if (youtubePlaybackId((await chrome.tabs.get(tabId)).url) !== youtubeId) return { available: true, items: [] };
      const unique = [...new Map(videos.map(item => [item.url, item])).values()];
      if (unique.length) await remember(tabId, unique);
      const files = unique.filter(item => item.kind !== "hls");
      const manifest = unique.filter(item => item.kind === "hls");
      const cards = files.length ? [{ ...files[0], youtubeChoices: files.map(({ url, kind, format, width, height,
        fps, bandwidth }) => ({ url, kind, format, width, height, fps, bandwidth })) }, ...manifest] : manifest;
      return {
        available: true, items: cards,
        youtubeUnavailable: !unique.length, youtubeSabr: Boolean(player?.sabr), youtubeBridgeUnavailable
      };
    });
  }
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: readPlayers
  }).catch(() => []);

  const items = [];
  const playersByDocument = new Map();
  const playersByUrl = new Map();
  for (const { result = [], documentId } of frames) {
    playersByDocument.set(documentId, result);
    for (const player of result) {
      for (const entry of player.sources) {
        const item = mediaItem(entry.url, entry.mime, true);
        if (!item) continue;
        if (documentId) item.documentId = documentId;
        if (entry.url === player.currentSrc && player.height > 0) item.height = player.height;
        items.push(item);
        playersByUrl.set(item.url, player);
      }
    }
  }

  return queueWrite(async () => {
    const current = await chrome.tabs.get(tabId);
    if (tab.url !== current.url) return { available: true, items: [] };
    const key = tabKey(tabId);
    const found = items.length ? await remember(tabId, items) :
      (await chrome.storage.session.get(key))[key] || [];
    const main = frames.find(frame => frame.frameId === 0);
    return { available: true, items: found.reverse().map(({ referrer, ...item }) => {
      const documentId = item.documentId || main?.documentId;
      const matches = playersByDocument.get(documentId);
      const streaming = matches?.filter(player => player.currentSrc.startsWith("blob:"));
      const possiblePlayer = matches?.length === 1 ? matches[0] : streaming?.length === 1 ? streaming[0] : null;
      const player = playersByUrl.get(item.url) || (item.kind === "hls" ? possiblePlayer : null);
      return {
        ...item,
        documentId,
        duration: player?.duration,
        title: player?.title || (item.kind === "hls" ? tab.title : ""),
        poster: player?.poster,
        height: item.height || (item.kind === "hls" ? player?.height : 0)
      };
    }) };
  });
}

async function startDownload(tabId, message) {
  const tab = await chrome.tabs.get(tabId);
  if (!httpUrl(tab.url)) throw new Error("請切換到影片所在的網頁。");
  await writes;
  const key = tabKey(tabId);
  const items = (await chrome.storage.session.get(key))[key] || [];
  const item = items.find(entry => entry.url === message.url);
  if (!item || (item.youtubeId && item.youtubeId !== youtubePlaybackId(tab.url)) ||
      (item.socialKey && item.socialKey !== socialVideoTarget(tab.url)?.key)) {
    throw new Error("影片來源已更新，請重新掃描。");
  }
  const customName = typeof message.name === "string" ? message.name.trim().slice(0, 120) : "";

  if (item.kind === "hls" || item.kind === "adaptive" || item.socialKey || message.originalPage === true) {
    await ensureRunner();
    const id = crypto.randomUUID();
    const documentId = item.documentId || (await chrome.webNavigation.getFrame({ tabId, frameId: 0 }))?.documentId;
    const variantUrl = typeof message.variantUrl === "string" ? httpUrl(message.variantUrl)?.href : undefined;
    const variantHeight = Number.isInteger(message.variantHeight) ? message.variantHeight : 0;
    const job = await queueWrite(async () => {
      const jobs = (await chrome.storage.session.get(JOBS_KEY))[JOBS_KEY] || [];
      const existing = jobs.find(entry => entry.tabId === tabId && entry.url === item.url && jobIsActive(entry));
      if (existing) return existing;
      const title = customName || item.title || (item.kind === "hls" ? tab.title : item.label) || tab.title || "影片";
      const entry = { id, tabId, url: item.url, title, host: item.host, state: "queued", text: "下載排隊中…" };
      const kept = jobs.filter(old => old.tabId !== tabId || old.url !== item.url);
      await chrome.storage.session.set({ [JOBS_KEY]: [...kept.filter(jobIsActive),
        ...kept.filter(old => !jobIsActive(old)).slice(-32), entry] });
      return entry;
    });
    if (job.id !== id) return { job };
    void refreshBadge();
    try {
      const references = new Map(documentReferences(documentId));
      for (const source of items) {
        if (source.documentId !== documentId || !source.referrer) continue;
        const origin = new URL(source.url).origin;
        if (!references.has(origin)) references.set(origin, source.referrer);
      }
      const { referrer, ...downloadItem } = item;
      await enqueueJob({ id, item: downloadItem, title: item.title || tab.title || "影片", tabId, documentId, customName,
        variantUrl, variantHeight, references: [...references], originalPage: message.originalPage === true });
    } catch (error) {
      await updateJob({ jobId: id, tabId, state: "failed", text: error.message });
      throw error;
    }
    return { job };
  }

  const id = await chrome.downloads.download({
    url: item.url,
    ...(item.format || customName ? { filename: downloadName(item, tab.title, item.format, customName) } : {}),
    conflictAction: "uniquify"
  });
  void refreshBadge();
  return { id };
}

function updateJob({ jobId, state, text, progress = null }) {
  return queueWrite(async () => {
    const jobs = (await chrome.storage.session.get(JOBS_KEY))[JOBS_KEY] || [];
    const job = jobs.find(entry => entry.id === jobId);
    if (!jobIsActive(job)) return null;
    Object.assign(job, { state, text, progress });
    await chrome.storage.session.set({ [JOBS_KEY]: jobs });
    if (!jobIsActive(job)) void refreshBadge();
    return null;
  });
}

async function cancelJob(jobId) {
  if (Number.isInteger(jobId)) {
    const [file] = await chrome.downloads.search({ id: jobId, state: "in_progress" });
    if (extensionOwnsNativeDownload(file)) await chrome.downloads.cancel(jobId);
    return {};
  }
  const jobs = (await chrome.storage.session.get(JOBS_KEY))[JOBS_KEY] || [];
  if (!jobs.some(job => job.id === jobId && jobIsActive(job))) return {};
  try {
    await chrome.runtime.sendMessage({ target: "runner", action: "cancel", jobId });
  } catch {
    await updateJob({ jobId, state: "canceled", text: "已取消下載" });
  }
  return {};
}

async function runnerRequest(message) {
  const { action, context, args, id } = message;
  if (action === "frame") {
    try {
      const data = await executePageTransfer(context, args);
      const referrer = args[0] === "open" ? referenceFor(context.documentId, args[2]) : undefined;
      return { data, ...(referrer ? { referrer } : {}) };
    } catch (error) {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: context.tabId }).catch(() => []);
      if (frames?.some(frame => frame.documentId === context.documentId)) throw error;
      return { data: null, sourceGone: true };
    }
  }
  if (action === "setReferrer") return setDownloadReferrer(message.url, message.referrer);
  if (action === "downloadRedirect") return downloadRedirect(message.url);
  if (action === "clearReferrer") return clearDownloadReferrer();
  if (action === "progress") return updateJob(message);
  if (action === "save" && message.url?.startsWith(`blob:${chrome.runtime.getURL("")}`)) {
    return chrome.downloads.download({ url: message.url, filename: message.filename, conflictAction: "uniquify" });
  }
  if (action === "cancelNative") return chrome.downloads.cancel(id);
  if (action === "nativeState") return (await chrome.downloads.search({ id }))[0]?.state || "interrupted";
  throw new Error("無法執行背景下載要求。");
}

function dismissFailedJob(jobId) {
  return queueWrite(async () => {
    const jobs = (await chrome.storage.session.get(JOBS_KEY))[JOBS_KEY] || [];
    const remaining = jobs.filter(job => job.id !== jobId || job.state !== "failed");
    if (remaining.length !== jobs.length) await chrome.storage.session.set({ [JOBS_KEY]: remaining });
    return {};
  });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target === "worker" && sender.url === runnerUrl) {
    runnerRequest(message).then(value => respond({ ok: true, value }),
      error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (sender.url !== chrome.runtime.getURL("popup.html") || !message) return;
  if (["list", "download"].includes(message.type) && !Number.isInteger(message.tabId)) return;
  const operation = message.type === "list" ? listMedia(message.tabId) :
    message.type === "download" ? startDownload(message.tabId, message) :
    message.type === "cancel" ? cancelJob(message.jobId) :
    message.type === "dismissFailed" ? dismissFailedJob(message.jobId) : null;
  if (!operation) return;
  operation.then(result => respond({ ok: true, ...result }),
    error => respond({ ok: false, error: error.message }));
  return true;
});
