/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * REALTIME SESSION MANAGER
 */

import { EventEmitter } from 'events'
import type {
  RealtimeSessionConfig,
  ConversationMessage,
  STTProvider,
  LLMProvider,
  TTSProvider
} from './types/index.js'
import { DeepgramRawSTTProvider } from './providers/stt/deepgram-raw.js'
import { GrokLLMProvider } from './providers/llm/grok.js'
import { OpenAITTSProvider } from './providers/tts/openai.js'
import { ElevenLabsTTSProvider } from './providers/tts/elevenlabs.js'
import { CoquiTTSProvider } from './providers/tts/coqui.js'
import { TurnController } from './turn-engine/index.js'
import type { TurnRuntimeState } from './turn-engine/index.js'

enum ConversationState {
  IDLE = 'IDLE', // Waiting for user input
  LISTENING = 'LISTENING', // User is speaking
  THINKING = 'THINKING', // LLM is generating response
  SPEAKING = 'SPEAKING', // AI is speaking (TTS playing)
  INTERRUPTED = 'INTERRUPTED' // User interrupted AI
}

export class RealtimeSession extends EventEmitter {
  public config: RealtimeSessionConfig
  private stt: STTProvider
  private llm: LLMProvider
  private tts: TTSProvider
  private conversationHistory: ConversationMessage[] = []
  private state: ConversationState = ConversationState.IDLE
  private currentTTSController: AbortController | null = null
  private responseQueue: string[] = []
  private hasSpokenOnce: boolean = false // Track if AI has produced audio at least once
  private justInterrupted: boolean = false // Temporal guard for post-interrupt chunks
  private currentSpeechId: string | null = null // Track current speech for playback completion
  private turnController: TurnController
  private activeTurnId: string | null = null
  // Echo suppression removed for better responsiveness

  // Getter for conversation history
  public getConversationHistory(): ConversationMessage[] {
    return this.conversationHistory
  }

  constructor(config: RealtimeSessionConfig) {
    super()
    this.config = config
    this.turnController = new TurnController({ sessionId: config.sessionId })

    // Initialize STT provider
    this.stt = this.createSTTProvider()

    // Initialize LLM provider (skip for delegated providers)
    console.log(`[SESSION] LLM Provider: ${this.config.llmProvider}`)
    console.log(`[SESSION] Creating LLM provider for: ${this.config.llmProvider}`)
    this.llm = this.createLLMProvider()

    // Initialize TTS provider
    this.tts = this.createTTSProvider()

    // Wire up STT events
    this.stt.on('transcript', (data: any) => this.handleTranscript(data))
    this.stt.on('interim', (data: any) => {
      // Emit interim for debugging
      this.emit('interim_transcript', data.text)

      const decision = this.turnController.decide({
        type: 'interim_transcript',
        text: data.text,
        confidence: data.confidence
      })

      if (decision.decision === 'INTERRUPT_AGENT') {
        console.log(
          `[SESSION] 🛑 HVPR interrupt: "${data.text}" (conf: ${data.confidence?.toFixed?.(2) || 'n/a'}, reason: ${decision.reason})`
        )
        this.handleInterruption()
      }
    })

    // 🔥 VAD for instant interrupts AND state transitions
    this.stt.on('speech_started', () => {
      const decision = this.turnController.decide({ type: 'vad_start' })

      if (decision.decision === 'INTERRUPT_AGENT' && !this.justInterrupted) {
        // User started speaking while AI is speaking - INTERRUPT IMMEDIATELY!
        // But NOT if we just interrupted (prevents multiple rapid interrupts)
        console.log(`[SESSION] 🛑 HVPR VAD interrupt - stopping AI (${decision.reason})`)

        this.handleInterruption()
      } else if (this.state === ConversationState.IDLE && this.hasSpokenOnce) {
        // User started speaking while AI is idle - transition to LISTENING
        console.log(`[SESSION] 👂 User started speaking (VAD) - listening`)
        this.setState(ConversationState.LISTENING)
      } else if (this.justInterrupted) {
        console.log(`[SESSION] 🔇 Ignoring VAD - within temporal guard (justInterrupted=true)`)
      }
    })

    this.stt.on('error', (error: any) => {
      console.error('[SESSION] STT Error:', error)
      this.emit('error', `STT: ${error.message}`)
    })

    // Wire up TTS events
    this.tts.on('audio_chunk', (chunk: Buffer) => {
      // 🔒 FIRST LAYER: State check before re-emitting
      // Drop chunks if we're not actively speaking (interrupted, idle, etc.)
      // NOTE: We only check state, NOT justInterrupted flag (that's for VAD debouncing only)
      if (this.state === ConversationState.SPEAKING) {
        this.emit('audio_chunk', chunk)
      } else {
        console.log(`[SESSION] 🔇 Dropping chunk - state is ${this.state}`)
      }
    })
    this.tts.on('audio_end', () => {
      this.emit('audio_end')
    })
    this.tts.on('error', (error: any) => {
      console.error('[SESSION] TTS Error:', error)
      this.emit('error', `TTS: ${error.message}`)
    })

    console.log(`[SESSION] Created session ${config.sessionId}`)
  }

