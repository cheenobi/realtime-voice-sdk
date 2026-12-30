/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER REALTIME API - Main WebSocket Server
 *
 * Universal voice streaming with pluggable STT/LLM/TTS providers
 */

import { WebSocketServer, WebSocket } from 'ws'
import { createServer } from 'http'
import { parse } from 'url'
import { Pool } from 'pg'
import { RealtimeSession } from './session.js'
import { SIPTrunkingHandler } from './sip-handler.js'
import type { RealtimeSessionConfig } from './types/index.js'
import { base64ToAudio, audioToBase64 } from './utils/audio.js'
import jwt from 'jsonwebtoken'
import dotenv from 'dotenv'
import Redis from 'ioredis'

dotenv.config()

const PORT = parseInt(process.env.PORT || '8002')
const REDIS_URL = process.env.REDIS_URL || 'redis://redis:6379'
const enableCoreRedisBridge = process.env.ENABLE_CORE_REDIS_BRIDGE === 'true'
const redisOptions = {
  lazyConnect: true,
  enableReadyCheck: false,
}
const redis = enableCoreRedisBridge ? new Redis(REDIS_URL, redisOptions) : null
const redisSub = enableCoreRedisBridge ? new Redis(REDIS_URL, redisOptions) : null
redis?.on('error', (error) => {
  console.warn('[REDIS] Connection error:', error?.message || error)
})
redisSub?.on('error', (error) => {
  console.warn('[REDIS_SUB] Connection error:', error?.message || error)
})
const activeSessions = new Map<string, RealtimeSession>()
const pendingCoreResponses = new Map<string, string>()
const processedCoreResponses = new Map<string, number>()


function voiceRecoveryMessage(): string {
  return process.env.VOICE_RECOVERY_MESSAGE ||
    "I apologize — I had a brief system delay. I do not want to give you a bad answer. Could you repeat that once, and I’ll make sure it’s captured correctly?"
}

async function fetchWithVoiceTimeout(url: string, init: RequestInit, timeoutMs: number, label: string): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error(`${label} timed out after ${timeoutMs}ms`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

function markCoreResponseProcessed(keys: string[], ttlMs = 60000): string | null {
  const now = Date.now()
  for (const [key, expiresAt] of processedCoreResponses) {
    if (expiresAt <= now) processedCoreResponses.delete(key)
  }

  const duplicateKey = keys.find((key) => processedCoreResponses.has(key))
  if (duplicateKey) return duplicateKey

  for (const key of keys) {
    processedCoreResponses.set(key, now + ttlMs)
    const timeout = setTimeout(() => processedCoreResponses.delete(key), ttlMs)
    timeout.unref?.()
  }

  return null
}

function browserAudioSampleRate(config: RealtimeSessionConfig): number {
  if (config.ttsProvider === 'elevenlabs' && config.encoding === 'linear16' && config.sampleRate === 48000) {
    return Number(process.env.ELEVENLABS_WEBRTC_OUTPUT_SAMPLE_RATE || 16000)
  }
  return config.sampleRate || 44100
}

async function handleCoreVoiceResponse(channel: string, message: string): Promise<void> {
  if (channel !== 'hyperbus:voice.message.core') return

  try {
    const event = JSON.parse(message)
    const payload = event.payload || {}
    const requestId = payload.request_id
    const sessionId = payload.session_id || payload.conversation_id
    const text = payload.speakable_text || payload.message

    if (!text) return

    const normalizedText = String(text).trim()
    const dedupeKeys = [
      requestId ? `request:${requestId}` : null,
      sessionId && normalizedText ? `session-text:${sessionId}:${normalizedText.slice(0, 240)}` : null
    ].filter(Boolean) as string[]

    if (dedupeKeys.length > 0) {
      const duplicateKey = markCoreResponseProcessed(dedupeKeys)
      if (duplicateKey) {
        console.warn(`[WEBRTC] ⚠️ Duplicate Core response ignored: ${duplicateKey}`)
        return
      }
    }

    const session = sessionId ? activeSessions.get(sessionId) : null
    if (session) {
      console.log(`[WEBRTC] 🤖 Core response: "${normalizedText.substring(0, 80)}"`)
      await session.handleTextResponse(normalizedText)
      return
    }

    console.warn(
      `[WEBRTC] ⚠️ Core response had no active WebRTC session: session_id=${sessionId || 'none'} request_id=${requestId || 'none'}`
    )

    if (requestId) {
      pendingCoreResponses.set(requestId, normalizedText)
      setTimeout(() => pendingCoreResponses.delete(requestId), 30000)
    }
  } catch (error: any) {
    console.error('[WEBRTC] Failed to process Core voice response:', error.message)
  }
}

async function routeTranscriptToOutreach(
  session: RealtimeSession,
  sessionId: string,
  transcript: string,
  agentConfig: any
): Promise<void> {
  const OUTREACH_URL = process.env.OUTREACH_URL || 'http://agent-outreach:3100'
  const apiUrl = `${OUTREACH_URL}/api/outreach/llm/webrtc-process`
  const requestBody = {
    sessionId,
    transcript,
    agentConfig,
    conversationHistory: session.getConversationHistory()
  }

  console.log(`[WEBRTC] 📞 Calling outreach: ${apiUrl}`)
  console.log(`[WEBRTC] 📚 Conversation history: ${requestBody.conversationHistory.length} messages`)

  const timeoutMs = Number(process.env.OUTREACH_LLM_TIMEOUT_MS || 12000)
  const response = await fetchWithVoiceTimeout(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  }, timeoutMs, 'WebRTC outreach LLM')

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(`Outreach error: ${response.status} ${errorText}`)
  }

  if (!response.body) {
    throw new Error('No response body from outreach')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullResponse = ''
  const tokenQueue: string[] = []
  let streamDone = false
  let streamError: any = null
  let notifyToken: (() => void) | null = null
  let endConversation = false
  const startTime = Date.now()

  const textStream = (async function* () {
    while (!streamDone || tokenQueue.length > 0) {
      if (tokenQueue.length > 0) {
        yield tokenQueue.shift()!
        continue
      }

      if (streamError) throw streamError

      await new Promise<void>(resolve => {
        notifyToken = resolve
      })
    }
  })()

  const ttsPromise = session.handleTextResponseStream(textStream).catch(error => {
    console.error('[WEBRTC] ❌ Streaming TTS failed:', error)
  })

  const pushToken = (token: string) => {
    tokenQueue.push(token)
    const notify = notifyToken
    notifyToken = null
    notify?.()
  }

  const finishTokenStream = () => {
    streamDone = true
    const notify = notifyToken
    notifyToken = null
    notify?.()
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        finishTokenStream()
        break
      }

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.trim().startsWith('data: ')) continue

        const data = line.replace('data: ', '').trim()
        if (!data) continue

        try {
          const parsed = JSON.parse(data)

          if (parsed.token) {
            fullResponse += parsed.token
            pushToken(parsed.token)
          }

          if (parsed.done) {
            endConversation = Boolean(parsed.end_conversation)
            finishTokenStream()
            break
          }
        } catch (error: any) {
          console.error(`[WEBRTC] ⚠️ Failed to parse outreach SSE: ${data}`, error.message)
        }
      }
    }
  } catch (error: any) {
    streamError = error
    finishTokenStream()
    throw error
  }

  await ttsPromise

  const totalTime = Date.now() - startTime
  console.log(`[WEBRTC] ✅ Outreach stream complete: "${fullResponse}" (total: ${totalTime}ms)`)

  if (endConversation) {
    console.log(`[WEBRTC] 👋 Conversation marked for completion`)
    ;(session as any)._shouldEndConversation = true
  }
}

