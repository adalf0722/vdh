import { downloadableVariants, loadPlaylist, mediaReader, probeSegmentFormat } from "./hls.js";
import { httpUrl } from "./media.js";
import { originalPageReader } from "./page-media.js";
import { attachPreview, stopPreview } from "./preview.js";
import { JOBS_KEY, jobIsActive, listNativeDownloads } from "./download-status.js";

const $ = id => document.getElementById(id);
const items = $("items");
const refresh = $("refresh");
let tab;
let scanning = false;
const preferences = new Map();
const directDownloads = new Set();
const rows = new Map();
const jobStatuses = new Map();
const activeRows = new Map();
const nativeSamples = new Map();
const qualityQueue = [];
const bitrateNumber = new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 2 });
let qualityRequests = 0;
let backgroundJobs = [];
let nativeJobs = [];
let nativeRefresh = 0;
let nativeTimer;
let progressTimer;
let displayedFailures = "";
let jobsRevision = 0;

function inspectNext() {
  while (qualityRequests < 3 && qualityQueue.length) {
    qualityRequests++;
    qualityQueue.shift()().finally(() => {
      qualityRequests--;
      inspectNext();
    });
  }
}

async function send(type, extra = {}) {
  const result = await chrome.runtime.sendMessage({ type, tabId: tab?.id, ...extra });
  if (!result?.ok) throw new Error(result?.error || "外掛暫時無法回應。");
  return result;
}

function feedback(text = "", error = false) {
  const message = $("feedback");
  message.textContent = text;
  message.classList.toggle("error", error);
  message.hidden = !text;
}

function fileSize(bytes) {
  for (const [unit, limit] of [["GB", 1e9], ["MB", 1e6], ["KB", 1e3]]) {
    if (bytes >= limit) return `${(bytes / limit).toFixed(1)} ${unit}`;
  }
  return `${bytes} B`;
}

function bitrateAmount(bits) {
  if (!bits) return "";
  return bits >= 1e6 ? `${bitrateNumber.format(bits / 1e6)} Mbps` :
    bits >= 1e3 ? `${bitrateNumber.format(bits / 1e3)} kbps` : `${bits} bps`;
}

function bitrateLabel(variant) {
  const amount = bitrateAmount(variant.bandwidth);
  return amount ? `${amount}（${variant.averageBandwidth ? "平均" : "峰值"}）` : "";
}

