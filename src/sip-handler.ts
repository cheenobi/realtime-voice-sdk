/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * TWILIO SIP TRUNKING HANDLER (EXPERIMENTAL)
 *
 * This is a test implementation for HD voice using SIP Trunking
 * instead of MediaStream. Runs in parallel with existing MediaStream.
 */

import { WebSocket } from 'ws'
import { RealtimeSession } from './session.js'
import type { RealtimeSessionConfig } from './types/index.js'
import { audioToBase64, base64ToAudio } from './utils/audio.js'

export class SIPTrunkingHandler {
  private session: RealtimeSession | null = null
  private callSid: string | null = null
  private ws: WebSocket

  constructor(ws: WebSocket) {
    this.ws = ws
    console.log('[SIP_TRUNK] 🚀 New SIP Trunking connection (EXPERIMENTAL HD)')
  }

  async handleMessage(message: string): Promise<void> {
    try {
      const data = JSON.parse(message)

      switch (data.event) {
        case 'start':
          await this.handleStart(data)
          break

        case 'media':
          this.handleMedia(data)
          break

        case 'stop':
          this.handleStop()
          break

        default:
          console.log(`[SIP_TRUNK] Unknown event: ${data.event}`)
      }
    } catch (error: any) {
      console.error('[SIP_TRUNK] Error processing message:', error.message)
    }
  }

  private async handleStart(data: any): Promise<void> {
    this.callSid = data.start.callSid
    const streamSid = data.start.streamSid

    if (!this.callSid || !streamSid) {
      console.error('[SIP_TRUNK] ❌ Missing callSid or streamSid')
      return
    }

    console.log(`[SIP_TRUNK] 📞 Call started: ${this.callSid}`)
    console.log(`[SIP_TRUNK] 🎙️ Stream: ${streamSid}`)

    const agentConfig = data.start?.config || {}

    // 🔥 SIP TRUNKING CONFIG - HD AUDIO!
    const config: RealtimeSessionConfig = {
      sessionId: this.callSid,
      agentId: data.start?.agentId || 'sip-test-agent',
      sttProvider: (agentConfig.sttProvider || 'deepgram') as 'deepgram' | 'openai-whisper',
      llmProvider: 'xai',
      ttsProvider: (agentConfig.ttsProvider || 'openai') as 'openai' | 'elevenlabs' | 'coqui',
      voiceId: agentConfig.ttsVoice || agentConfig.voiceId || 'nova',
      systemPrompt: agentConfig.systemPrompt || 'You are a helpful AI assistant.',
      temperature: agentConfig.temperature || 0.7,
      // NO firstMessage - greeting generated dynamically by outreach agent via [GENERATE_GREETING]

      // 🔥 HD AUDIO SETTINGS FOR SIP TRUNKING
      sampleRate: 16000, // 16kHz HD audio!
      encoding: 'linear16', // Lossless PCM (no mulaw compression)

      // Additional settings
      sttModel: agentConfig.sttModel,
      sttLanguage: agentConfig.sttLanguage,
      ttsModel: agentConfig.ttsModel || 'tts-1-hd',
      ttsSpeed: agentConfig.ttsSpeed || 1.05,
      vadEnabled: agentConfig.vadEnabled,
      endpointingMs: agentConfig.endpointingMs,
      removeFillerWords: agentConfig.removeFillerWords
    }

    console.log(`[SIP_TRUNK] ✅ Config: 16kHz linear16 PCM (HD)`)
    console.log(`[SIP_TRUNK] 🎤 STT: ${config.sttProvider}`)
    console.log(`[SIP_TRUNK] 🔊 TTS: ${config.ttsProvider} (${config.voiceId})`)

    this.session = new RealtimeSession(config)

    // Forward audio chunks to SIP trunk
    this.session.on('audio_chunk', (chunk: Buffer) => {
      const base64Audio = audioToBase64(chunk)

      console.log(`[SIP_TRUNK] 🔊 Sending ${chunk.length} bytes (16kHz linear16)`)

      try {
        if (this.ws.readyState === this.ws.OPEN) {
          this.ws.send(
            JSON.stringify({
              event: 'media',
              streamSid,
              media: {
                track: 'outbound',
                payload: base64Audio
              }
            })
          )
        }
      } catch (err: any) {
        console.error(`[SIP_TRUNK] ❌ Failed to send audio:`, err.message)
      }
    })

    // Start the session
    await this.session.start()
  }

  private handleMedia(data: any): void {
    if (this.session && data.media.payload) {
      const audioBuffer = base64ToAudio(data.media.payload)
      this.session.handleIncomingAudio(audioBuffer)
    }
  }

  private handleStop(): void {
    console.log(`[SIP_TRUNK] 📴 Call ended: ${this.callSid}`)
    if (this.session) {
      this.session.close()
      this.session = null
    }
  }

  close(): void {
    console.log('[SIP_TRUNK] 🔌 Connection closed')
    if (this.session) {
      this.session.close()
      this.session = null
    }
  }
}
