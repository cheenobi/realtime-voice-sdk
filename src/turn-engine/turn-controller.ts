/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - Deterministic turn controller
 */

import { BackchannelManager } from './backchannel-manager.js'
import { InterruptionClassifier } from './interruption-classifier.js'
import { LatencyMetrics } from './latency-metrics.js'
import { ResponseLock } from './response-lock.js'
import { SpeechQueue } from './speech-queue.js'
import type { TurnDecisionResult, TurnRuntimeState, TurnSignal } from './types.js'

export interface TurnControllerOptions {
  sessionId: string
  interruptionClassifier?: InterruptionClassifier
  backchannelManager?: BackchannelManager
}

export class TurnController {
  public readonly responseLock = new ResponseLock()
  public readonly speechQueue = new SpeechQueue()
  public readonly latency: LatencyMetrics

  private readonly interruptionClassifier: InterruptionClassifier
  private readonly backchannelManager: BackchannelManager
  private state: TurnRuntimeState = 'idle'
  private thinkingStartedAtMs: number | null = null

  constructor(options: TurnControllerOptions) {
    this.interruptionClassifier = options.interruptionClassifier || new InterruptionClassifier()
    this.backchannelManager = options.backchannelManager || new BackchannelManager()
    this.latency = new LatencyMetrics(options.sessionId)
  }

  public setState(state: TurnRuntimeState): void {
    this.state = state
    if (state === 'thinking') {
      this.thinkingStartedAtMs = Date.now()
      this.latency.mark('thinking_started')
    }
    if (state === 'speaking') this.latency.mark('tts_first_audio')
  }

  public getState(): TurnRuntimeState {
    return this.state
  }

  public decide(signal: TurnSignal): TurnDecisionResult {
    const timestampMs = signal.timestampMs || Date.now()

    if (signal.type === 'vad_start' && this.state === 'speaking') {
      return {
        decision: 'INTERRUPT_AGENT',
        reason: 'Caller started speaking while agent was speaking.',
        shouldAbortSpeech: true
      }
    }

    if (signal.type === 'interim_transcript' && this.state === 'speaking') {
      const shouldInterrupt = this.interruptionClassifier.shouldInterruptAgent(
        signal.text,
        signal.confidence
      )
      return shouldInterrupt
        ? {
            decision: 'INTERRUPT_AGENT',
            reason: 'Intentional caller speech detected during agent speech.',
            shouldAbortSpeech: true,
            shouldQueueTranscript: true
          }
        : { decision: 'IGNORE_NOISE', reason: 'Interim transcript did not pass interruption threshold.' }
    }

    if (signal.type === 'final_transcript') {
      if (!signal.text?.trim()) return { decision: 'IGNORE_NOISE', reason: 'Empty final transcript.' }

      if (this.state === 'thinking' || this.responseLock.isLocked()) {
        this.speechQueue.enqueue(signal.text, 'final_transcript')
        return {
          decision: 'QUEUE_USER_TURN',
          reason: 'Agent is already thinking or response lock is held.',
          shouldQueueTranscript: true
        }
      }

      return {
        decision: 'COMMIT_USER_TURN',
        reason: 'Final transcript received while agent can accept a turn.',
        shouldStartResponse: true
      }
    }

    if (this.state === 'thinking' && this.thinkingStartedAtMs) {
      const thinkingForMs = timestampMs - this.thinkingStartedAtMs
      if (this.backchannelManager.shouldEmit(thinkingForMs, timestampMs)) {
        return { decision: 'EMIT_BACKCHANNEL', reason: `Thinking for ${thinkingForMs}ms.` }
      }
    }

    return { decision: 'WAIT', reason: 'No turn action required.' }
  }

  public acquireResponse(turnId: string): boolean {
    return this.responseLock.acquire(turnId)
  }

  public releaseResponse(turnId: string): boolean {
    return this.responseLock.release(turnId)
  }

  public nextBackchannel(): string {
    return this.backchannelManager.next()
  }
}
