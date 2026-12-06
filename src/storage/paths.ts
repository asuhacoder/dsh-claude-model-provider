import { homedir } from 'node:os'
import { join } from 'node:path'

/** The DSH home: `$DSH_HOME`, else `~/.dsh`. */
export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export function defaultStateDirectory(): string {
  return join(dshHome(), 'claude-sdk-local')
}
