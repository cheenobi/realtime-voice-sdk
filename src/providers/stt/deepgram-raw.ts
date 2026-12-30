/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * RAW DEEPGRAM STT PROVIDER (BUN COMPATIBLE)
 * 
 * Bypasses @deepgram/sdk and uses raw WebSocket
 */

import WebSocket from 'ws'
import { EventEmitter } from 'events'
import type { STTProvider, STTConfig } from '../../types/index.js'

export class DeepgramRawSTTProvider extends EventEmitter implements STTProvider {
  private ws: WebSocket | null = null
  private config: STTConfig
  private isConnected: boolean = false
  private keepAliveInterval: NodeJS.Timeout | null = null
  private lastTranscript: any = null // Track last transcript for UtteranceEnd
  private lastUtteranceEndTime: number = 0 // Deduplicate UtteranceEnd events
  private accumulatedText: string = '' // Accumulate final transcripts until Deepgram speech_final
  private pendingFinalFlushTimeout: NodeJS.Timeout | null = null

  constructor(config: STTConfig) {
    super()
    this.config = config
  }

  initialize(config: STTConfig): void {
    this.config = { ...this.config, ...config }
    
    if (!this.config.apiKey) {
      console.error('[DEEPGRAM_RAW] ❌ API key is missing!')
      this.emit('error', new Error('Deepgram API key is required'))
      return
    }
    
    console.log('[DEEPGRAM_RAW] 🔌 Connecting with raw WebSocket...')

    const endpointingMs = clampMs(this.config.endpointingMs, 180, 80, 2000)
    // Build Deepgram WebSocket URL with query parameters
    // Optimized for phone call quality (8kHz μ-law)
    const params = new URLSearchParams({
      model: this.config.model || 'nova-2-phonecall', // Phone call optimized model
      language: this.config.language || 'en-US',
      encoding: this.config.encoding || 'mulaw',
      sample_rate: this.config.sampleRate.toString(),
      channels: '1',
      // Keep Deepgram conservative. We intentionally do not use VAD events here:
      // Twilio + phone audio caused unreliable state changes when this was on.
      endpointing: String(endpointingMs),
      vad_events: 'false',
      smart_format: 'false', // No smart formatting
      interim_results: 'true', // Keep interim for interruption detection
      punctuate: 'false', // No auto punctuation
      // Keep native endpointing as the turn boundary. UtteranceEnd is not
      // required for Twilio phone calls and can be rejected by some Deepgram
      // model/feature combinations.
      utterances: 'false',
      profanity_filter: 'false', // Keep authentic conversation
      diarize: 'false', // Single speaker on phone
      filler_words: 'false', // Don't remove filler words
      suppress_background_noise: 'true', // Keep background noise filtering
    })
    
    console.log(`[DEEPGRAM_RAW] Using model: ${this.config.model || 'nova-2-phonecall'}, language: ${this.config.language || 'en-US'}`)
    console.log(`[DEEPGRAM_RAW] ⚡ LOW-LATENCY CONFIG: endpointing=${endpointingMs}ms, vad_events=false`)
    
    const url = `wss://api.deepgram.com/v1/listen?${params.toString()}`
    
    this.ws = new WebSocket(url, {
      headers: {
        'Authorization': `Token ${this.config.apiKey}`,
      },
    })
    
    this.ws.on('open', () => {
      console.log('[DEEPGRAM_RAW] ✅ Connected!')
      this.isConnected = true
      this.emit('open')
      
      // Start keep-alive (send every 5 seconds)
      this.keepAliveInterval = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'KeepAlive' }))
        }
      }, 5000)
    })
    
    this.ws.on('message', (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString())
        
        if (message.type === 'Results') {
          const transcript = message.channel?.alternatives?.[0]?.transcript
          const confidence = message.channel?.alternatives?.[0]?.confidence || 0
          const isFinal = message.is_final
          const speechFinal = message.speech_final || false
          
          // Filter out low-confidence transcripts (background noise)
          // Only process if confidence > 0.5 OR if it's a final result with real words
          if (transcript && transcript.trim()) {
            const hasRealWords = transcript.trim().length > 2 // At least 3 characters
            
            if (confidence >= 0.5 || (isFinal && hasRealWords)) {
              console.log(`[DEEPGRAM_RAW] 📝 "${transcript}" (conf: ${confidence.toFixed(2)}, is_final: ${isFinal}, speech_final: ${speechFinal})`)
              
              if (!isFinal) {
                this.lastTranscript = { text: transcript, isFinal, speechFinal, confidence }
                this.emit('interim', {
                  text: transcript,
                  confidence: confidence,
                })
                return
              }

              // Do not commit partial final segments. Deepgram can emit final=true
              // with speech_final=false in the middle of spelling phone numbers,
              // which caused the agent to answer after only the first 7 digits.
              if (!speechFinal) {
                this.accumulatedText = mergeFinalTranscript(this.accumulatedText, transcript)
                this.lastTranscript = { text: this.accumulatedText, isFinal, speechFinal, confidence }
                console.log(`[DEEPGRAM_RAW] 📦 Holding final segment until speech_final (${this.accumulatedText.length} chars): "${this.accumulatedText}"`)
                this.schedulePendingFinalFlush()
                return
              }

              const finalText = mergeFinalTranscript(this.accumulatedText, transcript)
              const transcriptData = {
                text: finalText,
                isFinal: true,
                speechFinal: true,
                confidence: confidence,
              }

              this.lastTranscript = transcriptData
              this.clearPendingFinalFlush()
              this.accumulatedText = ''
              console.log(`[DEEPGRAM_RAW] ✅ Emitting speech_final transcript: "${finalText}"`)
              this.emit('transcript', transcriptData)
            } else {
              console.log(`[DEEPGRAM_RAW] 🔇 Filtered: "${transcript}" (${confidence.toFixed(2)})`)
            }
          }
        } else if (message.type === 'UtteranceEnd') {
          // 🔥 DEDUPLICATE: Deepgram sometimes sends multiple UtteranceEnd events
          // Only process if it's been >500ms since last UtteranceEnd
          const now = Date.now()
          if (now - this.lastUtteranceEndTime < 500) {
            console.log(`[DEEPGRAM_RAW] 🎤 UtteranceEnd - DUPLICATE detected (${now - this.lastUtteranceEndTime}ms ago), skipping`)
            return
          }
          this.lastUtteranceEndTime = now
          
          // 🔥 FIX: Force speech_final when UtteranceEnd is received
          // Use the ACCUMULATED text (longest is_final transcript) instead of last partial
          if (this.accumulatedText && !this.lastTranscript?.speechFinal) {
            this.flushPendingFinal('UtteranceEnd')
          } else if (this.lastTranscript?.speechFinal) {
            console.log(`[DEEPGRAM_RAW] 🎤 UtteranceEnd - speech_final already set, skipping duplicate`)
          }
          this.emit('utterance_end')
        } else if (message.type === 'SpeechStarted') {
          // 🔥 INSTANT voice activity detection - fires IMMEDIATELY when user starts speaking
          console.log(`[DEEPGRAM_RAW] 🎤 SpeechStarted (VAD)`)
          this.emit('speech_started')
        } else if (message.type === 'Metadata') {
          console.log('[DEEPGRAM_RAW] 📊 Metadata:', message)
        }
      } catch (error) {
        console.error('[DEEPGRAM_RAW] Failed to parse message:', error)
      }
    })
    
    this.ws.on('close', (code, reason) => {
      console.log(`[DEEPGRAM_RAW] ❌ Connection closed (${code}): ${reason}`)
      this.flushPendingFinal('connection close')
      this.isConnected = false
      this.clearKeepAlive()
      this.emit('close')
    })
    
    this.ws.on('error', (error) => {
      console.error('[DEEPGRAM_RAW] ❌ Error:', error)
      this.isConnected = false
      this.emit('error', error)
    })
  }

  sendAudio(buffer: Buffer): void {
    if (!this.isConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn('[DEEPGRAM_RAW] Not connected, buffering audio...')
      return
    }
    
    try {
      this.ws.send(buffer)
    } catch (error) {
      console.error('[DEEPGRAM_RAW] Failed to send audio:', error)
      this.emit('error', error)
    }
  }

  close(): void {
    console.log('[DEEPGRAM_RAW] Closing connection')
    this.flushPendingFinal('provider close')
    this.clearKeepAlive()
    
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    
    this.isConnected = false
  }

  private clearKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval)
      this.keepAliveInterval = null
    }
  }

  private schedulePendingFinalFlush(): void {
    this.clearPendingFinalFlush()

    const fallbackMs = clampMs(this.config.endpointingMs, 450, 180, 1200)

    this.pendingFinalFlushTimeout = setTimeout(() => {
      this.flushPendingFinal(`is_final fallback ${fallbackMs}ms`)
    }, fallbackMs)
  }

  private clearPendingFinalFlush(): void {
    if (this.pendingFinalFlushTimeout) {
      clearTimeout(this.pendingFinalFlushTimeout)
      this.pendingFinalFlushTimeout = null
    }
  }

  private flushPendingFinal(reason: string): void {
    if (!this.accumulatedText || this.lastTranscript?.speechFinal) {
      this.clearPendingFinalFlush()
      return
    }

    const finalText = this.accumulatedText
    const transcriptData = {
      text: finalText,
      isFinal: true,
      speechFinal: true,
      confidence: this.lastTranscript?.confidence || 1.0,
    }

    this.lastTranscript = transcriptData
    this.accumulatedText = ''
    this.clearPendingFinalFlush()
    console.log(`[DEEPGRAM_RAW] ⚡ ${reason} - emitting held final transcript: "${finalText}"`)
    this.emit('transcript', transcriptData)
  }
}

function clampMs(value: number | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(Math.round(parsed), max))
}

function mergeFinalTranscript(previous: string, next: string): string {
  const prev = previous.trim()
  const incoming = next.trim()
  if (!prev) return incoming
  if (!incoming) return prev
  if (incoming.startsWith(prev)) return incoming
  if (prev.includes(incoming)) return prev
  return `${prev} ${incoming}`.replace(/\s+/g, ' ').trim()
}
