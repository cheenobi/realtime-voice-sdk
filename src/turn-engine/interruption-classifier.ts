/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - Deterministic interruption classifier
 */

export interface InterruptionClassifierOptions {
  minCharacters: number
  minConfidence: number
  ignorePhrases: string[]
}

const DEFAULT_OPTIONS: InterruptionClassifierOptions = {
  minCharacters: 3,
  minConfidence: 0.5,
  ignorePhrases: ['um', 'uh', 'hm', 'hmm', 'mm', 'ah']
}

export class InterruptionClassifier {
  private options: InterruptionClassifierOptions

  constructor(options: Partial<InterruptionClassifierOptions> = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options }
  }

  public isIntentionalSpeech(text: string | undefined, confidence: number | undefined): boolean {
    const normalized = (text || '').trim().toLowerCase()
    if (normalized.length < this.options.minCharacters) return false
    if ((confidence || 0) < this.options.minConfidence) return false
    if (this.options.ignorePhrases.includes(normalized)) return false
    return /[a-z0-9]/i.test(normalized)
  }

  public shouldInterruptAgent(text: string | undefined, confidence: number | undefined): boolean {
    return this.isIntentionalSpeech(text, confidence)
  }
}
