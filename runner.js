import { assembleStream, downloadableVariants, fetchFile, loadPlaylist, mediaReader } from "./hls.js";
import { downloadName } from "./media.js";
import { originalPageReader } from "./page-media.js";
import { withDownloadFile } from "./download-file.js";
import { downloadYouTubeTrack } from "./youtube.js";

const pending = [];
const controllers = new Map();
let downloading = false;

async function worker(action, details) {
  const result = await chrome.runtime.sendMessage({ target: "worker", action, ...details });
  if (!result?.ok) throw new Error(result?.error || "下載服務暫時無法回應。");
  return result.value;
}

async function run(job, signal) {
  let lastReport = 0;
  let sampledAt = performance.now();
  let sampledBytes = 0;
  let rate = 0;
  function report(text, state = "running", immediate = false, progress = null) {
    if (!immediate && state === "running" && Date.now() - lastReport < 350) return Promise.resolve();
    lastReport = Date.now();
    return worker("progress", { jobId: job.id, text, state, progress }).catch(() => {});
  }

  function reportTransfer(text, fraction, newBytes) {
    sampledBytes += newBytes;
    const now = performance.now();
    const elapsed = now - sampledAt;
    if (elapsed >= 350) {
      rate = sampledBytes * 1000 / elapsed;
      sampledAt = now;
      sampledBytes = 0;
    }
    return report(text, "running", false, { fraction, rate, at: Date.now() });
  }

  const references = new Map(job.references);
  let sourceGone = false;
  const readFromPage = originalPageReader({ tabId: job.tabId, documentId: job.documentId }, async (context, args) => {
    const result = await worker("frame", { context, args });
    sourceGone ||= result.sourceGone === true;
    if (result.referrer) references.set(new URL(args[2]).origin, result.referrer);
    return result.data;
  });
  async function readWithReference(url, options) {
    const visited = new Set();
    let target = url;
    while (!visited.has(target) && visited.size < 6) {
      visited.add(target);
      const referrer = references.get(new URL(target).origin);
      if (!referrer) return fetchFile(target, options);
      const installed = await worker("setReferrer", { url: target, referrer });
      if (!installed) return fetchFile(target, options);
      try {
        return await fetchFile(target, { ...options, redirect: "manual" });
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!error.mediaRedirect) throw error;
        const next = await worker("downloadRedirect", { url: target });
        if (!next) throw error;
        target = next;
      } finally {
        await worker("clearReferrer", {}).catch(() => {});
      }
    }
    throw new Error("影片網址轉址次數過多。");
  }

  async function readWithSource(url, options) {
    const referrer = references.get(new URL(url).origin);
    if (referrer) {
      let started = false;
      try {
        const onChunk = options.onChunk && (chunk => {
          started = true;
          return options.onChunk(chunk);
        });
        return await readWithReference(url, { ...options, onChunk });
      } catch (error) {
        options.signal?.throwIfAborted();
        if (started) throw error;
      }
    }
    try {
      if (!sourceGone) return await readFromPage(url, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!sourceGone) throw error;
    }
    const error = new Error("原影片分頁已關閉或離開，網站仍要求原播放器連線。請重新開啟影片頁後再下載。");
    error.sourceGone = true;
    error.retryable = !referrer && references.has(new URL(url).origin);
    throw error;
  }
  const read = mediaReader(job.documentId ? readWithSource : null);
  async function save(file, format) {
    signal.throwIfAborted();
    const url = URL.createObjectURL(file);
    try {
      const id = await worker("save", { url, filename: downloadName(job.item, job.title, format, job.customName) });
      await report("Chrome 正在儲存檔案…", "saving");
      while (true) {
        if (signal.aborted) await worker("cancelNative", { id });
        const result = await worker("nativeState", { id });
        if (result === "complete") break;
        if (result !== "in_progress") throw new Error("Chrome 儲存中斷，可重新下載。");
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function saveAdaptive({ writeAt, finish }) {
    let written = 0;
    async function downloadTrack(url, write, audio) {
      let received = 0;
      function onProgress(done, total) {
        const fraction = job.item.size > 0 ? (written + done) / job.item.size :
          total > 0 ? (Number(audio) + done / total) / 2 : null;
        void reportTransfer(audio ? "正在下載音訊…" : "正在下載影像…", fraction, Math.max(0, done - received));
        received = done;
      }
      const options = { signal, onChunk: write, onProgress };
      const ranged = job.item.youtubeId ? await downloadYouTubeTrack(url, options) : null;
      const { size } = ranged || await read(url, options);
      if (!size) throw new Error(audio ? "音訊檔是空的。" : "影片檔是空的。");
      written += size;
    }

    const format = job.item.format;
    await withDownloadFile(async video => {
      await downloadTrack(job.item.url, video.write, false);
      const picture = await video.finish(`video/${format}`);
      await withDownloadFile(async audio => {
        await downloadTrack(job.item.audioUrl, audio.write, true);
        const sound = await audio.finish(`audio/${format}`);
        signal.throwIfAborted();
        await report("正在合併影像和音訊…", "running", true);
        const { remuxSeparateTracks } = await import("./remux.js");
        await remuxSeparateTracks(picture, sound, format, writeAt, signal);
      });
    });
    await save(await finish(`video/${format}`), format);
    return format;
  }

  try {
    signal.throwIfAborted();
    await report("正在準備下載…");
    const savedFormat = await withDownloadFile(async ({ write, writeAt, rewind, finish }) => {
      if (job.item.kind === "adaptive") return saveAdaptive({ writeAt, finish });
      let format = job.item.format;
      let mime;
      if (job.item.kind === "hls") {
        const playlist = await loadPlaylist(job.item.url, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), read);
        let selected = playlist;
        if (playlist.variants) {
          const variants = downloadableVariants(playlist);
          if (!variants.length) throw new Error("此影片的畫面與聲音需要另外合併，目前不支援。");
          const variant = job.variantUrl ?
            variants.find(entry => entry.url === job.variantUrl) ||
              variants.find(entry => entry.height > 0 && entry.height === job.variantHeight) : variants[0];
          if (!variant) throw new Error("所選畫質已更新，請重新掃描後再下載。");
          selected = await loadPlaylist(variant.url, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), read);
        }
        if (!selected.segments) throw new Error("此播放清單包含多層畫質清單。");
        const count = selected.segments.length + Number(Boolean(selected.init));
        let finished = 0;
        await report("正在下載分段…", "running", true, { fraction: 0 });
        format = await assembleStream(selected, { signal, write, rewind, read,
          onTransfer(bytes, fraction) {
            void reportTransfer(`下載分段 ${finished + 1} / ${count}`, fraction, bytes);
          },
          onProgress(done, total) {
            finished = done;
            void reportTransfer(`已下載 ${done} / ${total} 個分段`, done / total, 0);
          }
        });
        mime = format === "ts" ? "video/mp2t" : "video/mp4";
      } else {
        let received = 0;
        const options = { signal, onChunk: write,
          onProgress(done, total) {
            const label = total > 0 ? ` / ${(total / 1024 ** 2).toFixed(1)} MiB` : "";
            void reportTransfer(`已下載 ${(done / 1024 ** 2).toFixed(1)} MiB${label}`,
              total > 0 ? done / total : null, Math.max(0, done - received));
            received = done;
          }
        };
        let result;
        try {
          result = await (job.item.socialKey && !job.originalPage ? read : readWithSource)(job.item.url, options);
        } catch (error) {
          if (!error.retryable || !sourceGone) throw error;
          await rewind(0);
          received = 0;
          result = await readWithSource(job.item.url, options);
        }
        if (!result.size || /^(text\/|application\/json)/i.test(result.mime)) {
          throw new Error("原網頁的請求未傳回影片檔。");
        }
        mime = result.mime;
      }
      signal.throwIfAborted();
      const file = await finish(mime);
      if (format === "ts") {
        let savingMp4 = false;
        await report("正在重新封裝為 MP4…", "running", true);
        try {
          await withDownloadFile(async ({ writeAt, finish: finishMp4 }) => {
            const { remuxTransportStream } = await import("./remux.js");
            await remuxTransportStream(file, writeAt, signal);
            const mp4 = await finishMp4("video/mp4");
            savingMp4 = true;
            await save(mp4, "mp4");
          });
          return "mp4";
        } catch (error) {
          signal.throwIfAborted();
          if (savingMp4 || error.name === "QuotaExceededError") throw error;
          console.warn("無法封裝為 MP4，將儲存原始 TS", error);
        }
      }
      await save(file, format);
      return format;
    });
    await report(savedFormat === "ts" ? "無法重新封裝為 MP4，已儲存原始 TS。" : "下載完成", "complete");
  } catch (error) {
    const text = error.name === "QuotaExceededError" ?
      "無法寫入暫存檔，請確認磁碟有足夠空間。" : error.message || "影片下載失敗。";
    await report(signal.aborted ? "已取消下載" : text, signal.aborted ? "canceled" : "failed");
  }
}

async function drain() {
  if (downloading) return;
  downloading = true;
  while (pending.length) {
    const job = pending.shift();
    const controller = controllers.get(job.id);
    await run(job, controller.signal);
    controllers.delete(job.id);
  }
  downloading = false;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "runner" || sender.id !== chrome.runtime.id || sender.tab) return;
  if (message.action === "enqueue") {
    const job = message.job;
    if (!controllers.has(job.id)) {
      controllers.set(job.id, new AbortController());
      pending.push(job);
    }
    respond(true);
    void drain();
  } else if (message.action === "cancel") {
    controllers.get(message.jobId)?.abort();
    const index = pending.findIndex(job => job.id === message.jobId);
    if (index >= 0) {
      const [job] = pending.splice(index, 1);
      controllers.delete(job.id);
      void worker("progress", { jobId: job.id, tabId: job.tabId, text: "已取消下載", state: "canceled" }).catch(() => {});
    }
    respond(true);
  }
});