  private setState(newState: ConversationState): void {
    const oldState = this.state
    this.state = newState
    this.turnController.setState(this.toTurnRuntimeState(newState))
    console.log(`[SESSION] 🔄 State transition: ${oldState} → ${newState}`)
    this.emit('state_change', { from: oldState, to: newState })
  }

  private toTurnRuntimeState(state: ConversationState): TurnRuntimeState {
    switch (state) {
      case ConversationState.IDLE:
        return 'idle'
      case ConversationState.LISTENING:
        return 'listening'
      case ConversationState.THINKING:
        return 'thinking'
      case ConversationState.SPEAKING:
        return 'speaking'
      case ConversationState.INTERRUPTED:
        return 'interrupted'
    }
  }

  /**
   * Public API: Check if session is in SPEAKING state
   * NOTE: This no longer checks justInterrupted flag - that's only for VAD debouncing
   */
  public isSpeakable(): boolean {
    return this.state === ConversationState.SPEAKING
  }

  /**
   * Public API: Check if session is interrupted
   */
  public isInterrupted(): boolean {
    return this.state === ConversationState.INTERRUPTED || this.justInterrupted
  }

  private createSTTProvider(): STTProvider {
    switch (this.config.sttProvider) {
      case 'deepgram':
        const stt = new DeepgramRawSTTProvider({
          apiKey: process.env.DEEPGRAM_API_KEY || '',
          sampleRate: this.config.sampleRate || 8000,
          encoding: this.config.encoding || 'mulaw',
          language: this.config.sttLanguage || this.config.language || 'en-US',
          model: this.config.sttModel || 'nova-2-phonecall',
          endpointingMs: this.config.endpointingMs || 300
        })
        stt.initialize(stt['config']) // Initialize immediately
        return stt
      default:
        throw new Error(`Unknown STT provider: ${this.config.sttProvider}`)
    }
  }

  private createLLMProvider(): LLMProvider {
    switch (this.config.llmProvider) {
      case 'xai':
        return new GrokLLMProvider({
          apiKey: process.env.XAI_API_KEY || '',
          model: 'grok-4-1-fast-non-reasoning',
          temperature: this.config.temperature,
          maxTokens: this.config.maxTokens
        })
      default:
        throw new Error(`Unknown LLM provider: ${this.config.llmProvider}`)
    }
  }

  private createTTSProvider(): TTSProvider {
    switch (this.config.ttsProvider) {
      case 'coqui':
        return new CoquiTTSProvider({
          apiUrl: process.env.COQUI_TTS_URL || 'http://localhost:5002',
          voiceId: this.config.voiceId,
          sampleRate: this.config.sampleRate || 16000,
          encoding: this.config.encoding || 'linear16'
        })
      case 'openai':
        return new OpenAITTSProvider({
          apiKey: process.env.OPENAI_API_KEY || '',
          voiceId: this.config.voiceId,
          model: this.config.ttsModel || 'tts-1-hd',
          speed: this.config.ttsSpeed || 1.25, // 25% faster voice delivery
          sampleRate: this.config.sampleRate || 16000, // Default to 16kHz HD
          encoding: this.config.encoding || 'linear16' // Default to lossless
        })
      case 'elevenlabs':
        return new ElevenLabsTTSProvider({
          apiKey: process.env.ELEVENLABS_API_KEY || '',
          voiceId: this.config.voiceId,
          model: this.config.ttsModel || 'eleven_multilingual_v2',
          speed: this.config.ttsSpeed || 1.0,
          sampleRate: this.config.sampleRate || 8000,
          encoding: this.config.encoding || 'mulaw'
        })
      default:
        throw new Error(`Unknown TTS provider: ${this.config.ttsProvider}`)
    }
  }