if (enableCoreRedisBridge && redisSub) {
  redisSub.connect().then(() => {
    redisSub.subscribe('hyperbus:voice.message.core', (error, count) => {
      if (error) {
        console.error('[WEBRTC] Failed to subscribe to Core voice responses:', error)
      } else {
        console.log(`[WEBRTC] Subscribed to Core voice responses (${count} channel subscriptions)`)
      }
    })
  }).catch((error) => {
    console.warn('[WEBRTC] Core Redis bridge disabled after connection failure:', error?.message || error)
  })
} else {
  console.log('[WEBRTC] Core Redis bridge disabled (set ENABLE_CORE_REDIS_BRIDGE=true to enable)')
}

redisSub?.on('message', (channel, message) => {
  handleCoreVoiceResponse(channel, message)
})

redisSub?.on('pmessage', async (_pattern, channel, message) => {
  handleCoreVoiceResponse(channel, message)
})

const platformDb = new Pool({
  host: process.env.PLATFORM_DB_HOST || 'postgres',
  port: parseInt(process.env.PLATFORM_DB_PORT || '5432'),
  database: process.env.PLATFORM_DB_NAME || 'hyprcorp',
  user: process.env.PLATFORM_DB_USER || 'hyper',
  password: process.env.PLATFORM_DB_PASSWORD || ''
})

interface CustomWebSocket extends WebSocket {
  sessionId?: string
}

