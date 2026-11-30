interface UsageEvent {
  type?: string
  data?: {
    turn?: number
    step?: number
    usage?: unknown
    stream?: Array<{ type?: string; chunk?: { type?: string; usage?: unknown } }>
  }
}

interface SessionUsage {
  turns: number
  closed: Array<number | undefined>
  attempts: Map<string, number | undefined>
}

function reportedTokens(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { totalTokens, inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } =
    value as Record<string, unknown>
  const count = (item: unknown): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
  if (count(totalTokens)) return totalTokens
  if (count(inputTokens) && count(outputTokens) && count(cacheReadTokens) && count(cacheWriteTokens)) {
    return inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  }
  return undefined
}

/** 从 DSH 已结算的 assistant 事件读取用量。缺任一请求的样本时保留未知。 */
export class BaselineUsageMeter {
  private readonly active = new Map<string, SessionUsage>()

  track(id: string): void {
    this.active.set(id, { turns: 0, closed: [], attempts: new Map() })
  }

  observe(id: string, event: UsageEvent): void {
    const session = this.active.get(id)
    if (!session) return
    if (event.type === 'turn/start') {
      session.turns += 1
      return
    }
    const data = event.data
    if (data?.turn === undefined || data.step === undefined) return
    const key = `${data.turn}:${data.step}`
    if (event.type === 'llm/retry-started') {
      session.closed.push(session.attempts.get(key))
      session.attempts.delete(key)
      return
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return
    const chunk = Array.isArray(data.stream) ? data.stream.findLast(entry => entry.type === 'chunk' && entry.chunk?.type === 'usage') : undefined
    const tokens = reportedTokens(data.usage ?? chunk?.chunk?.usage)
    if (tokens !== undefined || !session.attempts.has(key)) session.attempts.set(key, tokens)
  }

  turns(id: string): number { return this.active.get(id)?.turns ?? 0 }

  takeTokens(id: string): number | undefined {
    const session = this.active.get(id)
    this.active.delete(id)
    if (!session) return undefined
    const samples = [...session.closed, ...session.attempts.values()]
    if (!samples.length || samples.some(sample => sample === undefined)) return undefined
    return samples.reduce<number>((sum, sample) => sum + (sample ?? 0), 0)
  }
}
