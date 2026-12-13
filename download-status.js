export const JOBS_KEY = "downloadJobs";

export function jobIsActive(job) {
  return ["queued", "running", "saving"].includes(job?.state);
}

export function extensionOwnsNativeDownload(file) {
  return file?.byExtensionId === chrome.runtime.id &&
    !file.url.startsWith(`blob:${chrome.runtime.getURL("")}`);
}

export async function listNativeDownloads() {
  return (await chrome.downloads.search({ state: "in_progress" })).filter(extensionOwnsNativeDownload);
}
