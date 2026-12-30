/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * OPENAI TTS PROVIDER
 */

import { EventEmitter } from 'events'
import type { TTSProvider, TTSConfig } from '../../types/index.js'
import { pcmToMulaw } from '../../utils/audio.js'

const OPENAI_TTS_MAX_INPUT_CHARS = 3900

function splitTextForTTS(text: string, maxChars = OPENAI_TTS_MAX_INPUT_CHARS): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []
  if (normalized.length <= maxChars) return [normalized]

  const segments: string[] = []
  let remaining = normalized

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars)
    const splitAt = Math.max(
      window.lastIndexOf('\n\n'),
      window.lastIndexOf('\n'),
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('; '),
      window.lastIndexOf(', '),
      window.lastIndexOf(' ')
    )
    const cut = splitAt > Math.floor(maxChars * 0.55) ? splitAt + 1 : maxChars
    const chunk = remaining.slice(0, cut).trim()
    if (chunk) segments.push(chunk)
    remaining = remaining.slice(cut).trim()
  }

  if (remaining) segments.push(remaining)
  return segments
}



export class OpenAITTSProvider extends EventEmitter implements TTSProvider {
  private config: TTSConfig
  private apiKey: string

  constructor(config: TTSConfig) {
    super()
    this.config = config
    this.apiKey = config.apiKey || process.env.OPENAI_API_KEY || ''
  }

  async *synthesize(text: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    const segments = splitTextForTTS(text)
    console.log(`[OPENAI_TTS] 🎙️ Streaming TTS: "${text.substring(0, 50)}..."`)

    if (segments.length > 1) {
      console.log(
        `[OPENAI_TTS] ✂️ Split long TTS input (${text.length} chars) into ${segments.length} OpenAI-safe segment(s)`
      )
    }

    try {
      for (let index = 0; index < segments.length; index++) {
        if (signal?.aborted) {
          console.log(`[OPENAI_TTS] 🛑 Stream aborted before segment ${index + 1}`)
          throw new DOMException('Aborted', 'AbortError')
        }

        for await (const chunk of this.synthesizeSegment(segments[index], signal, index + 1, segments.length)) {
          yield chunk
        }
      }

      this.emit('audio_end')
    } catch (error: any) {
      console.error('[OPENAI_TTS] Error:', error.message)
      this.emit('error', error)
      throw error
    }
  }

