import { httpUrl } from "./media.js";
import { MediaHttpError } from "./page-media.js";

function attributes(line) {
  return Object.fromEntries(Array.from(
    line.slice(line.indexOf(":") + 1).matchAll(/(?:^|,)\s*([A-Z0-9-]+)=("[^"]*"|[^,]*)/g),
    ([, name, value]) => [name, value.trim().replace(/^"|"$/g, "")]
  ));
}

function resolveUrl(value, base) {
  const url = httpUrl(value, base);
  if (!url || value.includes("{$")) throw new Error("播放清單含有不支援的網址。");
  return url.href;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

export function parsePlaylist(text, base) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("伺服器未傳回有效的 HLS 播放清單。");

  if (lines.some(line => line.startsWith("#EXT-X-SESSION-KEY:") ||
      (line.startsWith("#EXT-X-KEY:") && attributes(line).METHOD !== "NONE"))) {
    throw new Error("此 HLS 影片已加密，無法下載。");
  }

  const groups = lines.filter(line => line.startsWith("#EXT-X-MEDIA:")).map(attributes);
  const variants = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const variant = attributes(line);
    const next = lines[index + 1];
    if (!next || next.startsWith("#")) throw new Error("HLS 畫質清單缺少影片網址。");
    const codecs = variant.CODECS?.split(",");
    if (!variant.RESOLUTION && codecs?.every(codec => /^(mp4a|ac-3|ec-3|opus|flac|alac)/i.test(codec.trim()))) continue;
    const [, width, height] = variant.RESOLUTION?.match(/^(\d+)x(\d+)$/i) || [];
    const averageBandwidth = positiveInteger(variant["AVERAGE-BANDWIDTH"]);
    variants.push({
      url: resolveUrl(next, base),
      width: positiveInteger(width),
      height: positiveInteger(height),
      bandwidth: averageBandwidth || positiveInteger(variant.BANDWIDTH),
      averageBandwidth,
      separateTracks: groups.some(group => group.URI &&
        ["AUDIO", "VIDEO"].includes(group.TYPE) && group["GROUP-ID"] === variant[group.TYPE])
    });
  }
  if (lines.some(line => line.startsWith("#EXT-X-STREAM-INF:"))) {
    if (!variants.length) throw new Error("找不到可下載的 HLS 影片畫質。");
    return { variants: variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth) };
  }

  if (!lines.includes("#EXT-X-ENDLIST")) throw new Error("目前僅支援已結束的 HLS 串流。");
  if (lines.some(line => /^#EXT-X-(BYTERANGE:|DISCONTINUITY$|I-FRAMES-ONLY$|GAP$)/.test(line))) {
    throw new Error("此播放清單的分段方式目前不支援。");
  }

  const segments = [];
  let currentMap = null;
  let init = null;
  let expectSegment = false;
  for (const line of lines.slice(1)) {
    if (line.startsWith("#EXT-X-MAP:")) {
      const map = attributes(line);
      if (!map.URI || map.BYTERANGE) throw new Error("此播放清單的初始化分段目前不支援。");
      currentMap = resolveUrl(map.URI, base);
    } else if (line.startsWith("#EXTINF:")) {
      expectSegment = true;
    } else if (!line.startsWith("#")) {
      if (!expectSegment || (segments.length && currentMap !== init)) {
        throw new Error("此播放清單的分段方式目前不支援。");
      }
      init = currentMap;
      segments.push(resolveUrl(line, base));
      expectSegment = false;
    }
  }
  if (!segments.length || expectSegment) throw new Error("HLS 播放清單的影片分段不完整。");
  return { init, segments };
}

