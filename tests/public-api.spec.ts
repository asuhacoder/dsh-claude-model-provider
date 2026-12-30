import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import * as runtime from '../src/index.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ENTRIES = ['src/index.ts', 'src/client/index.ts'] as const
const FORMAT =
  ts.TypeFormatFlags.NoTruncation |
  ts.TypeFormatFlags.InTypeAlias |
  ts.TypeFormatFlags.UseFullyQualifiedType
const KINDS = [
  ['class', ts.SymbolFlags.Class],
  ['interface', ts.SymbolFlags.Interface],
  ['type', ts.SymbolFlags.TypeAlias],
  ['function', ts.SymbolFlags.Function],
  ['value', ts.SymbolFlags.Variable],
  ['enum', ts.SymbolFlags.Enum],
] as const

function compilerOptions(): ts.CompilerOptions {
  const file = ts.readConfigFile(`${ROOT}tsconfig.json`, (path) => ts.sys.readFile(path))
  return ts.parseJsonConfigFileContent(file.config, ts.sys, ROOT).options
}

function isPublicMember(member: ts.Symbol): boolean {
  const declaration = member.valueDeclaration
  if (member.name.startsWith('#') || member.name.startsWith('__#')) return false
  if (declaration === undefined) return true
  const hidden = ts.ModifierFlags.Private | ts.ModifierFlags.Protected
  return (ts.getCombinedModifierFlags(declaration) & hidden) === 0
}

function describeSymbol(program: ts.Program, exported: ts.Symbol): string {
  const checker = program.getTypeChecker()
  const target =
    exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
  const location = target.declarations?.[0]
  if (location === undefined) return 'unknown'
  // The fields of another package's object type are that package's contract. Ours is which type we name.
  const isForeignObject = (type: ts.Type) =>
    type.aliasSymbol !== undefined &&
    type.getSymbol()?.flags === ts.SymbolFlags.TypeLiteral &&
    (type.aliasSymbol.declarations ?? []).some((declaration) =>
      program.isSourceFileFromExternalLibrary(declaration.getSourceFile()),
    )
  const print = (type: ts.Type) =>
    checker.typeToString(
      type,
      undefined,
      isForeignObject(type) ? FORMAT & ~ts.TypeFormatFlags.InTypeAlias : FORMAT,
    )
  const members = (type: ts.Type) =>
    checker
      .getPropertiesOfType(type)
      .filter(isPublicMember)
      .map((member) => {
        const optional = member.flags & ts.SymbolFlags.Optional ? '?' : ''
        return `${member.name}${optional}: ${print(checker.getTypeOfSymbolAtLocation(member, location))}`
      })
      .sort()
  const parts: string[] = [
    KINDS.filter(([, flag]) => target.flags & flag)
      .map(([kind]) => kind)
      .join('+'),
  ]
  if (target.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) {
    const declared = checker.getDeclaredTypeOfSymbol(target)
    parts.push(print(declared))
    if (target.flags & ts.SymbolFlags.Interface) parts.push(`{ ${members(declared).join('; ')} }`)
  }
  if (target.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable | ts.SymbolFlags.Class)) {
    parts.push(`= ${print(checker.getTypeOfSymbolAtLocation(target, location))}`)
  }
  if (target.flags & ts.SymbolFlags.Class) {
    parts.push(`instance { ${members(checker.getDeclaredTypeOfSymbol(target)).join('; ')} }`)
  }
  // Module paths and checker symbol ids are implementation details; the exported shape is the contract.
  return parts
    .join(' ')
    .replace(/import\("[^"]*"(?:, \{ with: \{ [^}]* \} \})?\)\./g, '')
    .replace(/__@(\w+)@\d+/g, '[Symbol.$1]')
}

function typeSurface(): Record<string, Record<string, string>> {
  const program = ts.createProgram(
    ENTRIES.map((entry) => `${ROOT}${entry}`),
    compilerOptions(),
  )
  const checker = program.getTypeChecker()
  return Object.fromEntries(
    ENTRIES.map((entry) => {
      const source = program.getSourceFile(`${ROOT}${entry}`)
      const module = source && checker.getSymbolAtLocation(source)
      if (module === undefined) throw new Error(`cannot load ${entry}`)
      const exports = checker
        .getExportsOfModule(module)
        .map((symbol) => [symbol.name, describeSymbol(program, symbol)] as const)
        .sort(([a], [b]) => a.localeCompare(b))
      return [entry, Object.fromEntries(exports)]
    }),
  )
}

function runtimeKind(value: unknown): string {
  if (typeof value === 'function') {
    return /^class[\s{]/.test(Function.prototype.toString.call(value)) ? 'class' : 'function'
  }
  if (Array.isArray(value)) return `array(${value.length})`
  if (value === null || typeof value === 'object') return 'object'
  return `${typeof value}:${JSON.stringify(value)}`
}

describe('public API', () => {
  it('keeps the runtime export names and kinds of the package entry', async () => {
    const surface = Object.fromEntries(
      Object.keys(runtime)
        .sort()
        .map((name) => [name, runtimeKind((runtime as Record<string, unknown>)[name])]),
    )
    await expect(`${JSON.stringify(surface, null, 2)}\n`).toMatchFileSnapshot(
      './__snapshots__/public-api.runtime.json',
    )
  })

  it('keeps the exported type surface of the package and client entries', async () => {
    await expect(`${JSON.stringify(typeSurface(), null, 2)}\n`).toMatchFileSnapshot(
      './__snapshots__/public-api.types.json',
    )
  }, 120_000)
})
