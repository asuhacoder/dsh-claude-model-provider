import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import {
  BridgeManager,
  ClaudeCodeAdapter,
  type ClaudeQuery,
  type ClaudeQueryFactory,
  type Config,
  resolveConfig,
} from '../src/index.js'
import { AsyncQueue } from '../src/async-queue.js'

const sdkSession = '22222222-2222-4222-8222-222222222222'

function sdk(value: unknown): SDKMessage {
  return value as SDKMessage
}

function textTurn(text: string): SDKMessage[] {
  return [
    sdk({
      type: 'assistant',
      message: {
        id: crypto.randomUUID(),
        role: 'assistant',
        model: 'sonnet',
        content: [{ type: 'text', text, citations: null }],
      },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      session_id: sdkSession,
    }),
    sdk({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      modelUsage: {},
      uuid: crypto.randomUUID(),
      session_id: sdkSession,
    }),
  ]
}

class ReplyingQuery implements ClaudeQuery {
  readonly #output = new AsyncQueue<SDKMessage>()

  constructor(prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => {
      try {
        for await (const input of prompt) {
          if (input.shouldQuery === true) for (const m of textTurn('ok')) this.#output.push(m)
        }
      } catch {
        // Bridge disposal fails the input queue.
      }
    })()
  }

  setModel(): Promise<void> {
    return Promise.resolve()
  }

  applyFlagSettings(): Promise<void> {
    return Promise.resolve()
  }

  interrupt(): Promise<void> {
    return Promise.resolve()
  }

  close(): void {
    this.#output.close()
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.#output
  }
}

async function maxTurnsFor(config: Config, sessionId: string | undefined): Promise<unknown> {
  const resolved = resolveConfig({ defaultModel: 'sonnet', ...config })
  const seen: unknown[] = []
  const factory: ClaudeQueryFactory = (request) => {
    seen.push(request.options.maxTurns)
    return new ReplyingQuery(request.prompt)
  }
  const subprocess = {
    resolveExecutable: vi.fn(() => Promise.resolve('/usr/local/bin/claude')),
  } as unknown as SubprocessRuntime
  const manager = new BridgeManager(subprocess, resolved, factory)
  const adapter = new ClaudeCodeAdapter(resolved, manager)
  const options: GenerateOptions = {
    provider: 'claude-sdk-local',
    model: 'default',
    messages: [
      { id: 'u1' as never, role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
    ],
    system: 'DSH owns the harness.',
    ...(sessionId === undefined ? {} : { sessionId: sessionId as never }),
  }
  try {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  } finally {
    await manager.dispose()
  }
  expect(seen).toHaveLength(1)
  return seen[0]
}

describe('per-session maxGenerations override', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'session-max-generations-'))
    file = join(dir, 'limits.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const table = (entries: Record<string, unknown>) => writeFile(file, JSON.stringify(entries))

  it('keeps maxGenerations when the option is off, even for a listed session', async () => {
    await table({ 'session-video': { maxGenerations: 400 } })
    expect(await maxTurnsFor({ maxGenerations: 200, maxSessionGenerations: 400 }, 'session-video')).toBe(200)
  })

  it('applies the listed per-session limit', async () => {
    await table({ 'session-video': { maxGenerations: 400, createdAt: '2026-11-30T00:00:00Z' } })
    const config = { maxGenerations: 200, maxSessionGenerations: 400, sessionMaxGenerationsFile: file }
    expect(await maxTurnsFor(config, 'session-video')).toBe(400)
  })

  it('clamps the per-session limit to maxSessionGenerations', async () => {
    await table({ 'session-video': { maxGenerations: 999 } })
    const config = { maxGenerations: 200, maxSessionGenerations: 400, sessionMaxGenerationsFile: file }
    expect(await maxTurnsFor(config, 'session-video')).toBe(400)
  })

  it('does not raise anything when maxSessionGenerations is left at its default', async () => {
    await table({ 'session-video': { maxGenerations: 400 } })
    expect(await maxTurnsFor({ maxGenerations: 200, sessionMaxGenerationsFile: file }, 'session-video')).toBe(200)
  })

  it('leaves unlisted and anonymous sessions on maxGenerations', async () => {
    await table({ 'session-video': { maxGenerations: 400 } })
    const config = { maxGenerations: 200, maxSessionGenerations: 400, sessionMaxGenerationsFile: file }
    expect(await maxTurnsFor(config, 'session-other')).toBe(200)
    expect(await maxTurnsFor(config, undefined)).toBe(200)
  })

  it('reads the file per new query so entries apply without a restart', async () => {
    const config = { maxGenerations: 200, maxSessionGenerations: 400, sessionMaxGenerationsFile: file }
    await table({})
    expect(await maxTurnsFor(config, 'session-video')).toBe(200)
    await table({ 'session-video': { maxGenerations: 300 } })
    expect(await maxTurnsFor(config, 'session-video')).toBe(300)
  })

  it.each([
    ['a missing file', null],
    ['corrupt JSON', '{not json'],
    ['a non-object table', '[1,2]'],
    ['a non-integer entry', JSON.stringify({ 'session-video': { maxGenerations: 2.5 } })],
    ['a zero entry', JSON.stringify({ 'session-video': { maxGenerations: 0 } })],
    ['an entry without maxGenerations', JSON.stringify({ 'session-video': 400 })],
  ])('falls back to maxGenerations on %s', async (_label, contents) => {
    if (contents !== null) await writeFile(file, contents)
    const config = { maxGenerations: 200, maxSessionGenerations: 400, sessionMaxGenerationsFile: file }
    expect(await maxTurnsFor(config, 'session-video')).toBe(200)
  })

  it('rejects a relative sessionMaxGenerationsFile', () => {
    expect(() => resolveConfig({ sessionMaxGenerationsFile: 'limits.json' })).toThrow(/absolute path/)
  })
})
