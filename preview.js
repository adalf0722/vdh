import { downloadableVariants, loadPlaylist, mediaReader, segmentFormat } from "./hls.js";
import { originalPageReader } from "./page-media.js";

const PREVIEW_BYTES = 12 * 1024 * 1024;
const PREVIEW_SECONDS = 6;
let current;

async function previewClip(item, tabId, signal) {
  const read = mediaReader(item.documentId ? originalPageReader({ tabId, documentId: item.documentId }) : null);
  let playlist = await loadPlaylist(item.url, signal, read);
  if (playlist.variants) {
    const variant = downloadableVariants(playlist).at(-1);
    if (!variant) throw new Error("沒有可預覽的畫質。");
    playlist = await loadPlaylist(variant.url, signal, read);
  }
  if (!playlist.segments?.length) throw new Error("找不到開頭分段。");

  const { blob } = await read(playlist.segments[0], { signal, byteLimit: PREVIEW_BYTES });
  const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  const format = segmentFormat(signature);
  if (format === "mp4" && playlist.init) {
    const { blob: init } = await read(playlist.init, { signal, byteLimit: PREVIEW_BYTES - blob.size });
    return new Blob([init, blob], { type: "video/mp4" });
  }
  if (format !== "ts") throw new Error("此分段格式無法預覽。");
  let source = blob;
  if (playlist.init) {
    const { blob: init } = await read(playlist.init, { signal, byteLimit: PREVIEW_BYTES - blob.size });
    source = new Blob([init, blob]);
  }
  const { remuxTransportStream } = await import("./remux.js");
  const chunks = [];
  let size = 0;
  await remuxTransportStream(source, (chunk, position) => {
    if (position !== size) throw new Error("無法組合預覽影片。");
    chunks.push(chunk);
    size += chunk.length;
  }, signal, { fastStart: "in-memory" });
  return new Blob(chunks, { type: "video/mp4" });
}

export function stopPreview() {
  const active = current;
  current = undefined;
  active?.stop();
}

export function attachPreview(row, thumbnail, item, tabId) {
  const notice = document.createElement("span");
  notice.className = "preview-notice";
  notice.hidden = true;
  thumbnail.append(notice);

  function start(delay) {
    if (current?.row === row) return;
    stopPreview();
    const controller = new AbortController();
    const { signal } = controller;
    const active = { row, stop };
    current = active;
    let video;
    let url;
    const timer = setTimeout(() => { void play(); }, delay);

    function releaseVideo() {
      if (video) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        video.remove();
        video = undefined;
      }
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    }

    function stop() {
      clearTimeout(timer);
      controller.abort();
      releaseVideo();
      thumbnail.setAttribute("aria-pressed", "false");
      notice.hidden = true;
    }

    async function play() {
      if (!row.isConnected) return;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      notice.textContent = "載入預覽…";
      notice.hidden = false;
      thumbnail.setAttribute("aria-pressed", "true");
      try {
        if (item.kind === "hls") {
          const clip = await previewClip(item, tabId, deadline);
          deadline.throwIfAborted();
          url = URL.createObjectURL(clip);
        }
        video = document.createElement("video");
        video.className = "preview-video";
        video.muted = true;
        video.playsInline = true;
        video.loop = true;
        video.setAttribute("aria-hidden", "true");
        video.src = url || item.url;
        video.addEventListener("timeupdate", () => {
          if (video?.currentTime >= PREVIEW_SECONDS) video.currentTime = 0;
        });
        video.addEventListener("error", fail, { once: true });
        thumbnail.prepend(video);
        const ready = video.play();
        const stopWaiting = () => fail();
        deadline.addEventListener("abort", stopWaiting, { once: true });
        try {
          await ready;
        } finally {
          deadline.removeEventListener("abort", stopWaiting);
        }
        signal.throwIfAborted();
        video.classList.add("playing");
        notice.hidden = true;
      } catch {
        fail();
      }
    }

    function fail() {
      if (signal.aborted) return;
      releaseVideo();
      thumbnail.setAttribute("aria-pressed", "false");
      notice.textContent = "無法預覽";
      notice.hidden = false;
    }
  }

  row.addEventListener("pointerenter", event => {
    if (event.pointerType !== "touch" && !matchMedia("(prefers-reduced-motion: reduce)").matches) start(250);
  });
  row.addEventListener("pointerleave", () => { if (current?.row === row) stopPreview(); });
  thumbnail.addEventListener("click", () => {
    if (current?.row === row) stopPreview();
    else start(0);
  });
}