  async start(): Promise<void> {
    console.log(`[SESSION] Starting session ${this.config.sessionId}`)
    this.setState(ConversationState.IDLE)

    // Wait briefly for Deepgram so interruption is available for the greeting.
    // Do not block the whole call indefinitely; phone calls feel broken if the
    // greeting waits on a slow STT socket.
    console.log(`[SESSION] ⏳ Waiting for Deepgram to connect...`)
    const deepgramReady = await new Promise<boolean>(resolve => {
      const waitMs = Number(process.env.DEEPGRAM_START_WAIT_MS || 250)
      let settled = false
      const finish = (ready: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ;(this.stt as any).removeListener('open', handler)
        resolve(ready)
      }
      const handler = () => {
        console.log(`[SESSION] ✅ Deepgram ready - can now play audio`)
        finish(true)
      }
      const timer = setTimeout(() => finish(false), waitMs)
      this.stt.on('open', handler)
    })
    if (!deepgramReady) {
      console.warn(`[SESSION] ⚠️ Deepgram not ready within startup window - starting greeting anyway`)
    }

    if (this.config.agentId === 'core:self') {
      // Core voice sessions use xAI inside Core after transcript routing.
      // Do not emit the outreach-only [GENERATE_GREETING] sentinel into Core;
      // it becomes a real user message.
      console.log(`[SESSION] Core session ready - listening for user speech`)
      this.setState(ConversationState.LISTENING)
      return
    }

    // Always generate greeting dynamically via outreach agent (no hardcoded firstMessage)
    console.log(`[SESSION] 🎤 Generating dynamic greeting via outreach agent...`)
    await this.generateGreeting()
  }

  private async generateGreeting(): Promise<void> {
    try {
      // Realtime service is a DUMB PIPE - just forward to outreach agent
      // Outreach agent will generate greeting based on inbound/outbound prompt + campaign context
      console.log('[SESSION] 🎤 Requesting greeting from outreach agent...')
      this.setState(ConversationState.THINKING)
      this.acquireTurnLock('greeting')

      // Emit special greeting request to outreach agent
      // Outreach will call handleTextResponse() with generated greeting
      this.emit('user_transcript', '[GENERATE_GREETING]')
    } catch (error: any) {
      console.error('[SESSION] Failed to request greeting:', error)
      this.emit('error', `Greeting: ${error.message}`)
    }
  }

  handleIncomingAudio(audioBuffer: Buffer): void {
    // Just send audio to STT - don't auto-transition to LISTENING
    // State transitions happen via VAD events (speech_started)
    this.stt.sendAudio(audioBuffer)
  }

  private async handleTranscript(data: any): Promise<void> {
    const transcript = data.text
    const isFinal = data.isFinal
    const speechFinal = data.speechFinal

    // Process on Deepgram finalization. Turn-end timing is controlled by the
    // session endpointing config so agents can be tuned for speed vs cutoff risk.
    if (!isFinal) {
      // Skip interim transcripts - they're for interruption detection only
      return
    }

    console.log(`[SESSION] ✅ User said: "${transcript}" (is_final: ${isFinal}, speech_final: ${speechFinal})`)

    // 🔥 CRITICAL: If AI is speaking and user speaks, this is an INTERRUPT!
    if (this.state === ConversationState.SPEAKING) {
      console.log(`[SESSION] 🛑 INTERRUPT DETECTED from transcript: "${transcript}" - stopping AI`)
      this.handleInterruption()
      // Process the transcript after interrupting
    }

    const decision = this.turnController.decide({
      type: 'final_transcript',
      text: transcript,
      confidence: data.confidence
    })

    if (decision.decision === 'QUEUE_USER_TURN') {
      console.log(`[SESSION] 📥 HVPR queued user turn: "${transcript}" (${decision.reason})`)
      return
    }

    if (decision.decision === 'IGNORE_NOISE') {
      console.log(`[SESSION] 🔇 HVPR ignored transcript: "${transcript}" (${decision.reason})`)
      return
    }

    this.commitUserTranscript(transcript)
  }

  private commitUserTranscript(transcript: string): void {
    const turnId = `user_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`

    if (!this.acquireTurnLock(turnId)) {
      this.turnController.speechQueue.enqueue(transcript, 'final_transcript')
      console.log(`[SESSION] 📥 Response lock held - queued user turn: "${transcript}"`)
      return
    }

    this.setState(ConversationState.THINKING)
    this.conversationHistory.push({ role: 'user', content: transcript })

    // Emit transcript to outreach agent for LLM processing
    // Outreach will call handleTextResponse() with the LLM's response
    this.emit('user_transcript', transcript)
  }

  private acquireTurnLock(turnId: string): boolean {
    const acquired = this.turnController.acquireResponse(turnId)
    if (acquired) {
      this.activeTurnId = turnId
      return true
    }

    console.log(
      `[SESSION] 🔒 Response lock already held by ${this.turnController.responseLock.currentOwner()}`
    )
    return false
  }