async function loadAgentConfig(agentId: string) {
  if (agentId === 'core:self') {
    return {
      agent_id: 'core:self',
      name: 'Core',
      systemPrompt: 'You are Hyper Core, the autonomous operating system for Hyper.',
      personality: 'Direct, technical, helpful, and action-oriented.',
      personality_inbound: 'Focused and efficient.',
      personality_outbound: 'Clear and concise.',
      goal: 'Convert voice requests into Hyper Core missions.',
      goal_inbound: 'Understand the user request and create/track the right autonomous mission.',
      goal_outbound: 'Report concise status updates and completion summaries.',
      company_name: 'Hyper',
      business_description: 'Autonomous AI agent operating system.',
      sttProvider: 'deepgram',
      sttModel: 'nova-2',
      sttLanguage: 'en',
      llmProvider: 'xai',
      llmModel: process.env.XAI_MODEL || 'grok-4-1-fast-non-reasoning',
      temperature: 0.2,
      ttsProvider: process.env.DEFAULT_TTS_PROVIDER || 'none',
      ttsVoice: process.env.DEFAULT_TTS_VOICE || 'alloy',
      ttsModel: process.env.DEFAULT_TTS_MODEL || 'tts-1',
      ttsSpeed: 1.0,
      voiceId: process.env.DEFAULT_TTS_VOICE || 'alloy',
      vadEnabled: true,
      endpointingMs: 180,
      removeFillerWords: true,
      user_tier: 'free',
      total_tributes: 0
    }
  }

  const result = await platformDb.query(
    `SELECT
      agent_id,
      name,
      voice_engine,
      system_prompt,
      personality,
      goal,
      goal_inbound,
      goal_outbound,
      personality_inbound,
      personality_outbound,
      company_name,
      business_description,
      tts_provider,
      tts_model,
      tts_voice,
      llm_provider,
      llm_model,
      temperature
    FROM agents
    WHERE agent_id = $1 AND status = 'active'
    LIMIT 1`,
    [agentId]
  )

  if (result.rows.length === 0) {
    throw new Error(`Agent not found: ${agentId}`)
  }

  const agent = result.rows[0]
  const ttsProvider = agent.tts_provider || 'openai'
  return {
    agent_id: agent.agent_id,
    name: agent.name,
    voiceEngine: agent.voice_engine || 'legacy',
    systemPrompt: agent.system_prompt,
    personality: agent.personality,
    personality_inbound: agent.personality_inbound,
    personality_outbound: agent.personality_outbound,
    goal: agent.goal,
    goal_inbound: agent.goal_inbound,
    goal_outbound: agent.goal_outbound,
    company_name: agent.company_name,
    business_description: agent.business_description,
    sttProvider: 'deepgram',
    sttModel: 'nova-2',
    sttLanguage: 'en',
    llmProvider: agent.llm_provider || 'xai',
    llmModel: agent.llm_model || 'grok-4-1-fast-non-reasoning',
    temperature: parseFloat(agent.temperature) || 0.9,
    ttsProvider,
    ttsVoice: agent.tts_voice || 'nova',
    ttsModel: agent.tts_model || (ttsProvider === 'openai' ? 'tts-1-hd' : 'eleven_v3'),
    ttsSpeed: 1.0,
    voiceId: agent.tts_voice || 'nova',
    vadEnabled: true,
    endpointingMs: 180,
    removeFillerWords: true,
    user_tier: 'free',
    total_tributes: 0
  }
}

/**
 * Initialize Hyper Realtime API WebSocket server
 */
export function initializeRealtimeServer(): void {
  const server = createServer((req, res) => {
    const { pathname } = parse(req.url || '', true)

    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'realtime',
          active_sessions: activeSessions.size,
          redis: redis?.status || 'disabled',
          redis_subscriber: redisSub?.status || 'disabled',
          timestamp: new Date().toISOString(),
          uptime_seconds: Math.floor(process.uptime())
        })
      )
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  const wss = new WebSocketServer({
    server,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024 * 10 // 10MB
  })

  console.log('⚡ HYPER REALTIME API')
  console.log('====================')
  console.log('Universal voice streaming with pluggable providers')
  console.log('')

  wss.on('connection', (ws: CustomWebSocket, req) => {
    const { pathname, query } = parse(req.url || '', true)
    console.log(`[HYPER_REALTIME] Connection to ${pathname}`)
    console.log(`[WS] 🔌 🚨🚨🚨 NEW WEBSOCKET CONNECTION: ${req.url} 🚨🚨🚨`)
    console.log(`[WS] 🔍 WebSocket readyState: ${ws.readyState}`)

    if (pathname === '/v1/realtime') {
      handleRealtimeConnection(ws, query)
    } else if (pathname === '/media-stream') {
      // Twilio MediaStream compatibility endpoint (8kHz mulaw)
      handleTwilioMediaStream(ws, 'legacy')
    } else if (pathname === '/hvpr/media-stream') {
      // HVPR turn-controller route for Twilio MediaStream
      handleTwilioMediaStream(ws, 'hvpr')
    } else if (pathname === '/sip-trunk') {
      // 🔥 NEW: Twilio SIP Trunking endpoint (16kHz+ HD audio)
      handleSIPTrunking(ws)
    } else if (pathname === '/webrtc') {
      // 🔥 WebRTC endpoint for browser connections (PhonlyFans, etc)
      handleWebRTCConnection(ws, query)
    } else {
      console.warn(`[HYPER_REALTIME] Unknown path: ${pathname}`)
      ws.close(1000, 'Unknown endpoint')
    }
  })

  server.listen(PORT, () => {
    console.log(`✅ WebSocket server listening on port ${PORT}`)
    console.log(`   ws://localhost:${PORT}/v1/realtime`)
    console.log(`   ws://localhost:${PORT}/media-stream (Twilio 8kHz)`)
    console.log(`   ws://localhost:${PORT}/hvpr/media-stream (HVPR turn-controller route)`)
    console.log(`   ws://localhost:${PORT}/sip-trunk (🔥 HD Audio Test)`)
    console.log(`   ws://localhost:${PORT}/webrtc (🔥 Browser WebRTC)`)
    console.log('')
  })
}

