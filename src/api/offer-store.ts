// Keeps search results and priced offers in memory for a while, so clients can refer
// to an offer by a short id instead of sending the whole provider payload back.

import { randomBytes } from 'node:crypto';
import type { AncillaryOption, Offer } from '../booking/types.ts';

interface Entry {
  offer: Offer;
  /** Bags and seats loaded for this offer, if any. */
  ancillaries?: AncillaryOption[];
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
    return this.#entry(id)?.offer;
  }

  /** Keeps the bags and seats loaded for an offer, for as long as the offer. */
  setAncillaries(id: string, options: AncillaryOption[]) {
    const entry = this.#entry(id);
    if (entry) entry.ancillaries = options;
  }

  getAncillaries(id: string): AncillaryOption[] | undefined {
    return this.#entry(id)?.ancillaries;
  }

  #entry(id: string): Entry | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry;
  }

  #prune() {
    const now = Date.now();
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt < now) this.#entries.delete(id);
    }
  }
}
