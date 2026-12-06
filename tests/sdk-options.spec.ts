import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const fake = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: fake.query }))

import {
  BridgeManager,
  type ClaudeQueryRequest,
  ClaudeProcessFactory,
  resolveConfig,
} from '../src/index.js'
import { officialModels, profileEnvironment } from '../src/auth/official.js'
import { probeClaudeSdk } from '../src/doctor-runtime.js'

// Every name each policy forwards, plus names every policy must drop.
const AMBIENT: Record<string, string> = {
  APPDATA: 'appdata',
  HOME: '/home/fixture',
  HOMEDRIVE: 'C:',
  HOMEPATH: '\\fixture',
  LOCALAPPDATA: 'localappdata',
  LOGNAME: 'fixture-logname',
  USER: 'fixture-user',
  USERNAME: 'fixture-username',
  USERPROFILE: 'userprofile',
  PATH: '/usr/bin',
  SystemRoot: 'C:\\Windows',
  WINDIR: 'C:\\Windows',
  TEMP: '/tmp/temp',
  TMP: '/tmp/tmp',
  TMPDIR: '/tmp/tmpdir',
  CLAUDE_CONFIG_DIR: '/ambient/profile',
  ANTHROPIC_API_KEY: 'never-forwarded',
  DSH_HOME: '/never/forwarded',
  OPTED_IN: 'opted-in',
  UNRELATED: 'unrelated',
}

let saved: NodeJS.ProcessEnv
beforeEach(() => {
  saved = { ...process.env }
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, AMBIENT)
  fake.query.mockReset()
})
afterEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, saved)
})

const SDK_ENV = {
  CLAUDE_AGENT_SDK_CLIENT_APP: 'dsh-claude-plugin/0.1.0',
  APPDATA: 'appdata',
  HOME: '/home/fixture',
  HOMEDRIVE: 'C:',
  HOMEPATH: '\\fixture',
  LOCALAPPDATA: 'localappdata',
  LOGNAME: 'fixture-logname',
  USER: 'fixture-user',
  USERNAME: 'fixture-username',
  USERPROFILE: 'userprofile',
}

const DSH_SERVER = { dsh: { type: 'sdk', name: 'dsh', instance: expect.any(Object) } }

