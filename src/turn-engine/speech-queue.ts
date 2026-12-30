/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - User speech queue
 */

import type { QueuedSpeechTurn } from './types.js'

export class SpeechQueue {
  private queue: QueuedSpeechTurn[] = []

  public enqueue(text: string, source: QueuedSpeechTurn['source'] = 'final_transcript'): QueuedSpeechTurn {
    const item: QueuedSpeechTurn = {
      id: `turn_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      text,
      source,
      receivedAtMs: Date.now()
    }
    this.queue.push(item)
    return item
  }

  public dequeue(): QueuedSpeechTurn | null {
    return this.queue.shift() || null
  }

  public peek(): QueuedSpeechTurn | null {
    return this.queue[0] || null
  }

  public clear(): void {
    this.queue = []
  }

  public size(): number {
    return this.queue.length
  }

  public snapshot(): QueuedSpeechTurn[] {
    return [...this.queue]
  }
}
