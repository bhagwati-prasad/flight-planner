// Keeps search results and priced offers in memory for a while, so clients can refer
// to an offer by a short id instead of sending the whole provider payload back.

import { randomBytes } from 'node:crypto';
import type { Offer } from '../booking/types.ts';

interface Entry {
  offer: Offer;
  expiresAt: number;
}

export class OfferStore {
  readonly ttlMs: number;
  readonly #entries = new Map<string, Entry>();

  constructor(ttlMs = 30 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  /** Stores the offer under a new id and returns the stored copy. */
  add<T extends Offer>(offer: T): T {
    this.#prune();
    const stored = { ...offer, id: `${offer.provider}-${randomBytes(5).toString('hex')}` };
    this.#entries.set(stored.id, { offer: stored, expiresAt: Date.now() + this.ttlMs });
    return stored;
  }

  get(id: string): Offer | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry.offer;
  }

  #prune() {
    const now = Date.now();
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt < now) this.#entries.delete(id);
    }
  }
}