  private releaseTurnLock(): void {
    if (!this.activeTurnId) return

    const released = this.turnController.releaseResponse(this.activeTurnId)
    if (!released) this.turnController.responseLock.forceRelease()
    this.activeTurnId = null
  }

  private processNextQueuedUserTurn(): void {
    if (this.state !== ConversationState.IDLE && this.state !== ConversationState.LISTENING) return

    const nextTurn = this.turnController.speechQueue.dequeue()
    if (!nextTurn) return

    console.log(`[SESSION] 📤 HVPR processing queued user turn: "${nextTurn.text}"`)
    this.commitUserTranscript(nextTurn.text)
  }

  /**
   * Handle text response from outreach agent (after LLM processing)
   * This will synthesize speech and stream audio back to Twilio
   */
  public async handleTextResponse(text: string): Promise<void> {
    // If we're THINKING, this is the response we were waiting for - transition to processing
    if (this.state === ConversationState.THINKING) {
      console.log(`[SESSION] 💭 Received LLM response while THINKING - processing immediately`)
      await this.processTTS(text)
      return
    }

    // Queue if we're already speaking
    if (this.state === ConversationState.SPEAKING) {
      console.log(`[SESSION] Already speaking, queueing: "${text}"`)
      this.responseQueue.push(text)
      return
    }

    // Otherwise process immediately
    await this.processTTS(text)
  }

  public async handleTextResponseStream(textStream: AsyncIterable<string>): Promise<void> {
    let buffer = ''
    let hasStarted = false
    const minChars = Number(process.env.STREAMING_TTS_MIN_CHARS || 20)
    const maxWaitMs = Number(process.env.STREAMING_TTS_MAX_WAIT_MS || 120)
    const startedAt = Date.now()

    for await (const token of textStream) {
      buffer += token
      const hasNaturalBreak = /[.!?]\s$/.test(buffer)
      const waitedLongEnough = Date.now() - startedAt >= maxWaitMs

      if (!hasStarted && buffer.trim() && (buffer.length >= minChars || hasNaturalBreak || waitedLongEnough)) {
        hasStarted = true
        await this.handleTextResponse(buffer.trim())
        buffer = ''
      }
    }

    if (!buffer.trim()) return

    if (hasStarted && this.state === ConversationState.SPEAKING) {
      this.responseQueue.push(buffer.trim())
      return
    }

    await this.handleTextResponse(buffer.trim())
  }

