import type {
  McpSdkServerConfigWithInstance,
  Options as ClaudeSdkOptions,
} from '@anthropic-ai/claude-agent-sdk'
import { DSH_MCP_SERVER_NAME, DSH_MCP_TOOL_PREFIX } from '../tool-server.js'

/**
 * What every DSH query shares: no ambient hooks, plugins, skills, setting files,
 * native tools or undeclared MCP servers, and no permission prompts.
 */
export function isolatedQueryOptions(): Pick<
  ClaudeSdkOptions,
  'hooks' | 'permissionMode' | 'plugins' | 'settingSources' | 'skills' | 'strictMcpConfig' | 'tools'
> {
  return {
    hooks: {},
    permissionMode: 'dontAsk',
    plugins: [],
    settingSources: [],
    skills: [],
    strictMcpConfig: true,
    tools: [],
  }
}

/** Settings that keep Claude from changing speed, memory or context on its own. */
export function quietSettings() {
  return {
    disableAllHooks: true,
    fastMode: false,
    autoMemoryEnabled: false,
    autoCompactEnabled: false,
  }
}

/** Every tool goes through the DSH MCP server; managed settings keep hooks off. */
export function dshToolOptions(
  server: McpSdkServerConfigWithInstance,
): Pick<ClaudeSdkOptions, 'allowedTools' | 'managedSettings' | 'mcpServers'> {
  return {
    allowedTools: [`${DSH_MCP_TOOL_PREFIX}*`],
    managedSettings: { disableAllHooks: true },
    mcpServers: { [DSH_MCP_SERVER_NAME]: server },
  }
}
