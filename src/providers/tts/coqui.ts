/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * COQUI XTTS TTS PROVIDER
 * 
 * Self-hosted, high-quality TTS with 8kHz μ-law output for Twilio
 */

import { EventEmitter } from 'events'
import type { TTSProvider, TTSConfig } from '../../types/index.js'
import { pcmToMulaw } from '../../utils/audio.js'
import fetch from 'node-fetch'

export class CoquiTTSProvider extends EventEmitter implements TTSProvider {
  private config: TTSConfig
  private apiUrl: string

  constructor(config: TTSConfig) {
    super()
    this.config = config
    this.apiUrl = config.apiKey || process.env.COQUI_TTS_URL || 'http://coqui:5002'
  }

  async *synthesize(text: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    console.log(`[COQUI_TTS] 🎙️ Synthesizing: "${text.substring(0, 50)}..."`)

    try {
      // Our custom Coqui server accepts speaker_wav as a file path on the server
      const speakerWavPath = '/app/speaker.wav'
      
      // Build URL with query parameters (simpler than multipart form-data)
      const url = new URL(`${this.apiUrl}/api/tts`)
      url.searchParams.set('text', text)
      url.searchParams.set('speaker_wav', speakerWavPath)
      url.searchParams.set('language', 'en')
      
      console.log(`[COQUI_TTS] 📤 Requesting: ${url}`)
      
      const startTime = Date.now()
      const response = await fetch(url.toString(), {
        method: 'GET',
        signal, // Pass abort signal
      })

      if (!response.ok) {
        const errorText = await response.text()
        console.error(`[COQUI_TTS] ❌ Server error: ${errorText}`)
        throw new Error(`Coqui TTS error: ${response.status} ${response.statusText}`)
      }

      // Get the audio buffer
      const arrayBuffer = await response.arrayBuffer()
      const wavBuffer = Buffer.from(arrayBuffer)
      const latency = Date.now() - startTime

      console.log(`[COQUI_TTS] ✅ Received ${wavBuffer.length} bytes in ${latency}ms`)

      // Parse WAV header to get format info
      // Standard WAV header is 44 bytes
      const pcmData = wavBuffer.subarray(44)

      // Coqui XTTS outputs 24000Hz 16-bit mono PCM
      // Downsample to target rate and convert if needed
      const targetSampleRate = this.config.sampleRate || 16000
      const encoding = this.config.encoding || 'linear16'
      
      const downsampledPCM = this.downsamplePCM(pcmData, 24000, targetSampleRate)
      
      let finalAudio: Buffer
      if (encoding === 'mulaw') {
        finalAudio = pcmToMulaw(downsampledPCM)
        console.log(`[COQUI_TTS] 📤 Sending ${finalAudio.length} bytes of μ-law audio`)
      } else {
        finalAudio = downsampledPCM
        console.log(`[COQUI_TTS] 📤 Sending ${finalAudio.length} bytes of ${targetSampleRate}Hz PCM audio`)
      }

      // Emit event for session handler
      this.emit('audio_chunk', finalAudio)
      this.emit('audio_end')
      
      // Yield for async generator
      yield finalAudio
    } catch (error: any) {
      console.error('[COQUI_TTS] ❌ Error:', error.message)
      console.error('[COQUI_TTS] Stack:', error.stack)
      this.emit('error', error)
      throw error
    }
  }

  private downsamplePCM(pcm: Buffer, fromRate: number, toRate: number): Buffer {
    // Simple linear interpolation downsampling
    const ratio = fromRate / toRate
    const samples = pcm.length / 2 // 16-bit = 2 bytes per sample
    const newSamples = Math.floor(samples / ratio)
    const output = Buffer.alloc(newSamples * 2)

    for (let i = 0; i < newSamples; i++) {
      const srcIndex = Math.floor(i * ratio) * 2
      if (srcIndex < pcm.length - 1) {
        const sample = pcm.readInt16LE(srcIndex)
        output.writeInt16LE(sample, i * 2)
      }
    }

    return output
  }
}