/**
 * Handle /v1/realtime connections (main API)
 */
function handleRealtimeConnection(ws: CustomWebSocket, query: any): void {
  const sessionId = (query.sessionId as string) || generateSessionId()
  const agentId = (query.agentId as string) || 'default-agent'
  const userId = query.userId as string

  ws.sessionId = sessionId
  console.log(`[SESSION] New session: ${sessionId}`)

  // Parse session config from query params
  const config: RealtimeSessionConfig = {
    sessionId,
    agentId,
    userId,
    sttProvider: (query.sttProvider as any) || 'deepgram',
    llmProvider: (query.llmProvider as any) || 'xai',
    ttsProvider: (query.ttsProvider as any) || 'coqui',
    voiceId: (query.voiceId as string) || 'alloy',
    language: query.language as string,
    systemPrompt: (query.systemPrompt as string) || 'You are a helpful AI assistant.',
    temperature: parseFloat(query.temperature as string) || 0.7,
    maxTokens: parseInt(query.maxTokens as string) || 1000,
    sampleRate: 8000,
    encoding: 'mulaw'
  }

  const session = new RealtimeSession(config)
  activeSessions.set(sessionId, session)

  // Forward session events to WebSocket
  session.on('user_transcript', (transcript: string) => {
    ws.send(
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript
      })
    )
  })

  session.on('interim_transcript', (transcript: string) => {
    ws.send(
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.interim',
        transcript
      })
    )
  })

  session.on('assistant_response', (text: string) => {
    ws.send(
      JSON.stringify({
        type: 'response.text.delta',
        text
      })
    )
  })

  session.on('audio_chunk', (chunk: Buffer) => {
    ws.send(
      JSON.stringify({
        type: 'response.audio.delta',
        delta: audioToBase64(chunk)
      })
    )
  })

  session.on('audio_end', () => {
    ws.send(
      JSON.stringify({
        type: 'response.audio.done'
      })
    )
  })

  session.on('error', (error: string) => {
    console.error(`[SESSION] Error: ${error}`)
    ws.send(
      JSON.stringify({
        type: 'error',
        error
      })
    )
  })

  // Handle incoming messages
  ws.on('message', (message: string) => {
    try {
      const data = JSON.parse(message)

      switch (data.type) {
        case 'input_audio_buffer.append':
          if (data.audio) {
            const audioBuffer = base64ToAudio(data.audio)
            session.handleIncomingAudio(audioBuffer)
          }
          break

        case 'session.update':
          console.log('[SESSION] Config update:', data.session)
          // Handle session config updates
          break

        default:
          console.log(`[SESSION] Unknown message type: ${data.type}`)
      }
    } catch (error) {
      console.error('[SESSION] Failed to parse message:', error)
    }
  })

  ws.on('close', () => {
    console.log(`[SESSION] Closed: ${sessionId}`)
    session.close()
    activeSessions.delete(sessionId)
  })

  ws.on('error', error => {
    console.error(`[SESSION] WebSocket error:`, error)
    session.close()
    activeSessions.delete(sessionId)
  })

  // Send session created event
  ws.send(
    JSON.stringify({
      type: 'session.created',
      sessionId
    })
  )

  // Start the session (sends greeting)
  session.start().catch(error => {
    console.error('[SESSION] Failed to start:', error)
  })
}

/**
 * Handle /media-stream connections (Twilio compatibility)
 */
