/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * DEEPGRAM STT PROVIDER
 */

import { createClient, LiveTranscriptionEvents } from '@deepgram/sdk'
import { EventEmitter } from 'events'
import type { STTProvider, STTConfig } from '../../types/index.js'

export class DeepgramSTTProvider extends EventEmitter implements STTProvider {
  private deepgramLive: any
  private config: STTConfig
  private isConnected: boolean = false
  private deepgramClient: any

  constructor(config: STTConfig) {
    super()
    this.config = config
    this.deepgramClient = createClient(this.config.apiKey)
  }

  initialize(config: STTConfig): void {
    this.config = { ...this.config, ...config }
    
    if (!this.config.apiKey) {
      console.error('[DEEPGRAM_STT] ❌ API key is missing!')
      this.emit('error', new Error('Deepgram API key is required'))
      return
    }
    
    console.log('[DEEPGRAM_STT] 🔌 Initializing with config:', {
      model: this.config.model || 'nova-2',
      sampleRate: this.config.sampleRate,
      encoding: this.config.encoding,
      apiKey: this.config.apiKey.substring(0, 10) + '...',
    })
    
    try {
      const deepgram = createClient(this.config.apiKey)
      
      console.log('[DEEPGRAM_STT] 📡 Creating live connection...')
      
      this.deepgramLive = deepgram.listen.live({
        model: this.config.model || 'nova-2',
        smart_format: false, // Disabled - was dropping context when formatting numbers
        interim_results: true,
        language: this.config.language || 'en-US',
        encoding: this.config.encoding === 'mulaw' ? 'mulaw' : 'linear16',
        sample_rate: this.config.sampleRate,
        endpointing: 500, // ms of silence to detect end of speech
        punctuate: true,
        utterance_end_ms: 1000,
        channels: 1,
        multichannel: false,
      })
      
      console.log('[DEEPGRAM_STT] 📡 Live connection object created, waiting for events...')
    } catch (error: any) {
      console.error('[DEEPGRAM_STT] ❌ Failed to create client:', error.message)
      console.error('[DEEPGRAM_STT] ❌ Error stack:', error.stack)
      this.emit('error', error)
      return
    }

    this.deepgramLive.on(LiveTranscriptionEvents.Open, () => {
      console.log('[DEEPGRAM_STT] ✅ Connection opened')
      this.isConnected = true
      this.emit('open')
    })

    this.deepgramLive.on(LiveTranscriptionEvents.Close, () => {
      console.log('[DEEPGRAM_STT] ❌ Connection closed')
      this.isConnected = false
      this.emit('close')
    })

    this.deepgramLive.on(LiveTranscriptionEvents.Error, (error: any) => {
      console.error('[DEEPGRAM_STT] ❌ ERROR:', JSON.stringify(error, null, 2))
      this.isConnected = false
      this.emit('error', error)
    })

    this.deepgramLive.on(LiveTranscriptionEvents.Metadata, (metadata: any) => {
      console.log('[DEEPGRAM_STT] 📊 Metadata:', metadata)
    })

    this.deepgramLive.on(LiveTranscriptionEvents.Warning, (warning: any) => {
      console.warn('[DEEPGRAM_STT] ⚠️ Warning:', warning)
    })

    // Add timeout check
    setTimeout(() => {
      if (!this.isConnected) {
        console.error('[DEEPGRAM_STT] ❌ Connection timeout! WebSocket never opened.')
        this.emit('error', new Error('Deepgram connection timeout'))
      }
    }, 5000)

    this.deepgramLive.on(LiveTranscriptionEvents.Transcript, (data: any) => {
      const result = data.channel?.alternatives?.[0]
      
      if (!result || !result.transcript) return

      if (data.is_final && data.speech_final) {
        console.log(`[DEEPGRAM_STT] Final: "${result.transcript}"`)
        this.emit('transcript', {
          text: result.transcript,
          isFinal: true,
          confidence: result.confidence,
        })
      } else if (result.transcript) {
        this.emit('interim', {
          text: result.transcript,
          isFinal: false,
        })
      }
    })
  }

  sendAudio(buffer: Buffer): void {
    if (!this.isConnected) {
      console.warn('[DEEPGRAM_STT] Not connected, buffering audio...')
      return
    }
    
    try {
      this.deepgramLive.send(buffer)
    } catch (error) {
      console.error('[DEEPGRAM_STT] Failed to send audio:', error)
      this.emit('error', error)
    }
  }

  close(): void {
    if (this.deepgramLive) {
      console.log('[DEEPGRAM_STT] Closing connection')
      this.deepgramLive.finish()
      this.isConnected = false
    }
  }
}