export async function fetchFile(url, { byteLimit = Infinity, prefixBytes, signal, onChunk, onProgress, redirect = "follow" }) {
  const response = await fetch(url, { credentials: "include", signal, redirect });
  if (response.type === "opaqueredirect" || (redirect === "manual" && [301, 302, 303, 307, 308].includes(response.status))) {
    const error = new Error("影片伺服器轉址。");
    error.mediaRedirect = true;
    throw error;
  }
  if (!response.ok || response.status === 206) {
    throw new MediaHttpError(response.status, new URL(url).hostname);
  }
  if (!response.body) throw new Error("伺服器未傳回內容。");
  const reader = response.body.getReader();
  const parts = [];
  const total = Number(response.headers.get("content-length"));
  let size = 0;
  try {
    if (total > byteLimit) throw new Error("已超過此下載的大小上限。");
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = prefixBytes ? value.subarray(0, prefixBytes - size) : value;
      size += chunk.byteLength;
      if (size > byteLimit) throw new Error("已超過此下載的大小上限。");
      if (onChunk) await onChunk(chunk);
      else parts.push(chunk);
      onProgress?.(size, total);
      if (prefixBytes && size >= prefixBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const mime = response.headers.get("content-type") || "";
  return { url: response.url, mime, size, blob: onChunk ? undefined : new Blob(parts, { type: mime }) };
}

export function mediaReader(readFromPage) {
  if (!readFromPage) return fetchFile;
  const originalOrigins = new Set();
  return async (url, options) => {
    const { signal, onChunk } = options;
    const origin = new URL(url).origin;
    let pageError;
    let wroteChunk = false;
    const request = onChunk ? { ...options, onChunk: chunk => {
      wroteChunk = true;
      return onChunk(chunk);
    } } : options;
    if (originalOrigins.has(origin)) {
      try {
        return await readFromPage(url, request);
      } catch (error) {
        signal?.throwIfAborted();
        if (wroteChunk) throw error;
        pageError = error;
      }
    }
    try {
      return await fetchFile(url, request);
    } catch (error) {
      if (wroteChunk || error.status !== 403) throw error;
      try {
        if (pageError) throw pageError;
        const result = await readFromPage(url, request);
        originalOrigins.add(origin);
        return result;
      } catch (retryError) {
        if (wroteChunk || retryError.sourceGone) throw retryError;
        signal?.throwIfAborted();
        throw new Error(`${error.message} 從原網頁重試也失敗。${retryError.status === 403 ? "" : ` ${retryError.message}`}`,
          { cause: retryError });
      }
    }
  };
}

export async function loadPlaylist(url, signal, read = fetchFile) {
  const { blob, url: base } = await read(url, { byteLimit: 2 * 1024 * 1024, signal });
  return parsePlaylist(await blob.text(), base);
}

export function downloadableVariants(playlist) {
  return playlist.variants?.filter(variant => !variant.separateTracks) || [];
}

export function segmentFormat(signature) {
  if (signature.length < 8) return "";
  if (signature[0] === 0x47) return "ts";
  const box = String.fromCharCode(...signature.subarray(4, 8));
  return ["ftyp", "styp", "sidx", "moof", "moov", "emsg", "prft"].includes(box) ? "mp4" : "";
}

export async function probeSegmentFormat(url, signal, read = fetchFile) {
  const { blob } = await read(url, { signal, prefixBytes: 8 });
  return segmentFormat(new Uint8Array(await blob.arrayBuffer()));
}

async function readSegment(url, read, options, reset) {
  const { signal } = options;
  for (let attempt = 0; ; attempt++) {
    try {
      return await read(url, options);
    } catch (error) {
      signal?.throwIfAborted();
      const transient = error.retryable || error.name === "TypeError" ||
        [429, 500, 502, 503, 504].includes(error.cause?.status ?? error.status);
      if (!transient || attempt >= 2) throw error;
      await reset();
      await new Promise(resolve => setTimeout(resolve, 750 * 2 ** attempt));
      signal?.throwIfAborted();
    }
  }
}

export async function assembleStream(playlist, { signal, write, rewind, onProgress, onTransfer, read = fetchFile }) {
  const urls = playlist.init ? [playlist.init, ...playlist.segments] : playlist.segments;
  let offset = 0;
  let format;
  for (const [index, url] of urls.entries()) {
    const signature = new Uint8Array(8);
    let length = 0;
    let written = 0;
    let reported = 0;
    let detected;
    async function onChunk(chunk) {
      if (length < signature.length) {
        const sample = chunk.subarray(0, signature.length - length);
        signature.set(sample, length);
        length += sample.length;
        if (length === signature.length) {
          detected = segmentFormat(signature);
          if (!detected || (format && format !== detected)) {
            throw new Error("伺服器傳回的影片分段格式不支援。");
          }
          if (detected === "mp4" && !playlist.init) throw new Error("fMP4 播放清單缺少初始化分段。");
        }
      }
      await write(chunk);
      written += chunk.length;
    }
    function reportBytes(received, total) {
      const partial = total > 0 ? Math.min(1, received / total) : 0;
      onTransfer?.(received - reported, (index + partial) / urls.length);
      reported = received;
    }
    await readSegment(url, read, { signal, onChunk, onProgress: reportBytes }, async () => {
      if (written) await rewind(offset);
      written = 0;
      length = 0;
      reported = 0;
      detected = undefined;
    });
    if (length < signature.length) throw new Error("伺服器傳回的影片分段不完整。");
    format = detected;
    offset += written;
    onProgress(index + 1, urls.length);
  }
  return format;
}
