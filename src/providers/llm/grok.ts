/**
 * Copyright (c) 2025 Hyper, Inc.
 * All rights reserved.
 * 
 * GROK LLM PROVIDER
 */

import type { LLMProvider, LLMConfig, LLMResponse, ConversationMessage } from '../../types/index.js'

export class GrokLLMProvider implements LLMProvider {
  private config: LLMConfig

  constructor(config: LLMConfig) {
    this.config = config
  }

  async generateResponse(
    messages: ConversationMessage[],
    tools?: any[],
    stream?: (token: string) => void
  ): Promise<LLMResponse> {
    try {
      const response = await fetch('https://api.x.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          messages: messages.map(m => ({ role: m.role, content: m.content })),
          temperature: this.config.temperature,
          max_tokens: this.config.maxTokens || 1000,
          stream: !!stream,
        }),
      })

      if (!response.ok) {
        throw new Error(`Grok API error: ${response.statusText}`)
      }

      if (stream) {
        // Handle streaming response
        const reader = response.body?.getReader()
        const decoder = new TextDecoder()
        let fullContent = ''

        if (!reader) throw new Error('No response body')

        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          const chunk = decoder.decode(value, { stream: true })
          const lines = chunk.split('\n').filter(line => line.trim().startsWith('data: '))

          for (const line of lines) {
            const data = line.replace('data: ', '').trim()
            if (data === '[DONE]') break

            try {
              const parsed = JSON.parse(data)
              const token = parsed.choices?.[0]?.delta?.content || ''
              if (token) {
                fullContent += token
                stream(token)
              }
            } catch (e) {
              // Skip invalid JSON
            }
          }
        }

        return {
          content: fullContent,
          toolCalls: [],
        }
      } else {
        // Handle non-streaming response
        const data = await response.json()
        const content = data.choices?.[0]?.message?.content || ''
        
        return {
          content,
          toolCalls: [],
          finishReason: data.choices?.[0]?.finish_reason,
        }
      }
    } catch (error: any) {
      console.error('[GROK_LLM] Error:', error.message)
      throw error
    }
  }
}
