/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - Latency marks and durations
 */

import type { LatencySnapshot } from './types.js'

export class LatencyMetrics {
  private marks = new Map<string, number>()
  private durations = new Map<string, number>()

  constructor(private readonly sessionId: string) {}

  public mark(name: string, timestampMs: number = Date.now()): void {
    this.marks.set(name, timestampMs)
  }

  public measure(name: string, fromMark: string, toMark: string): number | null {
    const from = this.marks.get(fromMark)
    const to = this.marks.get(toMark)
    if (from === undefined || to === undefined) return null
    const duration = Math.max(0, to - from)
    this.durations.set(name, duration)
    return duration
  }

  public snapshot(): LatencySnapshot {
    return {
      sessionId: this.sessionId,
      marks: Object.fromEntries(this.marks.entries()),
      durations: Object.fromEntries(this.durations.entries())
    }
  }
}