  private async *synthesizeSegment(
    text: string,
    signal: AbortSignal | undefined,
    segmentNumber: number,
    totalSegments: number
  ): AsyncGenerator<Buffer> {
    // 🔥 HD AUDIO: Request 16kHz PCM directly from OpenAI for SIP trunking
    const targetSampleRate = this.config.sampleRate || 16000
    const encoding = this.config.encoding || 'linear16'

    console.log(`[OPENAI_TTS] 🎯 Target format: ${targetSampleRate}Hz ${encoding}`)

    // Request the correct format directly from OpenAI
    let responseFormat = 'pcm' // Default to PCM
    if (targetSampleRate === 16000 && encoding === 'linear16') {
      // For HD SIP trunking, we want 16kHz PCM
      responseFormat = 'pcm' // OpenAI will give us 24kHz, we'll downsample
    }

    const model = this.config.model || 'tts-1-hd'
    const voice = this.config.voiceId || 'nova'

    console.log(
      `[OPENAI_TTS] 🧩 Model: ${model}, voice: ${voice}, segment ${segmentNumber}/${totalSegments} (${text.length} chars)`
    )

    const response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        voice,
        input: text,
        response_format: responseFormat, // Request appropriate format
        speed: this.config.speed || 1.0, // Natural speech pacing
      }),
      signal, // Pass abort signal to fetch
    })

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '')
      throw new Error(
        `OpenAI TTS API error: ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`
      )
    }

    if (!response.body) {
      throw new Error('No response body from OpenAI TTS')
    }

    // 🔥 STREAM THE RESPONSE AS IT ARRIVES
    const reader = response.body.getReader()
    let pcmBuffer = Buffer.alloc(0) // Accumulate PCM data
    const CHUNK_SIZE = 1920 * 2 // 80ms of 24kHz 16-bit audio (3840 bytes) - converts to 640 bytes @ 8kHz
    let totalReceived = 0

    console.log(`[OPENAI_TTS] 📡 Streaming audio in 80ms chunks...`)

    while (true) {
      // Check if aborted
      if (signal?.aborted) {
        console.log(`[OPENAI_TTS] 🛑 Stream aborted`)
        reader.cancel()
        throw new DOMException('Aborted', 'AbortError')
      }

      const { done, value } = await reader.read()

      if (done) {
        // Process any remaining buffer
        if (pcmBuffer.length > 0) {
          const mulawChunk = this.downsampleAndConvert(pcmBuffer)
          this.emit('audio_chunk', mulawChunk)
          yield mulawChunk
        }
        break
      }

      // Accumulate PCM data
      pcmBuffer = Buffer.concat([pcmBuffer, Buffer.from(value)])
      totalReceived += value.length

      // Process and send chunks as we receive enough data
      while (pcmBuffer.length >= CHUNK_SIZE) {
        // Check if aborted before processing chunk
        if (signal?.aborted) {
          console.log(`[OPENAI_TTS] 🛑 Stream aborted during chunk processing`)
          reader.cancel()
          throw new DOMException('Aborted', 'AbortError')
        }

        const chunk = pcmBuffer.subarray(0, CHUNK_SIZE)
        pcmBuffer = pcmBuffer.subarray(CHUNK_SIZE)

        // Downsample and convert to μ-law
        const mulawChunk = this.downsampleAndConvert(chunk)

        this.emit('audio_chunk', mulawChunk)
        yield mulawChunk
      }
    }

    console.log(`[OPENAI_TTS] ✅ Segment ${segmentNumber}/${totalSegments} complete (${totalReceived} bytes total)`)
  }




  private downsampleAndConvert(pcm24k: Buffer): Buffer {
    // Get target sample rate and encoding from config
    const targetSampleRate = this.config.sampleRate || 16000 // Default to 16kHz HD
    const encoding = this.config.encoding || 'linear16' // Default to lossless

    if (targetSampleRate === 24000) {
      // No downsampling needed! Just convert encoding if needed
      if (encoding === 'mulaw') {
        return pcmToMulaw(pcm24k)
      }
      return pcm24k // Return as-is (24kHz 16-bit PCM)
    }

    // 🚀 FAST DOWNSAMPLING: Simple linear interpolation for low latency
    const samples24k = pcm24k.length / 2 // 16-bit samples
    const ratio = 24000 / targetSampleRate // 3.0 for 8kHz
    const samplesTarget = Math.floor(samples24k / ratio)
    const pcmTarget = Buffer.alloc(samplesTarget * 2)
    
    // Simple and FAST linear interpolation
    for (let i = 0; i < samplesTarget; i++) {
      const srcPos = i * ratio
      const srcIdx = Math.floor(srcPos)
      
      if (srcIdx < samples24k - 1) {
        // Linear interpolation between two samples
        const sample1 = pcm24k.readInt16LE(srcIdx * 2)
        const sample2 = pcm24k.readInt16LE((srcIdx + 1) * 2)
        const frac = srcPos - srcIdx
        const interpolated = Math.round(sample1 + (sample2 - sample1) * frac)
        pcmTarget.writeInt16LE(interpolated, i * 2)
      } else {
        // Last sample
        const sample = pcm24k.readInt16LE(srcIdx * 2)
        pcmTarget.writeInt16LE(sample, i * 2)
      }
    }

    // Convert to μ-law if needed, otherwise return lossless PCM
    if (encoding === 'mulaw') {
      return pcmToMulaw(pcmTarget)
    }

    return pcmTarget // Return lossless 16-bit PCM
  }
}