function durationText(seconds) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const tail = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${tail}` : `${minutes}:${tail}`;
}

function createThumbnail(item) {
  const thumbnail = document.createElement("button");
  thumbnail.type = "button";
  thumbnail.setAttribute("aria-label", "播放或停止靜音預覽");
  thumbnail.setAttribute("aria-pressed", "false");
  thumbnail.className = "thumbnail";
  const poster = httpUrl(item.poster)?.href ||
    (/^data:image\/(jpeg|png|webp);base64,/i.test(item.poster) ? item.poster : "");
  if (poster) {
    const image = document.createElement("img");
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = poster;
    thumbnail.append(image);
  }
  if (item.duration > 0) {
    const duration = document.createElement("span");
    duration.className = "duration";
    duration.textContent = durationText(item.duration);
    duration.setAttribute("aria-label", `片長 ${duration.textContent}`);
    thumbnail.append(duration);
  }
  return thumbnail;
}

function qualityControl(item, preferences, tabId, showSource) {
  const wrapper = document.createElement("span");
  wrapper.className = "quality-options";
  const output = document.createElement("span");
  output.className = "output-format";
  output.textContent = "MP4";
  output.title = "預設下載格式。來源編碼不相容時保留原始 TS。";
  output.setAttribute("aria-label", "預設輸出 MP4");
  const inspect = document.createElement("button");
  inspect.className = "secondary";
  inspect.type = "button";
  inspect.textContent = item.height ? `${item.height}p` : "讀取畫質…";
  const select = document.createElement("select");
  select.className = "quality-picker";
  select.setAttribute("aria-label", "影片畫質");
  select.hidden = true;
  const sourceFormats = preferences.sourceFormats ??= new Map();
  const read = mediaReader(item.documentId ? originalPageReader({ tabId, documentId: item.documentId }) : null);
  function showSelectedSource() {
    const selected = preferences.variants?.length ? preferences.variantUrl : item.url;
    showSource("");
    if (!selected || !preferences.variants) return;
    if (!sourceFormats.has(selected)) {
      sourceFormats.set(selected, queueInspection(async () => {
        const signal = AbortSignal.timeout(20_000);
        const segment = selected === item.url ? preferences.firstSegment : (await loadPlaylist(selected, signal, read)).segments?.[0];
        return segment ? probeSegmentFormat(segment, signal, read) : "";
      }).catch(() => ""));
    }
    void sourceFormats.get(selected).then(format => {
      if (selected === (preferences.variants?.length ? preferences.variantUrl : item.url)) showSource(format);
    });
  }
  function renderVariants(variants) {
    select.replaceChildren(...variants.map((variant, index) => {
      const resolution = variant.width && variant.height ? `${variant.width}×${variant.height}` :
        variant.height ? `${variant.height}p` : `畫質 ${index + 1}`;
      return new Option([resolution, bitrateLabel(variant)].filter(Boolean).join(" · "), variant.url);
    }));
    if (variants.some(variant => variant.url === preferences.variantUrl)) select.value = preferences.variantUrl;
    else select.selectedIndex = 0;
    preferences.variantUrl = select.value;
    inspect.hidden = true;
    select.hidden = false;
    showSelectedSource();
  }
  select.addEventListener("change", () => {
    preferences.variantUrl = select.value;
    showSelectedSource();
  });
  function renderInspection() {
    if (preferences.variants?.length) return renderVariants(preferences.variants);
    inspect.disabled = !preferences.error;
    inspect.textContent = preferences.error ? item.height ? `${item.height}p · 重試` : "重讀畫質" :
      item.height ? `${item.height}p` : preferences.variants ? "單一畫質" : "讀取畫質…";
    inspect.title = preferences.error || "";
    showSelectedSource();
  }
  function request() {
    if (preferences.loading) return preferences.loading;
    preferences.error = "";
    preferences.loading = queueInspection(async () => {
      const playlist = await loadPlaylist(item.url, AbortSignal.timeout(45_000), read);
      const variants = downloadableVariants(playlist);
      if (playlist.variants && !variants.length) throw new Error("此清單的畫質須另行合併音訊，目前不支援。");
      preferences.variants = variants;
      preferences.firstSegment = playlist.segments?.[0];
    }).catch(error => { preferences.error = error.message; }).finally(() => { preferences.loading = null; });
    return preferences.loading;
  }
  function readQuality() {
    const loading = request();
    inspect.disabled = true;
    inspect.textContent = item.height ? `${item.height}p` : "讀取畫質…";
    loading.then(renderInspection);
  }
  inspect.addEventListener("click", readQuality);
  if (preferences.variants || preferences.error) renderInspection();
  else readQuality();
  wrapper.append(output, inspect, select);
  return wrapper;
}

// A queued inspection holds one slot until its playlist request settles.
function queueInspection(inspect) {
  return new Promise((resolve, reject) => {
    qualityQueue.push(() => inspect().then(resolve, reject));
    inspectNext();
  });
}

function renderItem(item) {
  const row = document.createElement("li");
  row.className = "item";
  const card = preferences.get(item.url) || {};
  preferences.set(item.url, card);
  const choices = item.youtubeChoices || item.videoChoices;
  let selected = choices?.find(choice => choice.url === card.sourceUrl) || item;
  const tag = document.createElement("span");
  tag.className = "format";
  tag.textContent = item.kind === "hls" ? "HLS" : selected.format.toUpperCase() || "影片";
  const details = document.createElement("div");
  details.className = "details";
  const heading = document.createElement("div");
  heading.className = "video-heading";
  const name = document.createElement("p");
  name.textContent = item.title || item.label || tab.title || "影片";
  name.title = name.textContent;
  heading.append(tag, name);
  const meta = document.createElement("p");
  meta.className = "muted video-meta";
  if (item.label && item.label !== item.title) meta.title = item.label;
  function showSource(format = "") {
    const resolution = choices && selected.width ? Math.min(selected.width, selected.height) : selected.height;
    meta.textContent = [
      format === "ts" ? "來源 TS 分段" : format === "mp4" ? "來源 fMP4 分段" : "",
      selected.kind !== "hls" && resolution ? `${resolution}p` : "",
      selected.kind === "adaptive" ? "影像與音訊會合併" : "",
      selected.size ? fileSize(selected.size) : "",
      item.host,
      item.kind === "hls" && item.title ? item.label : ""
    ].filter(Boolean).join(" · ");
  }
  showSource();
  const actions = document.createElement("div");
  actions.className = "item-actions";
  const rename = document.createElement("button");
  rename.className = "secondary";
  rename.type = "button";
  rename.textContent = "改名";
  const filename = document.createElement("input");
  filename.className = "filename";
  filename.setAttribute("aria-label", "下載檔名");
  filename.placeholder = "輸入下載檔名";
  filename.value = card.name || "";
  filename.maxLength = 120;
  filename.hidden = !card.name;
  filename.addEventListener("input", () => { card.name = filename.value; });
  rename.addEventListener("click", () => {
    filename.hidden = !filename.hidden;
    if (!filename.hidden) filename.focus();
  });
  actions.append(rename);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "primary download-button";
  button.textContent = "下載";
  button.setAttribute("aria-label", `下載 ${name.textContent}`);
  const status = document.createElement("p");
  status.className = "card-status muted";
  status.setAttribute("role", "status");
  const cancel = document.createElement("button");
  cancel.className = "secondary";
  cancel.type = "button";
  cancel.textContent = "取消";
  cancel.hidden = true;
  let retry;
  let requesting = false;
  function syncStatus() {
    const job = jobStatuses.get(selected.url);
    status.textContent = job?.text || "";
    status.hidden = !job;
    status.classList.toggle("error", job?.state === "failed");
    cancel.hidden = !jobIsActive(job);
    button.disabled = requesting || jobIsActive(job);
    if (retry) retry.disabled = button.disabled;
  }
  cancel.addEventListener("click", async () => {
    const job = jobStatuses.get(selected.url);
    if (!jobIsActive(job)) return;
    cancel.disabled = true;
    try {
      await send("cancel", { jobId: job.id });
    } catch (error) {
      feedback(error.message, true);
    } finally {
      cancel.disabled = false;
    }
  });
  async function download(originalPage = false) {
    requesting = true;
    syncStatus();
    feedback();
    try {
      const chosen = card.variants?.find(variant => variant.url === card.variantUrl);
      const result = await send("download", { url: selected.url, originalPage, name: card.name,
        variantUrl: chosen?.url, variantHeight: chosen?.height });
      if (result.job) {
        await refreshJobs();
        return;
      }
      if (result.id) {
        directDownloads.add(result.id);
        const [file] = await chrome.downloads.search({ id: result.id });
        if (file?.error === "SERVER_FORBIDDEN") {
          feedback("下載被伺服器拒絕（403）。可按這張卡片上的「原網頁重試」。", true);
          return;
        }
      }
      feedback("已交由 Chrome 下載。");
    } catch (error) {
      feedback(error.message, true);
    } finally {
      requesting = false;
      syncStatus();
    }
  }
  button.addEventListener("click", () => download());
  if (item.kind === "hls") {
    actions.append(qualityControl(item, card, tab.id, showSource));
  } else if (item.documentId) {
    retry = document.createElement("button");
    retry.type = "button";
    retry.className = "secondary";
    retry.textContent = "原網頁重試";
    retry.addEventListener("click", () => download(true));
    actions.append(retry);
  }
  if (choices?.length) {
    const select = document.createElement("select");
    select.className = "quality-picker";
    select.setAttribute("aria-label", item.youtubeId ? "YouTube 格式與畫質" : "影片格式與畫質");
    select.replaceChildren(...choices.map(choice => new Option([
      choice.format.toUpperCase(),
      choice.quality || (choice.width && choice.height ? `${choice.width}×${choice.height}` : choice.height ? `${choice.height}p` : ""),
      choice.fps > 30 ? `${choice.fps} fps` : "",
      bitrateAmount(choice.bandwidth)
    ].filter(Boolean).join(" · "), choice.url)));
    select.value = selected.url;
    select.addEventListener("change", () => {
      selected = choices.find(choice => choice.url === select.value) || item;
      card.sourceUrl = selected.url;
      tag.textContent = selected.format.toUpperCase();
      showSource();
      syncStatus();
    });
    actions.append(select);
  }
  actions.append(cancel, button);
  details.append(heading, meta, actions, filename, status);
  const thumbnail = createThumbnail(item);
  row.append(thumbnail, details);
  attachPreview(row, thumbnail, item, tab.id);
  for (const choice of choices || [item]) rows.set(choice.url, syncStatus);
  syncStatus();
  return row;
}

function displayJobs(jobs = []) {
  backgroundJobs = jobs.filter(jobIsActive);
  jobStatuses.clear();
  for (const job of jobs) {
    if (job.tabId === tab?.id) jobStatuses.set(job.url, job);
  }
  for (const sync of new Set(rows.values())) sync();
  renderActiveDownloads();
  renderFailedDownloads(jobs);
}

async function refreshJobs() {
  const revision = ++jobsRevision;
  const stored = await chrome.storage.session.get(JOBS_KEY);
  if (revision === jobsRevision) displayJobs(stored[JOBS_KEY]);
}

function activeDownloadRow(job) {
  const row = document.createElement("li");
  row.className = "active-download active-transfer";
  const title = document.createElement("p");
  title.className = "active-title";
  const meter = document.createElement("div");
  meter.className = "transfer-meter";
  const progress = document.createElement("progress");
  progress.max = 100;
  const labels = document.createElement("div");
  labels.className = "transfer-labels";
  labels.setAttribute("aria-hidden", "true");
  const state = document.createElement("span");
  const speed = document.createElement("span");
  labels.append(state, speed);
  meter.append(progress, labels);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "secondary cancel-transfer";
  cancel.textContent = "取消";
  cancel.addEventListener("click", async () => {
    cancel.disabled = true;
    try {
      await send("cancel", { jobId: job.id });
    } catch (error) {
      feedback(error.message, true);
    } finally {
      cancel.disabled = false;
    }
  });
  row.append(title, meter, cancel);
  $("active-items").append(row);
  return { row, title, meter, progress, state, speed };
}

function updateTransferMeter(entry, job, now) {
  const { fraction, rate, at } = job.progress || {};
  const percentage = Number.isFinite(fraction) ? Math.floor(Math.max(0, Math.min(1, fraction)) * 100) : null;
  const speed = rate >= .5 && now - at < 2500 ? `${fileSize(Math.round(rate))}/s` : "";
  const label = percentage === null ? job.text : `${percentage}%`;
  if (percentage === null) entry.progress.removeAttribute("value");
  else entry.progress.value = percentage;
  entry.state.textContent = label;
  entry.speed.textContent = job.paused ? "已暫停" : speed;
  entry.meter.title = [job.text, percentage === null ? "" : label, speed].filter(Boolean).join(" · ");
  entry.progress.setAttribute("aria-label", `${job.title}下載進度`);
  entry.progress.setAttribute("aria-valuetext", entry.meter.title);
}

function renderActiveDownloads() {
  const jobs = [...backgroundJobs, ...nativeJobs];
  const ids = new Set(jobs.map(job => job.id));
  for (const [id, entry] of activeRows) {
    if (ids.has(id)) continue;
    entry.row.remove();
    activeRows.delete(id);
  }
  const now = Date.now();
  for (const job of jobs) {
    const entry = activeRows.get(job.id) || activeDownloadRow(job);
    entry.title.textContent = job.title;
    entry.title.title = [job.title, job.host].filter(Boolean).join(" · ");
    updateTransferMeter(entry, job, now);
    activeRows.set(job.id, entry);
  }
  $("active-count").textContent = jobs.length;
  $("active-downloads").hidden = !jobs.length;
  if (jobs.length && !progressTimer) progressTimer = setInterval(renderActiveDownloads, 1000);
  else if (!jobs.length && progressTimer) {
    clearInterval(progressTimer);
    progressTimer = undefined;
  }
}

function renderFailedDownloads(jobs) {
  const failed = jobs.filter(job => job.state === "failed").reverse();
  const key = failed.map(job => job.id).join(",");
  if (key === displayedFailures) return;
  displayedFailures = key;
  $("failed-count").textContent = failed.length;
  $("failed-downloads").hidden = !failed.length;
  $("failed-items").replaceChildren(...failed.map(job => {
    const row = document.createElement("li");
    row.className = "active-download";
    const details = document.createElement("div");
    const title = document.createElement("p");
    title.className = "active-title";
    title.textContent = job.title;
    const reason = document.createElement("p");
    reason.className = "card-status error";
    reason.textContent = job.text;
    details.append(title, reason);
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "secondary";
    dismiss.textContent = "移除";
    dismiss.addEventListener("click", async () => {
      dismiss.disabled = true;
      feedback();
      try {
        await send("dismissFailed", { jobId: job.id });
        await refreshJobs();
      } catch (error) {
        feedback(error.message, true);
      } finally {
        dismiss.disabled = false;
      }
    });
    row.append(details, dismiss);
    return row;
  }));
}

async function refreshNativeDownloads() {
  clearTimeout(nativeTimer);
  const request = ++nativeRefresh;
  const downloads = await listNativeDownloads();
  if (request !== nativeRefresh) return;
  const ids = new Set(downloads.map(file => file.id));
  for (const id of nativeSamples.keys()) {
    if (!ids.has(id)) nativeSamples.delete(id);
  }
  const now = Date.now();
  nativeJobs = downloads.map(file => {
    const source = httpUrl(file.url);
    const title = (file.filename || source?.pathname || "").split(/[\\/]/).pop() || "影片";
    const received = fileSize(file.bytesReceived);
    const text = file.paused ? "已暫停" : file.totalBytes > 0 ?
      `已下載 ${received} / ${fileSize(file.totalBytes)}` : `已下載 ${received}`;
    let sample = nativeSamples.get(file.id);
    if (!sample || file.paused || now - sample.at >= 350) {
      const rate = !file.paused && sample ? Math.max(0, file.bytesReceived - sample.bytes) * 1000 / (now - sample.at) : 0;
      sample = { bytes: file.bytesReceived, at: now, rate };
      nativeSamples.set(file.id, sample);
    }
    return { id: file.id, title, host: source?.hostname, text, paused: file.paused,
      progress: { fraction: file.totalBytes > 0 ? file.bytesReceived / file.totalBytes : null,
        rate: sample.rate, at: sample.at } };
  });
  renderActiveDownloads();
  if (nativeJobs.length) nativeTimer = setTimeout(queueNativeRefresh, 1000);
}

function queueNativeRefresh() {
  void refreshNativeDownloads().catch(() => {
    if (nativeJobs.length) {
      clearTimeout(nativeTimer);
      nativeTimer = setTimeout(queueNativeRefresh, 1000);
    }
  });
}

async function refreshCompleted() {
  const downloads = await chrome.downloads.search({ state: "complete", orderBy: ["-endTime"], limit: 50 });
  const recent = downloads.filter(file => file.byExtensionId === chrome.runtime.id && file.exists).slice(0, 8);
  $("completed").hidden = !recent.length;
  $("completed-items").replaceChildren(...recent.map(file => {
    const row = document.createElement("li");
    row.className = "completed-item";
    const name = document.createElement("span");
    name.textContent = file.filename.split(/[\\/]/).pop();
    name.title = name.textContent;
    const folder = document.createElement("button");
    folder.type = "button";
    folder.className = "secondary";
    folder.textContent = "開啟資料夾";
    folder.addEventListener("click", () => chrome.downloads.show(file.id));
    row.append(name, folder);
    return row;
  }));
}

async function scan() {
  if (scanning) return;
  scanning = true;
  refresh.disabled = true;
  const empty = $("empty");
  const count = $("count");
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("找不到目前分頁。");
    if (tab.url?.startsWith("http://") || tab.url?.startsWith("https://")) {
      $("site").textContent = new URL(tab.url).hostname;
    }
    const [result] = await Promise.all([send("list"), refreshJobs()]);
    stopPreview();
    rows.clear();
    items.replaceChildren(...result.items.map(renderItem));
    count.textContent = result.items.length;
    count.hidden = !result.items.length;
    empty.hidden = !!result.items.length;
    $("youtube-help").hidden = !result.youtubeUnavailable;
    empty.textContent = result.youtubeUnavailable ?
      (result.youtubeBridgeUnavailable ? "這支影片使用 SABR，目前無法透過本機 YouTube 橋接取得畫質。" :
        result.youtubeSabr ? "這支 YouTube 影片使用 SABR 串流，播放器未提供可下載的 MP4 或 HLS 網址。" :
        "目前沒有讀到可下載的 YouTube 來源。請先播放影片，再重新掃描。") : result.available ?
      (result.socialPlatform ? `目前沒有讀到 ${result.socialPlatform} 這支影片的完整來源。請重新整理單支影片頁面後再掃描。` :
        "還沒找到影片。先在網頁上播放影片，再點右上角重新掃描。") :
      "請切換到有影片的網頁，再開啟外掛。";
  } catch (error) {
    empty.hidden = false;
    empty.textContent = error.message;
  } finally {
    scanning = false;
    refresh.disabled = false;
  }
}

refresh.addEventListener("click", () => {
  feedback();
  for (const card of preferences.values()) {
    delete card.variants;
    delete card.error;
    delete card.sourceFormats;
  }
  scan();
});
$("history").addEventListener("click", () => chrome.downloads.showDefaultFolder());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session") return;
  const jobs = changes[JOBS_KEY];
  if (jobs) {
    jobsRevision++;
    displayJobs(jobs.newValue);
  }
  if (tab && changes[`media:${tab.id}`] && !scanning &&
      !items.contains(document.activeElement) && !items.matches(":hover")) scan();
});
chrome.downloads.onChanged.addListener(delta => {
  if (delta.state || delta.paused || delta.filename) queueNativeRefresh();
  if (delta.state?.current === "complete") void refreshCompleted().catch(() => {});
  if (directDownloads.has(delta.id) && delta.error?.current === "SERVER_FORBIDDEN") {
    feedback("下載被伺服器拒絕（403）。可按影片卡片上的「原網頁重試」。", true);
  }
});
chrome.downloads.onCreated.addListener(queueNativeRefresh);
chrome.downloads.onErased.addListener(() => {
  queueNativeRefresh();
  void refreshCompleted().catch(() => {});
});
void refreshCompleted().catch(() => {});
void refreshJobs().catch(() => {});
queueNativeRefresh();
addEventListener("pagehide", () => {
  clearTimeout(nativeTimer);
  clearInterval(progressTimer);
  nativeRefresh++;
  stopPreview();
});
scan();
