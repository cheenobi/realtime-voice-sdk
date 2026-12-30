/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * AUDIO CONVERSION UTILITIES
 */

/**
 * μ-law to 16-bit PCM conversion
 * Twilio sends μ-law, Deepgram can accept either but PCM is more universal
 */
export function mulawToPCM(mulawBuffer: Buffer): Buffer {
  const pcmBuffer = Buffer.alloc(mulawBuffer.length * 2)
  
  for (let i = 0; i < mulawBuffer.length; i++) {
    const mulaw = mulawBuffer[i]
    const pcm = mulawDecode(mulaw)
    pcmBuffer.writeInt16LE(pcm, i * 2)
  }
  
  return pcmBuffer
}

/**
 * 16-bit PCM to μ-law conversion
 * For sending audio back to Twilio
 */
export function pcmToMulaw(pcmBuffer: Buffer): Buffer {
  const mulawBuffer = Buffer.alloc(pcmBuffer.length / 2)
  
  for (let i = 0; i < mulawBuffer.length; i++) {
    const pcm = pcmBuffer.readInt16LE(i * 2)
    const mulaw = mulawEncode(pcm)
    mulawBuffer[i] = mulaw
  }
  
  return mulawBuffer
}

/**
 * μ-law decode table
 */
const MULAW_DECODE_TABLE = new Int16Array(256)

// Initialize decode table
for (let i = 0; i < 256; i++) {
  const mulaw = ~i
  const sign = (mulaw & 0x80) ? -1 : 1
  const exponent = (mulaw >> 4) & 0x07
  const mantissa = mulaw & 0x0F
  
  let sample = (mantissa << 3) + 0x84
  sample <<= exponent
  sample = (sample - 0x84) * sign
  
  MULAW_DECODE_TABLE[i] = sample
}

function mulawDecode(mulaw: number): number {
  return MULAW_DECODE_TABLE[mulaw]
}

/**
 * μ-law encode
 */
function mulawEncode(pcm: number): number {
  const BIAS = 0x84
  const CLIP = 32635
  
  let sign = (pcm < 0) ? 0x80 : 0x00
  if (sign) pcm = -pcm
  if (pcm > CLIP) pcm = CLIP
  
  pcm += BIAS
  
  let exponent = 7
  for (let exp = 0x4000; exp > 0; exp >>= 1) {
    if (pcm < exp) exponent--
    else break
  }
  
  const mantissa = (pcm >> (exponent + 3)) & 0x0F
  const mulaw = ~(sign | (exponent << 4) | mantissa)
  
  return mulaw & 0xFF
}

/**
 * Base64 encode/decode for WebSocket transport
 */
export function audioToBase64(buffer: Buffer): string {
  return buffer.toString('base64')
}

export function base64ToAudio(base64: string): Buffer {
  return Buffer.from(base64, 'base64')
}
