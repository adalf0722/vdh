const directoryName = "pending-video-downloads";
const lockName = file => `${directoryName}:${file}`;

export async function removeAbandonedDownloads(directory) {
  const root = directory || await (await navigator.storage.getDirectory()).getDirectoryHandle(directoryName);
  for await (const [name, entry] of root.entries()) {
    if (entry.kind !== "file") continue;
    await navigator.locks.request(lockName(name), { ifAvailable: true }, async lock => {
      if (lock) await root.removeEntry(name).catch(() => {});
    });
  }
}

export async function withDownloadFile(download) {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(directoryName, { create: true });
  await removeAbandonedDownloads(root);
  const name = crypto.randomUUID();
  return navigator.locks.request(lockName(name), async () => {
    let writer;
    try {
      const handle = await root.getFileHandle(name, { create: true });
      writer = await handle.createWritable();
      return await download({
        write: bytes => writer.write(bytes),
        writeAt: (data, position) => writer.write({ type: "write", position, data }),
        async rewind(position) {
          await writer.truncate(position);
          await writer.seek(position);
        },
        async finish(mime) {
          await writer.close();
          writer = null;
          const file = await handle.getFile();
          return file.slice(0, file.size, mime);
        }
      });
    } finally {
      if (writer) await writer.abort().catch(() => {});
      await root.removeEntry(name).catch(() => {});
    }
  });
}
