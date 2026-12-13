// The browser supplies the original document's referrer and cookie policy.
async function transferInFrame(command, id, url, byteLimit) {
  // This registry belongs to the extension's isolated world in this document.
  const transfers = globalThis.videoCollectorTransfers ??= new Map();
  function close() {
    const transfer = transfers.get(id);
    if (!transfer) return;
    transfers.delete(id);
    clearTimeout(transfer.timer);
    transfer.controller.abort();
  }

  if (command === "close") {
    close();
    return;
  }

  let transfer = transfers.get(id);
  if (command === "open") {
    transfer = { controller: new AbortController(), size: 0, byteLimit };
    transfers.set(id, transfer);
  }
  if (!transfer) return { unavailable: true };

  clearTimeout(transfer.timer);
  transfer.timer = setTimeout(close, 60_000);
  try {
    if (command === "open") {
      const { signal } = transfer.controller;
      const response = await fetch(url, { signal, credentials: "include" }).catch(error => {
        if (error.name !== "TypeError" || new URL(url).origin === location.origin) throw error;
        return fetch(url, { signal, credentials: "omit" });
      });
      if (!response.ok || response.status === 206 || !response.body) {
        close();
        return { status: response.status };
      }
      const total = Number(response.headers.get("content-length"));
      if (byteLimit !== null && total > byteLimit) {
        close();
        return { tooLarge: true };
      }
      transfer.reader = response.body.getReader();
      return { url: response.url, mime: response.headers.get("content-type") || "", total };
    }

    const encoded = [];
    let remaining = byteLimit ?? 1024 * 1024;
    while (remaining > 0) {
      if (!transfer.pending?.length) {
        const { done, value } = await transfer.reader.read();
        if (done) {
          close();
          return { encoded, done: true };
        }
        transfer.size += value.length;
        if (transfer.byteLimit !== null && transfer.size > transfer.byteLimit) {
          close();
          return { tooLarge: true };
        }
        transfer.pending = value;
      }
      const count = Math.min(remaining, transfer.pending.length, 16_384);
      encoded.push(btoa(String.fromCharCode(...transfer.pending.subarray(0, count))));
      transfer.pending = transfer.pending.subarray(count);
      remaining -= count;
    }
    return { encoded, done: false };
  } catch {
    close();
    return { unavailable: true };
  }
}

export class MediaHttpError extends Error {
  constructor(status, hostname) {
    super(`${hostname} 回應 HTTP ${status}，無法取得完整影片資料。`);
    this.status = status;
  }
}

export async function executePageTransfer({ tabId, documentId }, args) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func: transferInFrame,
    args
  });
  return result?.result ?? null;
}

export function originalPageReader(context, transfer = executePageTransfer) {
  return async (url, { byteLimit = null, prefixBytes, signal, onChunk, onProgress }) => {
    if (!context.documentId) throw new Error("找不到原播放器，請在原網頁重新播放後掃描。");
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const execute = (command, ...args) => transfer(context, [command, id, ...args]).catch(() => null);
    const close = () => { void execute("close"); };
    async function receive(command, ...args) {
      const data = await execute(command, ...args);
      signal?.throwIfAborted();
      if (!data || data.unavailable) {
        const error = new Error("無法從原播放器取得資料。請保持原網頁開啟，並確認影片仍可播放。");
        error.retryable = command === "pull";
        throw error;
      }
      if (data.tooLarge) throw new Error("已超過此下載的大小上限。");
      if (data.status) throw new MediaHttpError(data.status, new URL(url).hostname);
      return data;
    }

    signal?.addEventListener("abort", close, { once: true });
    try {
      const metadata = await receive("open", url, byteLimit);
      const chunks = [];
      let size = 0;
      let data;
      do {
        data = await receive("pull", null, prefixBytes ? prefixBytes - size : null);
        if (data.encoded.length) {
          const decoded = data.encoded.map(value => atob(value));
          const chunk = new Uint8Array(decoded.reduce((length, value) => length + value.length, 0));
          let offset = 0;
          for (const plain of decoded) {
            for (let i = 0; i < plain.length; i++) chunk[offset + i] = plain.charCodeAt(i);
            offset += plain.length;
          }
          if (onChunk) await onChunk(chunk);
          else chunks.push(chunk);
          size += chunk.length;
        }
        onProgress?.(size, metadata.total);
      } while (!data.done && (!prefixBytes || size < prefixBytes));
      return {
        url: metadata.url,
        mime: metadata.mime,
        size,
        blob: onChunk ? undefined : new Blob(chunks, { type: metadata.mime })
      };
    } finally {
      signal?.removeEventListener("abort", close);
      close();
    }
  };
}
