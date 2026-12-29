export class Cache {
  #entries = new Map();

  set(key, value, ttl) {
    this.#entries.set(key, { value, expires: ttl === undefined ? Infinity : Date.now() + ttl });
  }

  get(key) {
    this.#prune();
    return this.#entries.get(key)?.value;
  }

  has(key) {
    this.#prune();
    return this.#entries.has(key);
  }

  get size() {
    this.#prune();
    return this.#entries.size;
  }

  #prune() {
    for (const [key, { expires }] of this.#entries) if (expires <= Date.now()) this.#entries.delete(key);
  }
}
