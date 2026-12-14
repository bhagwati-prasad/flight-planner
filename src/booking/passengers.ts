import type { Passenger } from './types.ts';

export interface NumberedPassenger extends Passenger {
  /** 1-based position: adults first, then children, then infants. */
  index: number;
  /** For infants: index of the adult they travel with. */
  adultIndex?: number;
}

/**
 * Puts passengers in a fixed order (adults, children, infants), numbers them from 1,
 * and pairs the n-th infant with the n-th adult.
 */
export function numberPassengers(passengers: Passenger[]): NumberedPassenger[] {
  const adults = passengers.filter((p) => p.type === 'ADT');
  const children = passengers.filter((p) => p.type === 'CHD');
  const infants = passengers.filter((p) => p.type === 'INF');
  const numbered: NumberedPassenger[] = [...adults, ...children].map((p, i) => ({ ...p, index: i + 1 }));
  infants.forEach((p, i) => {
    numbered.push({ ...p, index: numbered.length + 1, adultIndex: i + 1 });
  });
  return numbered;
}