describe('SDK options each caller passes to the Claude Agent SDK', () => {
  it('bridge: a DSH-MCP-only session query', async () => {
    const config = resolveConfig({
      defaultModel: 'sonnet',
      profileRef: '/profiles/a',
      passEnv: ['OPTED_IN'],
    })
    const requests: ClaudeQueryRequest[] = []
    const subprocess = {
      resolveExecutable: () => Promise.resolve('/usr/local/bin/claude'),
    } as unknown as SubprocessRuntime
    const manager = new BridgeManager(subprocess, config, (request) => {
      requests.push(request)
      throw new Error('captured')
    })
    const options: GenerateOptions = {
      provider: 'claude-sdk-local',
      model: 'default',
      messages: [
        {
          id: 'u1' as never,
          role: 'user',
          content: [{ type: 'text', text: 'hi' }],
          source: { kind: 'user' },
        },
      ],
      sessionId: 's' as never,
      system: 'system prompt',
      maxTokens: 2048,
      reasoningEffort: 'high' as never,
    }
    try {
      await expect(
        (async () => {
          for await (const _ of manager.stream(options, 'sonnet')) void _
        })(),
      ).rejects.toThrow('captured')
    } finally {
      await manager.dispose()
    }
    expect(requests).toHaveLength(1)
    const actual = requests[0]!.options
    expect(Object.keys(actual).sort()).toEqual(
      [
        'abortController',
        'allowedTools',
        'cwd',
        'effort',
        'env',
        'hooks',
        'includePartialMessages',
        'managedSettings',
        'maxTurns',
        'mcpServers',
        'model',
        'pathToClaudeCodeExecutable',
        'permissionMode',
        'persistSession',
        'plugins',
        'promptSuggestions',
        'settingSources',
        'settings',
        'skills',
        'spawnClaudeCodeProcess',
        'strictMcpConfig',
        'systemPrompt',
        'tools',
      ].sort(),
    )
    expect(actual).toStrictEqual({
      abortController: expect.any(AbortController),
      allowedTools: ['mcp__dsh__*'],
      cwd: process.cwd(),
      env: {
        ...SDK_ENV,
        OPTED_IN: 'opted-in',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048',
        CLAUDE_CONFIG_DIR: '/profiles/a',
      },
      hooks: {},
      includePartialMessages: true,
      managedSettings: { disableAllHooks: true },
      mcpServers: DSH_SERVER,
      model: 'sonnet',
      effort: 'high',
      permissionMode: 'dontAsk',
      persistSession: true,
      plugins: [],
      settings: {
        disableAllHooks: true,
        fastMode: false,
        autoMemoryEnabled: false,
        autoCompactEnabled: false,
        fallbackModel: [],
      },
      promptSuggestions: false,
      maxTurns: config.maxGenerations,
      settingSources: [],
      skills: [],
      spawnClaudeCodeProcess: expect.any(Function),
      strictMcpConfig: true,
      systemPrompt: 'system prompt',
      tools: [],
      pathToClaudeCodeExecutable: '/usr/local/bin/claude',
    })
    expect(Object.keys(actual.settings as object)).toEqual([
      'disableAllHooks',
      'fastMode',
      'autoMemoryEnabled',
      'autoCompactEnabled',
      'fallbackModel',
    ])
  })

  it('officialModels: a control-only capability probe', async () => {
    const close = vi.fn()
    fake.query.mockReturnValue({ supportedModels: () => Promise.resolve([]), close })
    await officialModels('/bin/claude', '/profiles/a')
    expect(fake.query).toHaveBeenCalledOnce()
    const actual = (fake.query.mock.calls[0]![0] as ClaudeQueryRequest).options
    expect(actual).toStrictEqual({
      pathToClaudeCodeExecutable: '/bin/claude',
      env: {
        HOME: '/home/fixture',
        USERPROFILE: 'userprofile',
        APPDATA: 'appdata',
        LOCALAPPDATA: 'localappdata',
        HOMEDRIVE: 'C:',
        HOMEPATH: '\\fixture',
        PATH: '/usr/bin',
        SystemRoot: 'C:\\Windows',
        USER: 'fixture-user',
        LOGNAME: 'fixture-logname',
        TMPDIR: '/tmp/tmpdir',
        TEMP: '/tmp/temp',
        TMP: '/tmp/tmp',
        CLAUDE_CONFIG_DIR: '/profiles/a',
      },
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      hooks: {},
      skills: [],
      plugins: [],
      settings: {
        disableAllHooks: true,
        fastMode: false,
        autoMemoryEnabled: false,
        autoCompactEnabled: false,
      },
      systemPrompt: 'DSH control-only capability check.',
      permissionMode: 'dontAsk',
      persistSession: false,
    })
    expect(Object.keys(actual.settings as object)).toEqual([
      'disableAllHooks',
      'fastMode',
      'autoMemoryEnabled',
      'autoCompactEnabled',
    ])
    expect(Object.keys(actual.env!)).toEqual([
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'HOMEDRIVE',
      'HOMEPATH',
      'PATH',
      'SystemRoot',
      'USER',
      'LOGNAME',
      'TMPDIR',
      'TEMP',
      'TMP',
      'CLAUDE_CONFIG_DIR',
    ])
    expect(profileEnvironment('default')).not.toHaveProperty('CLAUDE_CONFIG_DIR')
  })

  it('doctor: a one-turn transport probe', async () => {
    fake.query.mockReturnValue({
      initializationResult: () => Promise.resolve({}),
      mcpServerStatus: () => Promise.resolve([{ name: 'dsh', status: 'connected' }]),
      close: vi.fn(),
    })
    const result = await probeClaudeSdk({
      executablePath: '/bin/claude',
      live: false,
      model: 'sonnet',
      cwd: '/work',
      timeoutMs: 1_000,
    })
    expect(result).toMatchObject({ startup: true, mcpConnected: true, dshOnlyTools: true })
    const actual = (fake.query.mock.calls[0]![0] as ClaudeQueryRequest).options
    expect(actual).toStrictEqual({
      abortController: expect.any(AbortController),
      allowedTools: ['mcp__dsh__*'],
      cwd: '/work',
      env: SDK_ENV,
      hooks: {},
      includePartialMessages: false,
      managedSettings: { disableAllHooks: true },
      maxTurns: 1,
      mcpServers: DSH_SERVER,
      model: 'sonnet',
      permissionMode: 'dontAsk',
      persistSession: false,
      plugins: [],
      settings: { disableAllHooks: true },
      settingSources: [],
      skills: [],
      spawnClaudeCodeProcess: expect.any(Function),
      strictMcpConfig: true,
      systemPrompt:
        'Transport diagnostic. Reply with exactly DSH_CLAUDE_DOCTOR_OK and nothing else.',
      tools: [],
      pathToClaudeCodeExecutable: '/bin/claude',
    })
  })
})

