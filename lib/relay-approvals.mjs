const MAX_PER_SENDER = 20;

/**
 * Messages from cloud agents to local agents, held until a person approves them. A cloud agent reads text that
 * strangers can write, and a local agent can run commands. Held in memory, so a restart drops them.
 */
export class RelayApprovals {
  #held = new Map();

  /** Returns false when this sender already has too many waiting. */
  hold(item) {
    if (this.list().filter((h) => h.from === item.from).length >= MAX_PER_SENDER) return false;
    this.#held.set(item.id, item);
    return true;
  }

  /** Removes and returns a message, so it can only be decided once. */
  take(id) {
    const item = this.#held.get(id);
    this.#held.delete(id);
    return item;
  }

  list() {
    return [...this.#held.values()];
  }
}
