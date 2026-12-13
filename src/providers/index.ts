// Builds every provider from environment variables. A provider whose credentials are
// missing is still listed, marked as not configured, with the variables to set.

import type { BookingProvider } from '../booking/types.ts';
import type { FetchFn } from '../http.ts';
import { AmadeusClient, readAmadeusConfig } from './amadeus/client.ts';
import { AmadeusProvider } from './amadeus/provider.ts';
import { MockProvider } from './mock/mock-provider.ts';
import { PkfareClient, readPkfareConfig } from './pkfare/client.ts';
import { PkfareProvider } from './pkfare/provider.ts';

export interface ProviderEntry {
  name: string;
  label: string;
  /** Undefined when the provider is not configured. */
  provider?: BookingProvider;
  /** Environment variables still to set. */
  missing: string[];
}

export function createProviders(env: Record<string, string | undefined>, fetchFn: FetchFn = fetch): ProviderEntry[] {
  const pkfare = readPkfareConfig(env);
  const amadeus = readAmadeusConfig(env);
  return [
    {
      name: 'pkfare',
      label: 'PKFare',
      provider: pkfare.config && new PkfareProvider(new PkfareClient(pkfare.config, fetchFn)),
      missing: pkfare.missing,
    },
    {
      name: 'amadeus',
      label: 'Amadeus',
      provider: amadeus.config && new AmadeusProvider(new AmadeusClient(amadeus.config, fetchFn)),
      missing: amadeus.missing,
    },
    { name: 'mock', label: 'Mock', provider: new MockProvider(), missing: [] },
  ];
}
