import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { profileDirectory } from './env.js'

function absent(error: unknown): undefined {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
  throw error
}

/** Claude keys this cache by organisation and account, not plan, and serves an entry as is when headless. */
export async function dropModelCatalogCache(profileRef: string, orgId: string): Promise<void> {
  const cache = join(profileDirectory(profileRef), 'cache')
  const catalog = join(cache, 'model-catalog')
  for (const directory of [cache, catalog])
    if (!(await lstat(directory).catch(absent))?.isDirectory()) return
  const prefix = orgId.toLowerCase() + '-'
  for (const entry of (await readdir(catalog, { withFileTypes: true }).catch(absent)) ?? [])
    if (
      entry.isFile() &&
      entry.name.startsWith(prefix) &&
      entry.name.endsWith('.json') &&
      !entry.name.endsWith('.headless-failed.json')
    )
      await rm(join(catalog, entry.name), { force: true })
}
