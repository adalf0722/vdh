import { httpUrl, mediaItem } from "./media.js";

const bridgeName = "com.video_collector.youtube";
const resolved = new Map();

export function resolveYouTubeWithBridge(videoId) {
  const hit = resolved.get(videoId);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const promise = chrome.runtime.sendNativeMessage(bridgeName, { videoId }).then(result => {
    if (!result?.ok) throw new Error("本機橋接程式無法讀取可用畫質。");
    return result;
  }).catch(error => {
    resolved.delete(videoId);
    throw error;
  });
  resolved.set(videoId, { expires: Date.now() + 2 * 60_000, promise });
  if (resolved.size > 8) resolved.delete(resolved.keys().next().value);
  return promise;
}

export function youtubePlaybackId(value) {
  const url = httpUrl(value);
  if (!url || !["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)) return "";
  const id = url.pathname === "/watch" ? url.searchParams.get("v") : url.pathname.match(/^\/shorts\/([^/]+)\/?$/)?.[1];
  return /^[A-Za-z0-9_-]{11}$/.test(id || "") ? id : "";
}

export function isYouTubeMediaRequest(value) {
  const url = httpUrl(value);
  return url?.hostname.endsWith(".googlevideo.com") &&
    (url.pathname === "/videoplayback" || url.pathname.startsWith("/videoplayback/"));
}

export async function downloadYouTubeTrack(url, { signal, onChunk, onProgress }) {
  const chunkSize = 10 * 1024 * 1024;
  let total = 0;
  let offset = 0;
  do {
    const end = total ? Math.min(total, offset + chunkSize) - 1 : chunkSize - 1;
    let bytes;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(url, {
          credentials: "omit",
          headers: { Range: `bytes=${offset}-${end}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)])
        });
        const [, first, last, length] = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/) || [];
        const trackSize = Number(length);
        const size = Number(last) - offset + 1;
        if (response.status !== 206 || !Number.isSafeInteger(trackSize) || trackSize <= offset ||
            Number(first) !== offset || Number(last) !== Math.min(end, trackSize - 1) ||
            (total && total !== trackSize) || Number(response.headers.get("content-length")) !== size) {
          await response.body?.cancel().catch(() => {});
          if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
          if (!offset) return null;
          throw new Error(`HTTP ${response.status}：無法繼續讀取影片分段。`);
        }
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength !== size) throw new Error("收到的分段長度不完整。");
        total = trackSize;
        bytes = new Uint8Array(buffer);
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (attempt === 2) {
          if (!offset) return null;
          throw error;
        }
      }
    }
    signal.throwIfAborted();
    await onChunk(bytes);
    offset += bytes.byteLength;
    onProgress(offset, total);
  } while (offset < total);
  return { size: offset };
}

export function readYouTubePlayer(videoId) {
  const playerSelector = location.pathname.startsWith("/shorts/") ?
    "#shorts-player, ytd-reel-video-renderer .html5-video-player" : "#movie_player";
  let response;
  for (const player of document.querySelectorAll(playerSelector)) {
    const current = player.getPlayerResponse?.();
    if (current?.videoDetails?.videoId === videoId) {
      response = current;
      break;
    }
  }
  if (!response && window.ytInitialPlayerResponse?.videoDetails?.videoId === videoId) {
    response = window.ytInitialPlayerResponse;
  }
  if (!response || response.playabilityStatus?.status !== "OK" || response.videoDetails.isPrivate ||
      response.videoDetails.isLive || response.playabilityStatus?.drmFamilies?.length ||
      response.streamingData?.licenseInfos?.length) return {};
  const streaming = response.streamingData;
  function sources(entries) {
    return (entries || []).slice(0, 120)
      .filter(format => typeof format.url === "string" && !format.drmFamilies?.length)
      .map(format => ({
        url: format.url, mime: format.mimeType, width: format.width, height: format.height, fps: format.fps,
        bitrate: format.averageBitrate || format.bitrate, size: format.contentLength,
        defaultAudio: Boolean(format.audioTrack?.audioIsDefault)
      }));
  }
  return {
    title: response.videoDetails.title,
    duration: Number(response.videoDetails.lengthSeconds),
    poster: response.videoDetails.thumbnail?.thumbnails?.at(-1)?.url,
    hls: streaming?.hlsManifestUrl,
    sabr: Boolean(streaming?.serverAbrStreamingUrl),
    formats: sources(streaming?.formats),
    adaptive: sources(streaming?.adaptiveFormats)
  };
}

function fullMediaUrl(value) {
  const url = httpUrl(value);
  return url?.protocol === "https:" && isYouTubeMediaRequest(url.href) &&
    !["range", "sq", "ump", "sabr"].some(key => url.searchParams.has(key)) ? url : null;
}

function container(entry, type) {
  return typeof entry.mime === "string" ? entry.mime.match(new RegExp(`^${type}/(mp4|webm)(?:;|$)`))?.[1] : undefined;
}

function describe(entry, format) {
  const url = fullMediaUrl(entry.url);
  if (!url || !format) return null;
  return {
    url: url.href, host: url.hostname, format, label: "",
    width: Number(entry.width) || 0, height: Number(entry.height) || 0, fps: Number(entry.fps) || 0,
    bandwidth: Number(entry.bitrate) || 0, size: Number(entry.size) || 0
  };
}

export function youtubeMedia(player, videoId, documentId) {
  const videos = [];
  for (const format of player?.formats || []) {
    const item = describe(format, container(format, "video"));
    if (item) videos.push({ ...item, kind: "file" });
  }
  const audio = new Map();
  for (const entry of player?.adaptive || []) {
    const track = describe(entry, container(entry, "audio"));
    if (!track) continue;
    const previous = audio.get(track.format);
    const priority = Number(entry.defaultAudio) - Number(previous?.defaultAudio ?? false);
    if (!previous || priority > 0 || (!priority && track.bandwidth > previous.bandwidth)) {
      audio.set(track.format, { ...track, defaultAudio: entry.defaultAudio });
    }
  }
  for (const entry of player?.adaptive || []) {
    const track = describe(entry, container(entry, "video"));
    const sound = track && audio.get(track.format);
    if (!sound) continue;
    videos.push({ ...track, audioUrl: sound.url, kind: "adaptive",
      bandwidth: track.bandwidth && sound.bandwidth ? track.bandwidth + sound.bandwidth : 0,
      size: track.size && sound.size ? track.size + sound.size : 0 });
  }
  const hls = httpUrl(player?.hls);
  if (hls?.hostname === "manifest.googlevideo.com") {
    const item = mediaItem(hls.href, "application/vnd.apple.mpegurl");
    if (item) videos.push(item);
  }
  videos.sort((a, b) => b.height - a.height || Number(b.format === "mp4") - Number(a.format === "mp4") ||
    b.fps - a.fps || b.bandwidth - a.bandwidth);
  return videos.slice(0, 46).map(item => ({
    ...item, youtubeId: videoId, documentId, title: player.title,
    duration: player.duration, poster: player.poster
  }));
}
