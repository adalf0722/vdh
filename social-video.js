import { httpUrl, mediaItem } from "./media.js";

export function socialVideoTarget(value) {
  const url = httpUrl(value);
  if (url?.protocol !== "https:") return null;
  const host = url.hostname.replace(/^www\./, "");
  const routes = {
    "tiktok.com": ["TikTok", /^\/@[^/]+\/video\/(\d+)\/?$/],
    "douyin.com": ["抖音", /^\/video\/(\d+)\/?$/],
    "instagram.com": ["Instagram", /^\/(?:[^/]+\/)?reels?\/([\w-]+)\/?$/],
    "facebook.com": ["Facebook", /^\/reel\/(\d+)\/?$/],
    "m.facebook.com": ["Facebook", /^\/reel\/(\d+)\/?$/]
  };
  const [platform, pattern] = Object.hasOwn(routes, host) ? routes[host] : [];
  const id = pattern?.exec(url.pathname)?.[1];
  return id ? { platform, id, key: `${platform}:${id}` } : null;
}

// Chrome injects this function on the post page. Match the URL's ID before using player data.
export function readSocialVideo({ platform, id }) {
  if (platform === "抖音") {
    if (![`/video/${id}`, `/video/${id}/`].includes(location.pathname)) return null;
    const players = [...document.querySelectorAll('[data-e2e="player-container"] video')].filter(video =>
      video.currentSrc.startsWith("https:") && video.videoWidth > 0 && !video.mediaKeys);
    if (players.length !== 1) return null;
    const [video] = players;
    return {
      title: document.title.replace(/\s*-\s*抖音$/, ""), poster: video.poster, duration: video.duration,
      entries: [{ urls: [video.currentSrc], width: video.videoWidth, height: video.videoHeight }]
    };
  }

  if (platform === "TikTok") {
    const script = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
    const post = JSON.parse(script?.textContent || "{}").__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
    if (String(post?.id) !== id || !post.video) return null;
    const video = post.video;
    const entries = (video.bitrateInfo || []).filter(track => track.Format === "mp4").map(track => ({
      urls: track.PlayAddr?.UrlList, width: track.PlayAddr?.Width, height: track.PlayAddr?.Height,
      fps: track.BitrateFPS, bandwidth: track.Bitrate, size: track.PlayAddr?.DataSize
    }));
    return {
      title: post.desc, poster: video.cover, duration: video.duration,
      entries: entries.length ? entries : [{
        urls: [video.playAddr], width: video.width, height: video.height, bandwidth: video.bitrate, size: video.size
      }]
    };
  }

  const instagram = platform === "Instagram";
  const marker = instagram ? '"video_versions"' : '"videoDeliveryLegacyFields"';
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    const json = script.textContent;
    if (json.length > 2_000_000 || !json.includes(marker) || !json.includes(id)) continue;
    let payload;
    try { payload = JSON.parse(json); } catch { continue; }
    const pending = [payload];
    while (pending.length) {
      const node = pending.pop();
      if (instagram && node.code === id && node.video_versions?.length) {
        if (/<ContentProtection\b/i.test(node.video_dash_manifest || "")) return null;
        const [video] = node.video_versions;
        return {
          title: node.caption?.text, poster: node.display_uri,
          entries: [{ urls: node.video_versions.map(version => version.url), width: video.width, height: video.height }]
        };
      }
      if (!instagram && String(node.id) === id && node.videoDeliveryLegacyFields) {
        const drm = typeof node.drm_info === "string" ? JSON.parse(node.drm_info) : node.drm_info;
        if (node.is_live_streaming || drm?.graph_api_video_license_uri ||
            Object.values(drm?.video_license_uri_map || {}).some(Boolean)) return null;
        const { browser_native_hd_url: hd, browser_native_sd_url: sd } = node.videoDeliveryLegacyFields;
        return {
          poster: node.thumbnailImage?.uri, duration: node.length_in_second,
          entries: [{ urls: [hd], quality: "HD" }, { urls: [sd], quality: "SD" }]
        };
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") pending.push(value);
      }
    }
  }
  return null;
}

export function socialMedia(target, post, documentId) {
  const hosts = target.platform === "TikTok" ?
    /^(?:v\d+[\w-]*\.tiktok\.com|[\w.-]+\.tiktokcdn(?:-us)?\.com)$/ :
    target.platform === "抖音" ? /\.(?:zjcdn\.com|douyinvod\.com)$/ : /\.(?:fbcdn\.net|cdninstagram\.com)$/;
  const unique = new Map();
  for (const entry of post?.entries || []) {
    const url = (entry.urls || []).map(value => httpUrl(value)).find(candidate =>
      candidate?.protocol === "https:" && hosts.test(candidate.hostname) &&
      !["bytestart", "byteend", "range"].some(key => candidate.searchParams.has(key)));
    const item = mediaItem(url?.href, "video/mp4");
    if (!item || unique.has(item.url)) continue;
    unique.set(item.url, {
      ...item, label: "", socialKey: target.key, documentId,
      title: typeof post.title === "string" && post.title.trim() ? post.title : `${target.platform} ${target.id}`,
      duration: Number(post.duration) || 0,
      poster: httpUrl(post.poster)?.href, quality: entry.quality,
      width: Number(entry.width) || 0, height: Number(entry.height) || 0, fps: Number(entry.fps) || 0,
      bandwidth: Number(entry.bandwidth) || 0, size: Number(entry.size) || 0
    });
  }
  return [...unique.values()].sort((a, b) => Math.min(b.width, b.height) - Math.min(a.width, a.height) ||
    b.bandwidth - a.bandwidth).slice(0, 16);
}
