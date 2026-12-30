/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - One-response-at-a-time lock
 */

export class ResponseLock {
  private owner: string | null = null
  private acquiredAtMs: number | null = null

  public acquire(owner: string): boolean {
    if (this.owner) return false
    this.owner = owner
    this.acquiredAtMs = Date.now()
    return true
  }

  public release(owner: string): boolean {
    if (this.owner !== owner) return false
    this.owner = null
    this.acquiredAtMs = null
    return true
  }

  public forceRelease(): void {
    this.owner = null
    this.acquiredAtMs = null
  }

  public isLocked(): boolean {
    return this.owner !== null
  }

  public currentOwner(): string | null {
    return this.owner
  }

  public heldForMs(nowMs: number = Date.now()): number {
    return this.acquiredAtMs ? nowMs - this.acquiredAtMs : 0
  }
}
