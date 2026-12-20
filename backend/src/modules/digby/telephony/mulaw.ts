/**
 * SUP-7 telephony — audio plumbing for the phone network, in plain
 * TypeScript (the backend image has no ffmpeg and the stack adds no codec
 * dependency):
 *
 *   G.711 μ-law  ⇄ 16-bit linear PCM (ITU-T G.711, the bias-0x84 form both
 *                 Twilio Media Streams and Telnyx PCMU carry: 8 kHz, mono,
 *                 one byte per sample, 160 bytes per 20 ms frame);
 *   resampling   any PCM rate → 8 kHz (a box-filter low-pass, then linear
 *                 interpolation — telephone bandwidth needs nothing finer) and
 *                 8 kHz → 16 kHz for the speech-to-text seat;
 *   WAV          read a PCM16 WAV the TTS seat returns (mono or stereo, any
 *                 rate) and write one for the STT seat.
 *
 * Pure.
 */

const BIAS = 0x84;
const CLIP = 32635;

/** One 16-bit sample → one μ-law byte. */
export function linearToMulaw(sample: number): number {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** One μ-law byte → one 16-bit sample. */
export function mulawToLinear(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -magnitude : magnitude;
}

const DECODE_TABLE = Int16Array.from({ length: 256 }, (_, i) => mulawToLinear(i));

export function decodeMulaw(buf: Buffer): Int16Array {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = DECODE_TABLE[buf[i]];
  return out;
}

export function encodeMulaw(pcm: Int16Array): Buffer {
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = linearToMulaw(pcm[i]);
  return out;
}

/** Root-mean-square level of a PCM block (0 for an empty block). */
export function rms(pcm: Int16Array): number {
  if (!pcm.length) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / pcm.length);
}

/** Resample PCM16 mono from `fromRate` to `toRate`. Downsampling low-passes first (box filter over the ratio). */
export function resamplePcm(pcm: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || !pcm.length) return pcm.slice();
  let src: Int16Array | Float32Array = pcm;
  if (toRate < fromRate) {
    const win = Math.max(1, Math.round(fromRate / toRate));
    const filtered = new Float32Array(pcm.length);
    let acc = 0;
    for (let i = 0; i < pcm.length; i++) {
      acc += pcm[i];
      if (i >= win) acc -= pcm[i - win];
      filtered[i] = acc / Math.min(i + 1, win);
    }
    src = filtered;
  }
  const outLen = Math.max(1, Math.floor((pcm.length * toRate) / fromRate));
  const out = new Int16Array(outLen);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, src.length - 1);
    const frac = pos - i0;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(src[i0] * (1 - frac) + src[i1] * frac)));
  }
  return out;
}

export interface PcmAudio { pcm: Int16Array; sampleRate: number }

/** Read a PCM16 WAV (RIFF/WAVE, fmt 1 or WAVE_FORMAT_EXTENSIBLE, any rate, mono or stereo → mono). Null when it is not one. */
export function parseWav(buf: Buffer): PcmAudio | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt || (fmt.format !== 1 && fmt.format !== 0xfffe) || fmt.bits !== 16 || fmt.channels < 1) return null;
      // Streaming WAVs may carry 0 / 0xffffffff as the data size: read to the end.
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      const frames = Math.floor(size / (2 * fmt.channels));
      const pcm = new Int16Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++) sum += buf.readInt16LE(body + (i * fmt.channels + c) * 2);
        pcm[i] = Math.round(sum / fmt.channels);
      }
      return { pcm, sampleRate: fmt.rate };
    }
    off = body + size + (size % 2);
  }
  return null;
}

/** Write a mono PCM16 WAV. */
export function buildWav(pcm: Int16Array, sampleRate: number): Buffer {
  const data = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) data.writeInt16LE(pcm[i], i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** TTS output (a PCM16 WAV) → 8 kHz μ-law, or null when the bytes are not a WAV this can read. */
export function wavToMulaw8k(wav: Buffer): Buffer | null {
  const audio = parseWav(wav);
  if (!audio) return null;
  return encodeMulaw(resamplePcm(audio.pcm, audio.sampleRate, 8_000));
}

/** Caller audio (8 kHz μ-law) → a 16 kHz PCM16 WAV for the speech-to-text seat. */
export function mulawToWav16k(mulaw: Buffer): Buffer {
  return buildWav(resamplePcm(decodeMulaw(mulaw), 8_000, 16_000), 16_000);
}