describe('environment each spawned Claude process receives', () => {
  it('managed SDK child: every ambient key cleared, then OS, filtered SDK and profile facts', () => {
    const spawn = vi.fn((_spec: SubprocessSpawnSpec) => ({
      stdin: {},
      stdout: {},
      done: new Promise(() => undefined),
      terminate: () => undefined,
    }))
    const factory = new ClaudeProcessFactory(
      { spawn } as unknown as SubprocessRuntime,
      resolveConfig({ profileRef: '/profiles/a', passEnv: ['OPTED_IN'] }),
    )
    factory.spawn({
      command: 'claude',
      args: [],
      env: {
        CLAUDE_AGENT_SDK_CLIENT_APP: 'dsh-claude-plugin/0.1.0',
        CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048',
        CLAUDE_CONFIG_DIR: '/requested/profile',
        HOME: '/home/fixture',
        username: 'lowercase-runtime-name',
        OPTED_IN: 'opted-in',
        ANTHROPIC_API_KEY: 'never-forwarded',
        DSH_HOME: '/never/forwarded',
        UNRELATED: 'unrelated',
      },
      signal: new AbortController().signal,
    })
    const env = spawn.mock.calls[0]![0].env
    expect(env).toStrictEqual({
      ...Object.fromEntries(Object.keys(AMBIENT).map((key) => [key, undefined])),
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      TEMP: '/tmp/temp',
      TMP: '/tmp/tmp',
      TMPDIR: '/tmp/tmpdir',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'dsh-claude-plugin/0.1.0',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048',
      HOME: '/home/fixture',
      username: 'lowercase-runtime-name',
      OPTED_IN: 'opted-in',
      CLAUDE_CONFIG_DIR: '/profiles/a',
    })
  })

  it('default profile: no CLAUDE_CONFIG_DIR reaches the child or the auth check', () => {
    const spawn = vi.fn((_spec: SubprocessSpawnSpec) => ({
      stdin: {},
      stdout: {},
      done: new Promise(() => undefined),
      terminate: () => undefined,
    }))
    const factory = new ClaudeProcessFactory(
      { spawn } as unknown as SubprocessRuntime,
      resolveConfig({}),
    )
    factory.spawn({
      command: 'claude',
      args: [],
      env: { CLAUDE_CONFIG_DIR: '/requested/profile' },
      signal: new AbortController().signal,
    })
    expect(spawn.mock.calls[0]![0].env!.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect('CLAUDE_CONFIG_DIR' in spawn.mock.calls[0]![0].env!).toBe(true)
    expect(profileEnvironment('default')).toStrictEqual({
      HOME: '/home/fixture',
      USERPROFILE: 'userprofile',
      APPDATA: 'appdata',
      LOCALAPPDATA: 'localappdata',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\fixture',
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      USER: 'fixture-user',
      LOGNAME: 'fixture-logname',
      TMPDIR: '/tmp/tmpdir',
      TEMP: '/tmp/temp',
      TMP: '/tmp/tmp',
    })
  })
})
