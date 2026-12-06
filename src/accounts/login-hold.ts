// Pool state, never persisted: a login exchange in progress holds its profile, keyed by store.
const gates = new WeakMap<object, ProfileLoginGate>()

export class ProfileLoginGate {
  readonly #held = new Set<string>()

  holds(profileRef: string): boolean {
    return this.#held.has(profileRef)
  }

  hold(profileRef: string): void {
    this.#held.add(profileRef)
  }

  release(profileRef: string): void {
    this.#held.delete(profileRef)
  }
}

export function profileLoginHeld(store: object, profileRef: string): boolean {
  return gates.get(store)?.holds(profileRef) ?? false
}

export function bindLoginGate(store: object, gate: ProfileLoginGate): void {
  gates.set(store, gate)
}