function handleTwilioMediaStream(ws: WebSocket, routeVoiceEngine: 'legacy' | 'hvpr' | 'experimental' = 'legacy'): void {
  console.log(`[TWILIO] MediaStream connected (${routeVoiceEngine})`)

  let callSid: string | null = null
  let streamSid: string | null = null
  let session: RealtimeSession | null = null

  ws.on('message', async (message: string) => {
    try {
      const data = JSON.parse(message)

      switch (data.event) {
        case 'start':
          callSid = data.start.callSid
          streamSid = data.start.streamSid

          if (!callSid || !streamSid) {
            console.error(`[TWILIO] ❌ Missing callSid or streamSid`)
            ws.close()
            return
          }

          console.log(`[TWILIO] Call started: ${callSid}`)
          console.log(`[TWILIO] 🔍 DEBUG data.start:`, JSON.stringify(data.start, null, 2))

          // Parse agent config from Twilio customParameters
          // Twilio sends TwiML <Parameter> values in data.start.customParameters
          // Config MUST be provided by outreach agent - NO defaults
          let agentConfig: any = null
          try {
            const configParam = data.start?.customParameters?.config
            console.log(
              `[TWILIO] 🔍 customParameters.config:`,
              configParam ? configParam.substring(0, 200) : 'MISSING'
            )

            if (!configParam) {
              throw new Error('No agent config provided in TwiML customParameters')
            }
            agentConfig = JSON.parse(configParam)
            console.log(`[TWILIO] ✅ Agent config parsed:`, {
              voiceEngine: agentConfig.voiceEngine || routeVoiceEngine,
              ttsVoice: agentConfig.ttsVoice,
              ttsProvider: agentConfig.ttsProvider,
              ttsModel: agentConfig.ttsModel
            })
          } catch (error: any) {
            console.error(`[TWILIO] ❌ Invalid agent config:`, error.message)
            ws.close(1008, 'Agent configuration required')
            return
          }

          console.log(`[TWILIO] Agent config received:`, {
            ttsVoice: agentConfig.ttsVoice,
            voiceId: agentConfig.voiceId,
            temperature: agentConfig.temperature,
            systemPrompt: agentConfig.systemPrompt
              ? `${agentConfig.systemPrompt.substring(0, 100)}...`
              : 'none',
            ttsProvider: agentConfig.ttsProvider,
            ttsModel: agentConfig.ttsModel,
            ttsSpeed: agentConfig.ttsSpeed
          })

          const requestedVoiceEngine = agentConfig.voiceEngine || routeVoiceEngine || 'legacy'
          const effectiveVoiceEngine = requestedVoiceEngine === 'experimental' ? 'legacy' : requestedVoiceEngine

          if (requestedVoiceEngine === 'hvpr') {
            console.log(`[TWILIO] 🧭 HVPR selected: using Hyper turn-controller path /hvpr/media-stream`)
          } else if (requestedVoiceEngine === 'experimental') {
            console.warn(`[TWILIO] 🧪 Experimental voice engine requested; production realtime is explicitly using legacy media-stream until an experimental backend is configured`)
          }

          // 🔥 ALL config from outreach agent - realtime is a dumb pipe (STT/TTS only)
          const config: RealtimeSessionConfig = {
            sessionId: callSid,
            agentId: data.start?.agentId,
            voiceEngine: effectiveVoiceEngine,
            sttProvider: agentConfig.sttProvider || 'deepgram',
            llmProvider: 'xai', // LLM runs on outreach agent, not here
            ttsProvider: agentConfig.ttsProvider,
            voiceId: agentConfig.ttsVoice || agentConfig.voiceId,
            systemPrompt: agentConfig.systemPrompt,
            temperature: agentConfig.temperature,
            // NO firstMessage - greeting generated dynamically by outreach agent via [GENERATE_GREETING]
            interruptible:
              agentConfig.interruptible !== undefined ? agentConfig.interruptible : true,
            sampleRate: 8000, // Twilio MediaStream requirement
            encoding: 'mulaw', // Twilio MediaStream requirement
            // Additional settings from outreach agent
            sttModel: agentConfig.sttModel || 'nova-2-phonecall',
            sttLanguage: agentConfig.sttLanguage || 'en-US',
            ttsModel: agentConfig.ttsModel,
            ttsSpeed: agentConfig.ttsSpeed,
            vadEnabled: agentConfig.vadEnabled,
            endpointingMs: agentConfig.endpointingMs || 180,
            removeFillerWords: agentConfig.removeFillerWords
          }

          console.log(`[TWILIO] ✅ Session config created`)
          console.log(`[TWILIO] 🧪 Voice engine: ${effectiveVoiceEngine}`)
          console.log(`[TWILIO] 🎤 Voice: ${config.voiceId}`)
          console.log(`[TWILIO] 🧠 LLM: ${config.llmProvider}`)
          console.log(`[TWILIO] 🔊 Interruptible: ${config.interruptible}`)
          console.log(`[TWILIO] 📝 System prompt: "${config.systemPrompt.substring(0, 100)}..."`)

          session = new RealtimeSession(config)
          const activeSession = session
          activeSessions.set(callSid, activeSession)

          // Handle interruption - clear Twilio audio buffer (DOUBLE-CLEAR)
          activeSession.on('user_interrupted', () => {
            console.log(`[TWILIO] 🛑 User interrupted - AGGRESSIVE CLEAR (double-send)`)

            // 🔥 FIRST CLEAR: Immediate
            try {
              ws.send(
                JSON.stringify({
                  event: 'clear',
                  streamSid
                })
              )
              console.log(`[TWILIO] ✅ First clear sent`)
            } catch (error: any) {
              console.error(`[TWILIO] ❌ Failed to send first clear:`, error.message)
            }

            // 🔥 SECOND CLEAR: Delayed 125ms (belt + suspenders)
            setTimeout(() => {
              try {
                if (ws.readyState === ws.OPEN) {
                  ws.send(
                    JSON.stringify({
                      event: 'clear',
                      streamSid
                    })
                  )
                  console.log(`[TWILIO] ✅ Second clear sent (+125ms)`)
                }
              } catch (error: any) {
                console.error(`[TWILIO] ❌ Failed to send second clear:`, error.message)
              }
            }, 125)
          })

          // Forward user transcripts to outreach agent for LLM processing
          activeSession.on('user_transcript', async (transcript: string) => {
            console.log(`[TWILIO] 📤 Sending transcript to outreach agent: "${transcript}"`)

            try {
              const outreachUrl = process.env.OUTREACH_AGENT_URL || 'http://outreach-agent:8003'
              
              // Get conversation history from session
              const history = activeSession.getConversationHistory()
              console.log(`[TWILIO] 📚 Conversation history: ${history.length} messages`)
              
              const timeoutMs = Number(process.env.OUTREACH_LLM_TIMEOUT_MS || 12000)
              const response = await fetchWithVoiceTimeout(`${outreachUrl}/api/outreach/llm/process`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  callSid,
                  transcript,
                  // 🔥 REMOVED: systemPrompt sent here (outreach agent builds its own from session)
                  temperature: config.temperature,
                  conversationHistory: history
                })
              }, timeoutMs, 'Twilio outreach LLM')

              if (!response.ok) {
                throw new Error(`Outreach agent returned ${response.status}`)
              }

              if (!response.body) {
                throw new Error('No response body from outreach agent')
              }

              console.log(`[TWILIO] 🔄 Reading SSE stream from outreach agent... t=${Date.now()}`)

              const reader = response.body.getReader()
              const decoder = new TextDecoder()
              let fullResponse = ''
              let buffer = '' // Buffer for incomplete SSE lines
              const startTime = Date.now()
              const tokenQueue: string[] = []
              let streamDone = false
              let streamError: any = null
              let notifyToken: (() => void) | null = null

              const textStream = (async function* () {
                while (!streamDone || tokenQueue.length > 0) {
                  if (tokenQueue.length > 0) {
                    yield tokenQueue.shift()!
                    continue
                  }

                  if (streamError) throw streamError

                  await new Promise<void>(resolve => {
                    notifyToken = resolve
                  })
                }
              })()

              const ttsPromise = activeSession.handleTextResponseStream(textStream).catch(e => {
                console.error(`[TWILIO] ❌ Streaming TTS failed:`, e)
              })

              const pushToken = (token: string) => {
                tokenQueue.push(token)
                const notify = notifyToken
                notifyToken = null
                notify?.()
              }

              const finishTokenStream = () => {
                streamDone = true
                const notify = notifyToken
                notifyToken = null
                notify?.()
              }

              while (true) {
                const { done, value } = await reader.read()
                if (done) {
                  finishTokenStream()
                  break
                }

                buffer += decoder.decode(value, { stream: true })
                const lines = buffer.split('\n')

                // Keep the last incomplete line in the buffer
                buffer = lines.pop() || ''

                for (const line of lines) {
                  if (!line.trim().startsWith('data: ')) continue

                  const data = line.replace('data: ', '').trim()
                  if (!data) continue

                  try {
                    const parsed = JSON.parse(data)

                    if (parsed.done) {
                      const doneTime = Date.now() - startTime
                      console.log(`[TWILIO] ✅ Stream done (+${doneTime}ms)`)
                      finishTokenStream()
                      break
                    }

                    if (parsed.token) {
                      fullResponse += parsed.token
                      pushToken(parsed.token)
                    }
                  } catch (e: any) {
                    console.error(`[TWILIO] ⚠️ Failed to parse SSE: ${data}`, e.message)
                  }
                }
              }

              const totalTime = Date.now() - startTime
              console.log(`[TWILIO] ✅ Stream complete: "${fullResponse}" (total: ${totalTime}ms)`)
              await ttsPromise
            } catch (error: any) {
              console.error(`[TWILIO] ❌ Failed to get LLM response from outreach:`, error.message)
              // Fallback response
              if (activeSession) {
                await activeSession.handleTextResponse(voiceRecoveryMessage())
              }
            }
          })

          // Forward audio to Twilio
          activeSession.on('audio_chunk', (chunk: Buffer) => {
            // 🔒 SECOND LAYER: State check before sending to Twilio
            // Drop chunks if session is interrupted (state check already happened in session.ts)
            if (activeSession.isInterrupted()) {
              console.log(`[TWILIO] 🔇 Dropping chunk - session interrupted`)
              return
            }

            const base64Audio = audioToBase64(chunk)

            try {
              const message = JSON.stringify({
                event: 'media',
                streamSid,
                media: {
                  track: 'outbound',
                  payload: base64Audio
                }
              })

              if (ws.readyState === ws.OPEN) {
                ws.send(message)
              } else {
                console.error(`[TWILIO] ❌ WebSocket not open! State: ${ws.readyState}`)
              }
            } catch (err: any) {
              console.error(`[TWILIO] ❌ Failed to send audio:`, err.message)
            }
          })

          activeSession.on('latency_snapshot', (snapshot: any) => {
            console.log(`[TWILIO] 📊 HVPR latency snapshot: ${JSON.stringify(snapshot.durations || {})}`)
          })

          // 🔥 Send mark event to Twilio to track playback completion
          activeSession.on('send_mark', (markId: string) => {
            console.log(`[TWILIO] 📍 Sending mark: ${markId}`)
            try {
              if (ws.readyState === ws.OPEN) {
                ws.send(
                  JSON.stringify({
                    event: 'mark',
                    streamSid,
                    mark: {
                      name: markId
                    }
                  })
                )
              }
            } catch (err: any) {
              console.error(`[TWILIO] ❌ Failed to send mark:`, err.message)
            }
          })

          // Send initial silence immediately to prevent static
          // Twilio expects audio within 1 second of connection or you hear static
          const sendSilence = () => {
            const silenceFrame = Buffer.alloc(160, 0xff) // 160 bytes of mulaw silence (20ms @ 8kHz)
            const base64Silence = audioToBase64(silenceFrame)

            try {
              const message = JSON.stringify({
                event: 'media',
                streamSid,
                media: {
                  track: 'outbound',
                  payload: base64Silence
                }
              })

              if (ws.readyState === ws.OPEN) {
                ws.send(message)
              }
            } catch (err: any) {
              console.error(`[TWILIO] ❌ Failed to send silence:`, err.message)
            }
          }

          // Send silence frames every 20ms until TTS starts
          console.log(`[TWILIO] 🔇 Sending initial silence to prevent static...`)
          const silenceInterval = setInterval(sendSilence, 20)

          // Stop silence when first audio chunk arrives
          activeSession.once('audio_chunk', () => {
            clearInterval(silenceInterval)
            console.log(`[TWILIO] 🔊 TTS started, stopping silence`)
          })

          activeSession.start()
          break

        case 'media':
          if (session && data.media.payload) {
            const audioBuffer = base64ToAudio(data.media.payload)
            session.handleIncomingAudio(audioBuffer)
          }
          break

        case 'mark':
          // Twilio sends mark events when playback reaches a mark we sent
          if (session && data.mark?.name) {
            console.log(`[TWILIO] 📍 Mark received: ${data.mark.name}`)
            session.emit('playback_mark_received', data.mark.name)
          }
          break

        case 'stop':
          console.log('[TWILIO] Stream stopped')
          if (session) session.close()
          if (callSid) activeSessions.delete(callSid)
          break
      }
    } catch (error: any) {
      console.error(`[TWILIO] Error processing message:`, error.message)
    }
  })

  ws.on('close', () => {
    console.log('[TWILIO] Connection closed')
    if (session) session.close()
    if (callSid) activeSessions.delete(callSid)
  })
}

