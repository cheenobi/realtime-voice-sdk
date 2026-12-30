/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * ELEVENLABS TTS PROVIDER (HTTP Streaming)
 */

import { EventEmitter } from 'events'
import type { TTSProvider, TTSConfig } from '../../types/index.js'

export class ElevenLabsTTSProvider extends EventEmitter implements TTSProvider {
  private config: TTSConfig
  private apiKey: string

  constructor(config: TTSConfig) {
    super()
    this.config = config
    this.apiKey = config.apiKey || process.env.ELEVENLABS_API_KEY || ''
  }

  async *synthesize(text: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    console.log(`[ELEVENLABS_TTS] 🎙️ Streaming TTS: "${text.substring(0, 50)}..."`)
    console.log(`[ELEVENLABS_TTS] 📦 Model: ${this.config.model || 'eleven_v3'}`)
    console.log(`[ELEVENLABS_TTS] 🎤 Voice: ${this.config.voiceId}`)
    console.log(`[ELEVENLABS_TTS] 🔥 HTTP STREAMING MODE`)

    const targetSampleRate = this.config.sampleRate || 48000
    const encoding = this.config.encoding || 'linear16'

    // For Twilio (8kHz), request ulaw_8000. For browser WebRTC, keep PCM on
    // the broadly available 16kHz format. ElevenLabs gates pcm_44100 behind
    // paid tiers, and that made the public landing demo fail with a 403.
    let outputFormat: string
    if (targetSampleRate === 8000 && encoding === 'mulaw') {
      outputFormat = 'ulaw_8000'
    } else if (targetSampleRate === 48000) {
      outputFormat = process.env.ELEVENLABS_WEBRTC_OUTPUT_FORMAT || 'pcm_16000'
    } else {
      outputFormat = 'pcm_16000'
    }

    console.log(`[ELEVENLABS_TTS] 🎯 Target format: ${targetSampleRate}Hz ${encoding} (requesting ${outputFormat})`)

    // Use HTTP streaming endpoint (works with eleven_v3 + sound effects)
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${this.config.voiceId}/stream?model_id=${this.config.model || 'eleven_v3'}&output_format=${outputFormat}`
    
    console.log(`[ELEVENLABS_TTS] 📡 Fetching: ${url}`)

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          text: text,
          model_id: this.config.model || 'eleven_v3',
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            style: 0.5,
            use_speaker_boost: false
          }
        }),
        signal: signal
      })

      if (!response.ok) {
        const errorText = await response.text()
        throw new Error(`ElevenLabs API error: ${response.status} - ${errorText}`)
      }

      if (!response.body) {
        throw new Error('No response body')
      }

      console.log(`[ELEVENLABS_TTS] ✅ Stream started, reading chunks...`)

      // Stream the response chunks with buffering to avoid tiny chunks
      const reader = response.body.getReader()
      let chunkCount = 0
      let audioBuffer = Buffer.alloc(0)
      // μ-law 8kHz is 8KB/sec. 4096B buffers about 512ms before Twilio hears
      // anything. Keep this lower so phone callers hear the first audio faster.
      const MIN_CHUNK_SIZE = Math.min(Number(process.env.ELEVENLABS_TTS_CHUNK_BYTES || 400), 800)

      try {
        while (true) {
          const { done, value } = await reader.read()

          if (done) {
            console.log(`[ELEVENLABS_TTS] 🏁 Stream complete`)
            // Flush remaining buffer
            if (audioBuffer.length > 0) {
              chunkCount++
              console.log(`[ELEVENLABS_TTS] 🔊 Final chunk ${chunkCount}: ${audioBuffer.length}B`)
              this.emit('audio_chunk', audioBuffer)
              yield audioBuffer
            }
            break
          }

          if (value && value.length > 0) {
            // Append to buffer
            audioBuffer = Buffer.concat([audioBuffer, Buffer.from(value)])

            // Send chunks when we have enough data
            while (audioBuffer.length >= MIN_CHUNK_SIZE) {
              const playChunk = audioBuffer.subarray(0, MIN_CHUNK_SIZE)
              audioBuffer = audioBuffer.subarray(MIN_CHUNK_SIZE)
              
              chunkCount++
              console.log(`[ELEVENLABS_TTS] 🔊 Audio chunk ${chunkCount}: ${playChunk.length}B`)
              this.emit('audio_chunk', playChunk)
              yield playChunk
            }
          }
        }

        console.log(`[ELEVENLABS_TTS] ✅ All chunks delivered (${chunkCount} total)`)
        this.emit('audio_end')

      } finally {
        reader.releaseLock()
      }

    } catch (err: any) {
      if (err.name === 'AbortError') {
        console.log(`[ELEVENLABS_TTS] 🛑 Stream aborted`)
      } else {
        console.error('[ELEVENLABS_TTS] ❌ Error:', err.message)
      }
      this.emit('error', err)
      throw err
    }
  }
}
