import { httpUrl } from "./media.js";

// Keep only referrers actually sent by a page, by document and destination.
const references = new Map();
const RULE_ID = 1;
let redirectRequest;

export function observeReferrer({ documentId, tabId, method, initiator, url, requestHeaders }) {
  if (!documentId || tabId < 0 || method !== "GET") return;
  const origin = httpUrl(url)?.origin;
  const referrer = httpUrl(requestHeaders?.find(header => header.name.toLowerCase() === "referer")?.value);
  if (!origin || !referrer || referrer.origin !== initiator) return;
  const key = `${documentId} ${origin}`;
  references.delete(key);
  references.set(key, { documentId, origin, referrer: referrer.href });
  if (references.size > 384) references.delete(references.keys().next().value);
}

export function documentReferences(documentId) {
  return [...references.values()].filter(entry => entry.documentId === documentId)
    .map(({ origin, referrer }) => [origin, referrer]);
}

export function referenceFor(documentId, url) {
  return references.get(`${documentId} ${httpUrl(url)?.origin}`)?.referrer;
}

export function clearDownloadReferrer() {
  redirectRequest = undefined;
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RULE_ID] });
}

export function observeDownloadRedirect(details) {
  if (!redirectRequest || details.tabId !== -1 ||
      details.initiator !== `chrome-extension://${chrome.runtime.id}` ||
      details.url !== redirectRequest.url || ![301, 302, 303, 307, 308].includes(details.statusCode)) return;
  const location = details.responseHeaders?.find(header => header.name.toLowerCase() === "location")?.value;
  redirectRequest.target = httpUrl(location, details.url)?.href;
}

export async function downloadRedirect(url) {
  if (redirectRequest?.url !== url) return null;
  for (let attempt = 0; attempt < 3 && !redirectRequest?.target; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return redirectRequest?.target || null;
}

export async function setDownloadReferrer(url, referrer) {
  const target = httpUrl(url);
  const source = httpUrl(referrer);
  if (!target || !source || (source.protocol === "https:" && target.protocol === "http:")) return false;
  const escaped = target.href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [RULE_ID],
    addRules: [{
      id: RULE_ID,
      priority: 1,
      condition: {
        regexFilter: `^${escaped}$`,
        isUrlFilterCaseSensitive: true,
        initiatorDomains: [chrome.runtime.id],
        requestMethods: ["get"],
        resourceTypes: ["xmlhttprequest"]
      },
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "referer", operation: "set", value: source.href }]
      }
    }]
  });
  redirectRequest = { url: target.href };
  return true;
}
