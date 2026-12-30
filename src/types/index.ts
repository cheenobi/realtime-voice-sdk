/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * HYPER REALTIME API TYPES
 */

export interface RealtimeSessionConfig {
  sessionId: string
  agentId: string
  userId?: string
  
  // Provider configs
  voiceEngine?: 'legacy' | 'hvpr' | 'experimental'
  sttProvider: 'deepgram' | 'openai-whisper'
  llmProvider: 'xai' | 'gpt-4' | 'claude'
  ttsProvider: 'openai' | 'elevenlabs' | 'coqui'
  
  // Voice settings
  voiceId: string
  language?: string
  
  // LLM settings
  systemPrompt: string
  temperature: number
  maxTokens?: number
  firstMessage?: string // Optional pre-configured first message
  interruptible?: boolean // Allow interrupting first message and responses
  
  // Audio settings
  sampleRate?: number // Default 8000 for Twilio
  encoding?: 'mulaw' | 'linear16'
  
  // Advanced voice settings
  sttModel?: string
  sttLanguage?: string
  ttsModel?: string
  ttsSpeed?: number
  vadEnabled?: boolean
  endpointingMs?: number
  removeFillerWords?: boolean
}

export interface STTProvider {
  initialize(config: STTConfig): void
  sendAudio(buffer: Buffer): void
  close(): void
  on(event: 'transcript' | 'interim' | 'error' | 'open' | 'close' | 'speech_started' | 'utterance_end', callback: (data: any) => void): void
}

export interface STTConfig {
  apiKey: string
  sampleRate: number
  encoding: 'mulaw' | 'linear16'
  language?: string
  model?: string
  endpointingMs?: number
  utteranceEndMs?: number
}

export interface LLMProvider {
  generateResponse(
    messages: ConversationMessage[],
    tools?: any[],
    stream?: (token: string) => void
  ): Promise<LLMResponse>
}

export interface LLMConfig {
  apiKey: string
  model: string
  temperature: number
  maxTokens?: number
}

export interface LLMResponse {
  content: string
  toolCalls?: any[]
  finishReason?: string
}

export interface TTSProvider {
  synthesize(text: string, signal?: AbortSignal): AsyncGenerator<Buffer>
  on(event: 'audio_chunk' | 'audio_end' | 'error', callback: (data: any) => void): void
}

export interface TTSConfig {
  apiKey?: string
  apiUrl?: string // For Coqui TTS
  voiceId: string
  model?: string
  speed?: number
  sampleRate?: number // Target sample rate (8000, 16000, or 24000)
  encoding?: 'mulaw' | 'linear16' // Audio encoding
}

export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  timestamp?: string
}

export interface RealtimeEvent {
  type: string
  [key: string]: any
}
