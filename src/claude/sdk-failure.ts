import type { SDKAssistantMessageError } from '@anthropic-ai/claude-agent-sdk'
import { CLAUDE_ERROR_CODES, type ClaudeErrorCode } from '../errors.js'

/** What a failed attempt says about its account; it drives account state and migration. */
export type FailureKind =
  'quota' | 'auth' | 'suspended' | 'request' | 'server' | 'temporary' | 'billing'

export interface AssistantFailure {
  /** Absent when the error says nothing about the account. */
  readonly kind?: FailureKind
  /** The finish DSH sees; absent when the SDK result decides it. */
  readonly finish?: { readonly code: ClaudeErrorCode; readonly message: string }
}

const ACCOUNT_ACCESS = {
  code: CLAUDE_ERROR_CODES.authenticationFailed,
  message: 'Claude Code authentication or account access failed; run `claude auth login` and retry',
}

const ASSISTANT_FAILURES: Readonly<Record<SDKAssistantMessageError, AssistantFailure>> = {
  authentication_failed: { kind: 'auth', finish: ACCOUNT_ACCESS },
  cloud_credential_error: { kind: 'auth', finish: ACCOUNT_ACCESS },
  oauth_org_not_allowed: { kind: 'suspended', finish: ACCOUNT_ACCESS },
  account_on_hold: { kind: 'suspended', finish: ACCOUNT_ACCESS },
  verification_required: { kind: 'suspended', finish: ACCOUNT_ACCESS },
  billing_error: { kind: 'billing', finish: ACCOUNT_ACCESS },
  invalid_request: {
    kind: 'request',
    finish: {
      code: CLAUDE_ERROR_CODES.invalidRequest,
      message: 'Claude Code rejected the request; check model capacity and request controls',
    },
  },
  model_not_found: {
    kind: 'request',
    finish: {
      code: CLAUDE_ERROR_CODES.modelNotFound,
      message: 'Claude Code rejected the selected model',
    },
  },
  max_output_tokens: { kind: 'request' },
  server_error: { kind: 'server' },
  overloaded: { kind: 'server' },
  rate_limit: {
    kind: 'temporary',
    finish: { code: CLAUDE_ERROR_CODES.rateLimited, message: 'Claude Code rate limit was reached' },
  },
  unknown: {},
}

/** Unknown strings, including ones a newer SDK adds, carry neither a kind nor a finish. */
export function assistantFailure(error: string): AssistantFailure {
  return Object.hasOwn(ASSISTANT_FAILURES, error)
    ? ASSISTANT_FAILURES[error as SDKAssistantMessageError]
    : {}
}
