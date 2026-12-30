/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - Turn engine types
 */

export type HVPRDecision =
  | 'WAIT'
  | 'COMMIT_USER_TURN'
  | 'QUEUE_USER_TURN'
  | 'INTERRUPT_AGENT'
  | 'IGNORE_NOISE'
  | 'EMIT_BACKCHANNEL'

export type TurnRuntimeState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'interrupted'
  | 'tool_running'

export interface TurnSignal {
  type: 'vad_start' | 'interim_transcript' | 'final_transcript' | 'assistant_started' | 'assistant_finished'
  text?: string
  confidence?: number
  timestampMs?: number
}

export interface TurnDecisionResult {
  decision: HVPRDecision
  reason: string
  shouldAbortSpeech?: boolean
  shouldQueueTranscript?: boolean
  shouldStartResponse?: boolean
}

export interface QueuedSpeechTurn {
  id: string
  text: string
  receivedAtMs: number
  source: 'final_transcript' | 'interruption'
}

export interface ToolExecutionResult {
  name: string
  success: boolean
  error?: string
  output?: unknown
}

export interface LatencySnapshot {
  sessionId: string
  marks: Record<string, number>
  durations: Record<string, number>
}
