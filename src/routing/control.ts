import { RouteBlocked } from './types.js'
import { StateStore } from '../storage/store.js'

interface CircuitState {
  failures: number
  lastFailure: number
  until: number
  probe?: string
}
export class ProviderCircuit {
  constructor(
    readonly store: StateStore,
    readonly threshold = 3,
    readonly backoffMs = 30_000,
  ) {}
  enter(request: string, now: number): void {
    const state = this.store.get<CircuitState>('meta', 'provider-circuit')
    if (!state || state.failures < this.threshold) return
    if (state.until > now || (state.probe && state.probe !== request))
      throw new RouteBlocked('PROVIDER_CIRCUIT_OPEN', state.until)
    state.probe = request
    this.store.set('meta', 'provider-circuit', state)
  }
  success(): void {
    this.store.delete('meta', 'provider-circuit')
  }
  fail(now: number): void {
    const old = this.store.get<CircuitState>('meta', 'provider-circuit')
    const failures = old && now - old.lastFailure < 60_000 ? old.failures + 1 : 1
    this.store.set('meta', 'provider-circuit', {
      failures,
      lastFailure: now,
      until: failures >= this.threshold ? now + this.backoffMs : 0,
    })
  }
  release(request: string): void {
    const state = this.store.get<CircuitState>('meta', 'provider-circuit')
    if (state?.probe === request) {
      delete state.probe
      this.store.set('meta', 'provider-circuit', state)
    }
  }
}
