/**
 * G.711 μ-law (PCMU) encode/decode plus 8 kHz ↔ 16 kHz resampling.
 * Used to bridge telephony media (Twilio / Telnyx) to Grok STT (PCM16 16 kHz)
 * and back, without pulling in a native codec.
 */

const BIAS = 0x84;
const CLIP = 32635;

export function mulawByteToPcm16(mulaw: number): number {
  const u = ~mulaw & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + BIAS) << exponent;
  sample -= BIAS;
  return sign ? -sample : sample;
}

export function pcm16ToMulawByte(sample: number): number {
  let sign = 0;
  if (sample < 0) {
    sign = 0x80;
    sample = -sample;
  }
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    /* find MSB */
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function mulawToPcm16(mulaw: Buffer): Buffer {
  const out = Buffer.alloc(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) {
    out.writeInt16LE(mulawByteToPcm16(mulaw[i]!), i * 2);
  }
  return out;
}

export function pcm16ToMulaw(pcm: Buffer): Buffer {
  const samples = pcm.length >> 1;
  const out = Buffer.alloc(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = pcm16ToMulawByte(pcm.readInt16LE(i * 2));
  }
  return out;
}

/** Linear upsample 8 kHz PCM16 → 16 kHz PCM16 (duplicate each sample). */
export function upsample8kTo16k(pcm8k: Buffer): Buffer {
  const samples = pcm8k.length >> 1;
  const out = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i++) {
    const s = pcm8k.readInt16LE(i * 2);
    out.writeInt16LE(s, i * 4);
    out.writeInt16LE(s, i * 4 + 2);
  }
  return out;
}

/** Linear downsample 16 kHz PCM16 → 8 kHz PCM16 (average pairs). */
export function downsample16kTo8k(pcm16k: Buffer): Buffer {
  const pairs = pcm16k.length >> 2;
  const out = Buffer.alloc(pairs * 2);
  for (let i = 0; i < pairs; i++) {
    const a = pcm16k.readInt16LE(i * 4);
    const b = pcm16k.readInt16LE(i * 4 + 2);
    out.writeInt16LE((a + b) >> 1, i * 2);
  }
  return out;
}

export function mulaw8kToPcm16k(mulaw: Buffer): Buffer {
  return upsample8kTo16k(mulawToPcm16(mulaw));
}

export function pcm16kToMulaw8k(pcm16k: Buffer): Buffer {
  return pcm16ToMulaw(downsample16kTo8k(pcm16k));
}
