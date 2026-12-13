import {
  BlobSource,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MPEG_TS,
  MP4,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  WEBM,
  WebMOutputFormat
} from "./vendor/mediabunny-1.66.7.min.mjs";

async function remux(specs, format, writeAt, signal) {
  const inputs = specs.map(spec => new Input({ source: new BlobSource(spec.file), formats: [spec.format] }));
  const output = new Output({
    format,
    target: new StreamTarget(new WritableStream({
      write({ data, position }) {
        signal.throwIfAborted();
        return writeAt(data, position);
      }
    }), { chunked: true })
  });
  let copies = [];
  try {
    const tracks = [];
    for (const [index, input] of inputs.entries()) {
      const type = specs[index].type;
      const available = await input.getTracks();
      if (type) {
        const track = available.find(candidate => type === "video" ? candidate.isVideoTrack() : candidate.isAudioTrack());
        if (!track) throw new Error(type === "video" ? "來源缺少影片軌。" : "來源缺少音訊軌。");
        tracks.push(track);
      } else {
        tracks.push(...available);
      }
    }
    if (!tracks.some(track => track.isVideoTrack())) throw new Error("來源未包含可封裝的影片軌。");
    const sources = [];
    for (const track of tracks) {
      signal.throwIfAborted();
      const codec = await track.getCodec();
      const decoderConfig = await track.getDecoderConfig?.();
      const isVideo = track.isVideoTrack();
      if (!format.getSupportedCodecs().includes(codec) || !decoderConfig || (!isVideo && !track.isAudioTrack())) {
        throw new Error("來源的影音編碼與所選檔案格式不相容。");
      }
      const languageCode = await track.getLanguageCode();
      const metadata = /^[a-z]{3}$/.test(languageCode) ? { languageCode } : {};
      const source = isVideo ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
      if (isVideo) output.addVideoTrack(source, metadata);
      else output.addAudioTrack(source, metadata);
      sources.push({ track, source, decoderConfig });
    }
    const origin = Math.min(...await Promise.all(tracks.map(track => track.getFirstTimestamp())));
    if (!Number.isFinite(origin)) throw new Error("影片時間戳記無效。");
    await output.start();
    copies = sources.map(async ({ track, source, decoderConfig }) => {
      let first = true;
      for await (const packet of new EncodedPacketSink(track).packets()) {
        signal.throwIfAborted();
        await source.add(packet.clone({ timestamp: packet.timestamp - origin }), first ? { decoderConfig } : undefined);
        first = false;
      }
      if (first) throw new Error("影音軌未包含可封裝的資料。");
      source.close();
    });
    await Promise.all(copies);
    signal.throwIfAborted();
    await output.finalize();
  } catch (error) {
    for (const input of inputs) input.dispose();
    await output.cancel().catch(() => {});
    await Promise.allSettled(copies);
    throw error;
  } finally {
    for (const input of inputs) if (!input.disposed) input.dispose();
  }
}

export function remuxTransportStream(file, writeAt, signal, { fastStart = false } = {}) {
  return remux([{ file, format: MPEG_TS }], new Mp4OutputFormat({ fastStart }), writeAt, signal);
}

export function remuxSeparateTracks(video, audio, container, writeAt, signal) {
  const isWebM = container === "webm";
  const format = isWebM ? WEBM : MP4;
  return remux([{ file: video, format, type: "video" }, { file: audio, format, type: "audio" }],
    isWebM ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: false }), writeAt, signal);
}
