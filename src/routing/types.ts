export interface Binding {
  key: string
  identity: string
  model: string
  effort?: string
  generation: number
  sdkSessionId?: string
  historyRevision?: string
  prefixDigest?: string
  systemDigest?: string
  toolDigest?: string
  attachmentDigest?: string
  runtimeVersion?: string
  committedCursor: number
  pendingTools: string[]
  reason: string
}
export interface Reservation {
  requestId: string
  identity: string
  session: string
  epochs: Record<string, string>
  predictedWork: number
  createdAt: number
}
export class RouteBlocked extends Error {
  accountLabel?: string
  constructor(
    readonly code: string,
    readonly retryAt?: number,
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = 'RouteBlocked'
  }
}
