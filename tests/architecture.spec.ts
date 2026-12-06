import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

const IMPORT = /^\s*(?:import|export)\b[^'"]*?from\s+['"](\.[^'"]+)['"]/gm

/** Every relative import in src/, as paths relative to src/ without the extension. */
const edges = sourceFiles(SRC).flatMap((file) => {
  const from = relative(SRC, file).replace(/\.ts$/, '')
  return [...readFileSync(file, 'utf8').matchAll(IMPORT)].map((match) => ({
    from,
    to: relative(SRC, resolve(dirname(file), match[1]!)).replace(/\.js$/, ''),
  }))
})

function violations(fromPrefix: string, forbidden: readonly string[]): string[] {
  return edges
    .filter(({ from }) => from.startsWith(fromPrefix))
    .filter(({ to }) => forbidden.some((prefix) => to === prefix || to.startsWith(prefix)))
    .map(({ from, to }) => `${from} -> ${to}`)
}

const LOGIN_AND_UI = ['login-', 'ui/', 'client/', 'provider-cli', 'cli']

describe('module dependency rules', () => {
  it('never imports the package entry from inside src', () => {
    expect(edges.filter(({ to }) => to === 'index').map(({ from }) => from)).toEqual([])
  })

  it('keeps the accounts domain free of sessions, login, UI and transport', () => {
    expect(
      violations('accounts/', ['sessions/', ...LOGIN_AND_UI, 'bridge', 'process', 'output']),
    ).toEqual([])
  })

  it('keeps routing free of sessions, login and UI', () => {
    expect(violations('routing/', ['sessions/', ...LOGIN_AND_UI])).toEqual([])
  })

  it('keeps the Claude transport free of the account pool and session orchestration', () => {
    const transport = ['bridge', 'process', 'input', 'output', 'content', 'replay', 'tool-server']
    expect(
      transport.flatMap((module) =>
        violations(module, ['accounts/', 'routing/router', 'routing/control', 'sessions/']),
      ),
    ).toEqual([])
  })
})
