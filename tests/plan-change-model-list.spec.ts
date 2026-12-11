import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const OTHER_ORG = '16fd2706-8baf-433b-82eb-8c7fada847da'
const LISTS = {
  free: ['default', 'sonnet', 'haiku'],
  ultra: ['default', 'opus', 'fable', 'sonnet', 'haiku'],
} as const
type Plan = keyof typeof LISTS

const fake = vi.hoisted(() => ({ exec: vi.fn(), query: vi.fn(), server: { plan: 'free' } }))
vi.mock('node:child_process', () => ({ execFile: fake.exec, spawn: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: fake.query }))

import { readOfficialCatalog } from '../src/auth/official.js'
import { ModelListRefresher } from '../src/accounts/model-lists.js'
import { StickyRouter } from '../src/routing/router.js'
import { StateStore } from '../src/storage/store.js'
import { AccountController } from '../src/ui/controller.js'

const catalogDir = (configDir: string) => join(configDir, 'cache', 'model-catalog')
const entryName = (org: string) => `${org}-a1b2c3d4e5f6-cc.json`
const catalogEntry = (plan: Plan) =>
  JSON.stringify({
    version: 2,
    fetchedAt: 1,
    staleAt: 2,
    organizationUuid: ORG,
    catalog: { models: LISTS[plan].map((value) => ({ value })) },
  })

/** Claude Code headless: any cached entry for the org is served as is; only a miss reaches the server. */
function supportedModels(env: NodeJS.ProcessEnv) {
  const dir = catalogDir(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'))
  const cached =
    existsSync(dir) &&
    readdirSync(dir, { withFileTypes: true }).some(
      (entry) =>
        !entry.isDirectory() &&
        entry.name.startsWith(ORG + '-') &&
        entry.name.endsWith('.json') &&
        !entry.name.endsWith('.headless-failed.json'),
    )
  const plan: Plan = cached ? 'free' : (fake.server.plan as Plan)
  if (!cached) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, entryName(ORG)), catalogEntry(plan))
  }
  return LISTS[plan].map((value) => ({ value, displayName: value, description: value }))
}

