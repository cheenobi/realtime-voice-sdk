/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - Backchannel timing helper
 */

export interface BackchannelOptions {
  minThinkingMs: number
  cooldownMs: number
  phrases: string[]
}

const DEFAULT_OPTIONS: BackchannelOptions = {
  minThinkingMs: 1400,
  cooldownMs: 4500,
  phrases: ['One moment.', 'I’m checking that.', 'Got it.']
}

export class BackchannelManager {
  private lastEmittedAtMs = 0
  private nextPhraseIndex = 0
  private options: BackchannelOptions

  constructor(options: Partial<BackchannelOptions> = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options }
  }

  public shouldEmit(thinkingForMs: number, nowMs: number = Date.now()): boolean {
    if (thinkingForMs < this.options.minThinkingMs) return false
    return nowMs - this.lastEmittedAtMs >= this.options.cooldownMs
  }

  public next(nowMs: number = Date.now()): string {
    const phrase = this.options.phrases[this.nextPhraseIndex] || this.options.phrases[0]
    this.nextPhraseIndex = (this.nextPhraseIndex + 1) % this.options.phrases.length
    this.lastEmittedAtMs = nowMs
    return phrase
  }
}