  private async processTTS(text: string): Promise<void> {
    console.log(`[SESSION] 🤖 AI Response: "${text}"`)
    this.turnController.latency.mark('llm_response_received')

    // Create AbortController for this TTS request
    this.currentTTSController = new AbortController()

    // Generate unique ID for this speech to track playback completion
    const speechId = `speech_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    this.currentSpeechId = speechId

    // Calculate estimated duration from text length
    const words = text.trim().split(/\s+/).length
    const wordsPerSecond = 2.5 // Adjust based on TTS speed (1.05x speed ~= 2.5 wps)
    const estimatedDurationMs = Math.ceil((words / wordsPerSecond) * 1000)

    console.log(
      `[SESSION] 📊 Speech stats: ${words} words, estimated ${estimatedDurationMs}ms duration`
    )

    try {
      this.conversationHistory.push({ role: 'assistant', content: text })
      this.emit('assistant_response', text)

      // 🔥 CRITICAL: Transition to SPEAKING BEFORE starting TTS
      // This ensures the first chunk passes the isSpeakable() check
      this.setState(ConversationState.SPEAKING)
      this.hasSpokenOnce = true
      this.turnController.latency.mark('tts_stream_started')

      // Stream TTS with AbortController - pass signal to TTS provider
      for await (const chunk of this.tts.synthesize(text, this.currentTTSController.signal)) {
        // Check if we were interrupted
        if (this.state === ConversationState.INTERRUPTED) {
          console.log(`[SESSION] 🛑 TTS interrupted - stopping playback`)
          this.emit('playback_interrupted')
          // 🔥 Clear temporal guard immediately when breaking from TTS loop
          this.justInterrupted = false
          console.log(`[SESSION] ✅ Temporal guard cleared after interrupt`)
          break
        }

        // Chunks are automatically emitted via TTS provider events
      }

      console.log(`[SESSION] ✅ TTS stream completed - emitting end marker`)

      // 🔥 CRITICAL: Emit a mark event to track when Twilio finishes playing
      this.emit('send_mark', speechId)

      // 🔥 WAIT FOR PLAYBACK COMPLETION: Use Twilio mark event with fallback timeout
      if (this.state === ConversationState.SPEAKING) {
        console.log(`[SESSION] ⏳ Awaiting playback completion (mark: ${speechId})`)

        await new Promise<void>(resolve => {
          let resolved = false
          const finish = (reason: string) => {
            if (resolved) return
            resolved = true
            this.removeListener('playback_mark_received', markHandler)
            clearTimeout(fallbackTimer)
            console.log(`[SESSION] ✅ Playback complete (${reason}: ${speechId})`)
            resolve()
          }

          // Listen for Twilio's mark event (playback complete)
          const markHandler = (receivedMarkId: string) => {
            if (receivedMarkId === speechId) {
              finish('mark received')
            }
          }

          // WebRTC browser sessions do not send Twilio mark events. Without a
          // fallback, the session can stay SPEAKING forever and queue the final
          // TaskMaster completion instead of playing it.
          const fallbackMs = Math.min(Math.max(estimatedDurationMs + 1200, 1800), 30000)
          const fallbackTimer = setTimeout(() => finish(`fallback timeout ${fallbackMs}ms`), fallbackMs)

          this.once('playback_mark_received', markHandler)
        })

        this.turnController.latency.mark('playback_completed')
        this.turnController.latency.measure('llm_to_tts_ms', 'llm_response_received', 'tts_stream_started')
        this.turnController.latency.measure('tts_to_playback_done_ms', 'tts_stream_started', 'playback_completed')
        this.emit('latency_snapshot', this.turnController.latency.snapshot())
        console.log(`[SESSION] ⏳ Playback confirmed complete - safe to transition to IDLE`)
      }
    } catch (error: any) {
      if (error.name === 'AbortError' || error.code === 'ABORT_ERR') {
        console.log(`[SESSION] ✅ TTS aborted successfully`)
      } else {
        console.error('[SESSION] TTS Error:', error)
        this.emit('error', `TTS: ${error.message}`)
      }
    } finally {
      this.currentTTSController = null

      // Transition back to IDLE if we completed normally
      if (this.state === ConversationState.SPEAKING) {
        this.setState(ConversationState.IDLE)
        // Echo suppression removed - trusting Twilio/Deepgram to handle acoustic echo cancellation
      }

      // If we were interrupted, transition from INTERRUPTED to LISTENING
      if (this.state === ConversationState.INTERRUPTED) {
        this.setState(ConversationState.LISTENING)
        // 🔥 Clear temporal guard when exiting INTERRUPTED state
        this.justInterrupted = false
        console.log(`[SESSION] ✅ Temporal guard cleared - ready for new audio`)
      }

      // Process next queued response if any (and we're back to IDLE)
      if (this.responseQueue.length > 0 && this.state === ConversationState.IDLE) {
        const nextResponse = this.responseQueue.shift()!
        console.log(`[SESSION] 📤 Processing queued response: "${nextResponse}"`)
        await this.processTTS(nextResponse)
        return
      }

      this.releaseTurnLock()
      this.processNextQueuedUserTurn()
    }
  }

  /**
   * Handle interruption when user speaks during AI playback
   * Only valid during SPEAKING state
   */
  private handleInterruption(): void {
    // Only allow interrupts during SPEAKING state
    if (this.state !== ConversationState.SPEAKING) {
      console.log(
        `[SESSION] ⚠️ Ignoring interrupt - not in SPEAKING state (current: ${this.state})`
      )
      return
    }

    console.log(`[SESSION] 🛑 Handling interruption`)

    // 🔥 TEMPORAL GUARD: Set flag immediately to block late chunks
    this.justInterrupted = true

    // Transition to INTERRUPTED state
    this.setState(ConversationState.INTERRUPTED)

    // Abort the current TTS request
    if (this.currentTTSController) {
      console.log(`[SESSION] 🚫 Aborting current TTS request`)
      this.currentTTSController.abort()
    }

    // Clear the response queue
    if (this.responseQueue.length > 0) {
      console.log(`[SESSION] 🗑️ Clearing ${this.responseQueue.length} queued responses`)
      this.responseQueue = []
    }

    // Emit event to clear Twilio audio buffer
    this.emit('user_interrupted')
  }

  close(): void {
    console.log(`[SESSION] Closing session ${this.config.sessionId}`)

    // Abort any in-flight TTS
    if (this.currentTTSController) {
      this.currentTTSController.abort()
    }

    this.stt.close()
    this.removeAllListeners()
  }
}
