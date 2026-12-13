const videoExtensions = new Set(["mp4", "webm", "m4v", "mov", "ogv", "mkv", "avi", "mpeg", "mpg", "wmv", "flv", "3gp"]);
const formatsByMime = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/ogg": "ogv",
  "video/x-matroska": "mkv",
  "video/x-m4v": "m4v",
  "video/x-msvideo": "avi",
  "video/x-ms-wmv": "wmv",
  "video/x-flv": "flv",
  "video/mpeg": "mpeg",
  "video/3gpp": "3gp"
};
const hlsTypes = new Set(["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl"]);

export function httpUrl(value, base) {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      url.hash = "";
      return url;
    }
  } catch {
    return null;
  }
  return null;
}

export function mediaItem(value, mimeType = "", fromVideo = false) {
  const url = httpUrl(value);
  if (!url || url.href.length > 4096) return null;

  let leaf = url.pathname.split("/").pop();
  try {
    leaf = decodeURIComponent(leaf);
  } catch {
    // Keep the encoded name if the server sent malformed encoding.
  }
  const extension = leaf.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  const mime = mimeType.split(";")[0].trim().toLowerCase();
  const isHls = hlsTypes.has(mime) || extension === "m3u8";
  if (["m4s", "ts", "cmfv", "cmfa", "mpd"].includes(extension) ||
      mime === "video/mp2t" || /^(text\/html|image\/|application\/dash\+xml)/.test(mime)) return null;

  const format = isHls ? "m3u8" : formatsByMime[mime] ||
    (videoExtensions.has(extension) ? extension : null);
  if (!format && !fromVideo && !mime.startsWith("video/")) return null;
  return {
    url: url.href,
    host: url.hostname,
    label: leaf && (extension || leaf.length < 55) ? leaf.slice(0, 120) : "",
    format: format || "",
    kind: isHls ? "hls" : "file"
  };
}

export function downloadName(item, pageTitle, format = item.format, customName = "") {
  const ownName = item.label && item.label.includes(".") && item.kind === "file";
  let base = ownName ? item.label.replace(/\.[a-z0-9]+$/i, "") :
    pageTitle || item.label || "影片";
  if (customName) {
    base = format && customName.toLowerCase().endsWith(`.${format}`) ?
      customName.slice(0, -(format.length + 1)) : customName;
  }
  const name = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .slice(0, 120).trim().replace(/[. ]+$/, "") || "影片";
  const safeName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `_${name}` : name;
  return format ? `${safeName}.${format}` : safeName;
}
