/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 *
 * HYPER VOICE PRESENCE RUNTIME - Tool success gate for customer confirmations
 */

import type { ToolExecutionResult } from './types.js'

export class ToolConfirmationGuard {
  public canConfirm(requiredTools: string[], results: ToolExecutionResult[]): boolean {
    return requiredTools.every(toolName =>
      results.some(result => result.name === toolName && result.success)
    )
  }

  public missingSuccesses(requiredTools: string[], results: ToolExecutionResult[]): string[] {
    return requiredTools.filter(
      toolName => !results.some(result => result.name === toolName && result.success)
    )
  }

  public assertCanConfirm(actionLabel: string, requiredTools: string[], results: ToolExecutionResult[]): void {
    const missing = this.missingSuccesses(requiredTools, results)
    if (missing.length > 0) {
      throw new Error(
        `Cannot confirm ${actionLabel}; missing successful tool result(s): ${missing.join(', ')}`
      )
    }
  }
}