let root: string
let store: StateStore
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-plan-change-'))
  store = new StateStore(':memory:')
  fake.server.plan = 'free'
  fake.exec.mockImplementation((_cmd, _args, _opts, cb) =>
    cb(null, {
      stdout: JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        apiProvider: 'firstParty',
        orgId: ORG,
      }),
    }),
  )
  fake.query.mockImplementation(({ options }: { options: { env: NodeJS.ProcessEnv } }) => ({
    supportedModels: async () => supportedModels(options.env),
    close: () => undefined,
  }))
})
afterEach(() => {
  store.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function profile(): string {
  const dir = join(root, 'profile')
  mkdirSync(dir, { recursive: true })
  return dir
}
const controller = () => new AccountController(() => store, 'claude')
const routeOpus = () =>
  new StickyRouter(store).route({
    session: 'session',
    requestId: 'request',
    model: 'opus',
    now: Date.now(),
  })

it('stores the upgraded plan models on Verify after a re-login, so opus routes to the account', async () => {
  const dir = profile()
  const c = controller()
  await c.execute('add', { alias: 'main', profile: dir, extraUsageOff: true })
  expect(Object.keys(store.list('accounts')[0]!.models)).not.toContain('opus')
  fake.server.plan = 'ultra'

  await c.execute('verify', { alias: 'main' })

  const [account] = store.list('accounts')
  expect(Object.keys(account!.models)).toEqual(expect.arrayContaining(['opus', 'fable']))
  expect(routeOpus().identity).toBe(account!.identity)
})

it('reads the current plan when the cached catalog entry is corrupt', async () => {
  const dir = profile()
  mkdirSync(catalogDir(dir), { recursive: true })
  writeFileSync(join(catalogDir(dir), entryName(ORG)), Buffer.from([0xff, 0x00, 0x7b, 0x9c]))
  fake.server.plan = 'ultra'

  await controller().execute('add', { alias: 'main', profile: dir, extraUsageOff: true })

  const [account] = store.list('accounts')
  expect(Object.keys(account!.models)).toEqual(expect.arrayContaining(['opus', 'fable']))
  expect(routeOpus().identity).toBe(account!.identity)
})

it('reads the current plan for the default profile under the home directory', async () => {
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  const dir = catalogDir(join(root, '.claude'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, entryName(ORG)), catalogEntry('free'))
  fake.server.plan = 'ultra'

  const catalog = await readOfficialCatalog(store, 'claude', 'default')

  expect(Object.keys(catalog.models)).toEqual(expect.arrayContaining(['opus', 'fable']))
})

it('picks up the upgraded plan in the background model-list refresh', async () => {
  const dir = profile()
  await controller().execute('add', { alias: 'main', profile: dir, extraUsageOff: true })
  fake.server.plan = 'ultra'
  const refresher = new ModelListRefresher(
    () => store,
    (profileRef) => readOfficialCatalog(store, 'claude', profileRef),
    () => Date.now() + 1,
    0,
  )

  await refresher.refreshIfStale()

  expect(Object.keys(store.list('accounts')[0]!.models)).toEqual(
    expect.arrayContaining(['opus', 'fable']),
  )
})

it("leaves other orgs' entries, masked ids, retry markers and directories in place", async () => {
  const dir = profile()
  const catalog = catalogDir(dir)
  mkdirSync(join(catalog, `${ORG}-nested.json`), { recursive: true })
  const kept = {
    [entryName(OTHER_ORG)]: catalogEntry('free'),
    'masked-ids.json': '{"ids":[]}',
    'masked-ids.unparseable.json': 'not json',
    [`${ORG}-a1b2c3d4e5f6-cc.headless-failed.json`]: '{"failedAt":1}',
  }
  for (const [name, content] of Object.entries(kept)) writeFileSync(join(catalog, name), content)
  fake.server.plan = 'ultra'

  await controller().execute('add', { alias: 'main', profile: dir, extraUsageOff: true })

  for (const [name, content] of Object.entries(kept))
    expect(readFileSync(join(catalog, name), 'utf8')).toBe(content)
  expect(existsSync(join(catalog, `${ORG}-nested.json`))).toBe(true)
  expect(Object.keys(store.list('accounts')[0]!.models)).toContain('opus')
})

it('verifies a profile that has no model catalog cache yet', async () => {
  fake.server.plan = 'ultra'
  await controller().execute('add', { alias: 'main', profile: profile(), extraUsageOff: true })
  expect(Object.keys(store.list('accounts')[0]!.models)).toContain('opus')
})

it.each([
  ['catalog directory', ['cache', 'model-catalog'], []],
  ['cache directory', ['cache'], ['model-catalog']],
])('does not follow a symlinked %s out of the profile', async (_name, link, inside) => {
  const dir = profile()
  const outside = join(root, 'outside')
  mkdirSync(join(outside, ...inside), { recursive: true })
  const target = join(outside, ...inside, entryName(ORG))
  writeFileSync(target, catalogEntry('free'))
  mkdirSync(join(dir, 'cache'), { recursive: true })
  if (link.length === 1) rmSync(join(dir, 'cache'), { recursive: true })
  symlinkSync(outside, join(dir, ...link), 'dir')

  await controller().execute('add', { alias: 'main', profile: dir, extraUsageOff: true })

  expect(readFileSync(target, 'utf8')).toBe(catalogEntry('free'))
})

it('does not follow a symlinked catalog entry out of the profile', async () => {
  const dir = profile()
  mkdirSync(catalogDir(dir), { recursive: true })
  const target = join(root, 'outside.json')
  writeFileSync(target, catalogEntry('free'))
  symlinkSync(target, join(catalogDir(dir), entryName(ORG)))

  await controller().execute('add', { alias: 'main', profile: dir, extraUsageOff: true })

  expect(readFileSync(target, 'utf8')).toBe(catalogEntry('free'))
  expect(existsSync(join(catalogDir(dir), entryName(ORG)))).toBe(true)
})