/**
 * Handle /sip-trunk connections (HD Audio Test)
 */
function handleSIPTrunking(ws: WebSocket): void {
  console.log('[SIP_TRUNK] 🔥 HD Audio connection (16kHz linear16)')

  const handler = new SIPTrunkingHandler(ws)

  ws.on('message', (message: string) => {
    handler.handleMessage(message)
  })

  ws.on('close', () => {
    handler.close()
  })

  ws.on('error', error => {
    console.error('[SIP_TRUNK] WebSocket error:', error)
    handler.close()
  })
}

/**
 * Handle /webrtc connections (Browser WebRTC for PhonlyFans, etc)
 */
async function handleWebRTCConnection(ws: CustomWebSocket, query: any): Promise<void> {
  console.log('[WEBRTC] Browser connection')

  // Verify JWT token
  const token = query.token as string
  if (!token) {
    console.error('[WEBRTC] ❌ No token provided')
    ws.close(1008, 'Authentication required')
    return
  }

  let agentConfig: any
  let agentId: string
  let userId: string
  let sessionId: string
  let requestedVoiceRoute: 'core' | 'outreach' = 'core'

  try {
    const JWT_SECRET = process.env.JWT_SECRET || 'hyper-secret-change-me'
    const decoded = jwt.verify(token, JWT_SECRET) as any

    agentId = decoded.agent_id
    userId = decoded.user_id
    sessionId = decoded.session_id || generateSessionId()
    requestedVoiceRoute = decoded.voice_route === 'outreach' ? 'outreach' : 'core'
    agentConfig = await loadAgentConfig(agentId)

    console.log('[WEBRTC] ✅ Token verified:', {
      userId,
      sessionId,
      agentId,
      requestedVoiceRoute,
      characterName: agentConfig.name
    })
  } catch (error: any) {
    console.error('[WEBRTC] ❌ Invalid token:', error.message)
    ws.close(1008, 'Invalid token')
    return
  }

  const isCoreAgent =
    agentConfig.agent_id === 'core:self' || agentConfig.name?.toLowerCase() === 'core'
  const routesToCore = isCoreAgent && requestedVoiceRoute !== 'outreach'

  // Create session config from agent config
  const config: RealtimeSessionConfig = {
    sessionId,
    agentId: isCoreAgent ? 'core:self' : agentId,
    userId,
    sttProvider: agentConfig.sttProvider || 'deepgram',
    llmProvider: agentConfig.llmProvider || 'xai',
    ttsProvider: agentConfig.ttsProvider || 'elevenlabs',
    voiceId: agentConfig.ttsVoice || agentConfig.voiceId,
    systemPrompt: agentConfig.systemPrompt,
    temperature: agentConfig.temperature || 0.9,
    sampleRate: 48000, // High quality for browser
    encoding: 'linear16',
    sttModel: agentConfig.sttModel,
    sttLanguage: agentConfig.sttLanguage || 'en',
    ttsModel: agentConfig.ttsModel,
    ttsSpeed: agentConfig.ttsSpeed || 1.0,
    vadEnabled: agentConfig.vadEnabled !== false,
    endpointingMs: agentConfig.endpointingMs || 180,
    removeFillerWords: agentConfig.removeFillerWords !== false
  }

  console.log('[WEBRTC] ✅ Session config created')
  console.log('[WEBRTC] 🧭 Runtime route:', routesToCore ? 'core:self' : 'outreach')
  console.log('[WEBRTC] 🎤 Voice:', config.voiceId)
  console.log('[WEBRTC] 🧠 LLM:', config.llmProvider)
  console.log('[WEBRTC] 🔊 TTS:', config.ttsProvider)

  const session = new RealtimeSession(config)
  activeSessions.set(sessionId, session)
  ws.sessionId = sessionId

  // Forward transcripts to browser
  session.on('user_transcript', async (transcript: string) => {
    console.log(`[WEBRTC] 👤 User: "${transcript}"`)
    ws.send(JSON.stringify({
      type: 'transcript',
      role: 'user',
      text: transcript
    }))

    try {
      if (routesToCore) {
        if (transcript === '[GENERATE_GREETING]') {
          console.log('[WEBRTC] Skipping outreach greeting sentinel for Core delegated session')
          return
        }

        const requestId = `voice-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
        const event = {
          type: 'voice.message.user',
          payload: {
            request_id: requestId,
            entity_id: userId ? `user.${userId}` : `session.${sessionId}`,
            user_id: userId || null,
            message: transcript,
            conversation_id: sessionId,
            session_id: sessionId,
            channel: 'voice',
            interface: 'web_webrtc',
            timestamp: Date.now()
          },
          timestamp: Date.now()
        }

        if (!redis) {
          throw new Error('Core Redis bridge is disabled; cannot route WebRTC transcript to Core')
        }
        await redis.publish('hyperbus:voice.message.user', JSON.stringify(event))
        console.log(`[WEBRTC] Sent transcript to Core via HyperBus: ${requestId}`)
        return
      }

      // Call agent-outreach for LLM processing (same streaming pattern as phonly.fans)
      await routeTranscriptToOutreach(session, sessionId, transcript, agentConfig)
    } catch (error: any) {
      console.error(`[WEBRTC] LLM routing error:`, error.message)
      await session.handleTextResponse(voiceRecoveryMessage())
    }
  })

  session.on('interim_transcript', (transcript: string) => {
    ws.send(JSON.stringify({
      type: 'transcript.interim',
      role: 'user',
      text: transcript
    }))
  })

  // Forward assistant responses
  session.on('assistant_response', (text: string) => {
    console.log(`[WEBRTC] 🤖 Assistant: "${text}"`)
    ws.send(JSON.stringify({
      type: 'transcript',
      role: 'assistant',
      text
    }))
  })

  // Forward audio chunks
  session.on('audio_chunk', (chunk: Buffer) => {
    // Send as base64 for browser
    ws.send(JSON.stringify({
      type: 'audio',
      data: audioToBase64(chunk),
      sampleRate: browserAudioSampleRate(config)
    }))
  })

  session.on('audio_end', () => {
    ws.send(JSON.stringify({
      type: 'audio.end'
    }))
    
    // If conversation is marked for completion, send end signal now that audio is done
    if ((session as any)._shouldEndConversation) {
      console.log(`[WEBRTC] 👋 Sending conversation_end after audio completed`)
      ws.send(JSON.stringify({ type: 'conversation_end' }))
      // Close connection after browser acknowledges
      setTimeout(() => {
        ws.close(1000, 'Conversation complete')
      }, 1000)
    }
  })

  session.on('error', (error: string) => {
    console.error(`[WEBRTC] Error: ${error}`)
    ws.send(JSON.stringify({
      type: 'error',
      error
    }))
  })

  // Handle incoming messages from browser
  ws.on('message', (message: string) => {
    try {
      const data = JSON.parse(message)

      switch (data.type) {
        case 'audio':
          // Browser sends PCM audio as base64
          if (data.data) {
            const audioBuffer = base64ToAudio(data.data)
            session.handleIncomingAudio(audioBuffer)
          }
          break

        case 'start':
          console.log('[WEBRTC] 🎬 Session started by client')
          session.start().catch(error => {
            console.error('[WEBRTC] Failed to start:', error)
          })
          break

        case 'transcript':
          // Handle simulated transcripts (like tip messages)
          if (data.role === 'user' && data.text) {
            console.log(`[WEBRTC] 📝 Simulated user transcript: "${data.text}"`)

            // Process the same way as voice transcripts
            session.emit('user_transcript', data.text)
          }
          break

        default:
          console.log(`[WEBRTC] Unknown message type: ${data.type}`)
      }
    } catch (error: any) {
      console.error('[WEBRTC] Failed to parse message:', error.message)
    }
  })

  ws.on('close', () => {
    console.log(`[WEBRTC] Connection closed: ${sessionId}`)
    session.close()
    activeSessions.delete(sessionId)
  })

  ws.on('error', error => {
    console.error(`[WEBRTC] WebSocket error:`, error)
    session.close()
    activeSessions.delete(sessionId)
  })

  // Send ready event
  ws.send(JSON.stringify({
    type: 'ready',
    sessionId
  }))
}

function generateSessionId(): string {
  return `session-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
}

// Start the server
initializeRealtimeServer()
