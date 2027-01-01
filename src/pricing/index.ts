import * as rates from './rates.json';
import { costOf, costOfBucket, fmtCost, resolveRate, validateTable } from './engine';
import { BillingBucket, CostBreakdown, RateTable, ResolvedRate } from './types';

/** The rate table shipped with the extension. */
export const RATES = rates as RateTable;

export { fmtCost, validateTable };
export * from './types';

/** Itemised cost of one bucket, priced against the shipped table. */
export function costOfOne(bucket: BillingBucket): CostBreakdown {
  return costOfBucket(RATES, bucket);
}

/** Itemised cost of many buckets, priced against the shipped table. */
export function cost(buckets: BillingBucket[]): CostBreakdown {
  return costOf(RATES, buckets);
}

/** Total dollars for a set of buckets — the common case at call sites. */
export function calcCost(buckets: BillingBucket[]): number {
  return costOf(RATES, buckets).total;
}

/** Per-token rates for a model, for display in the UI. */
export function modelRate(
  model: string,
  opts: { date?: string; speed?: string; serviceTier?: string } = {}
): ResolvedRate {
  return resolveRate(RATES, model, opts);
}

/** Date the shipped rate data was last reviewed, for the "pricing as of" stamp. */
export function pricingAsOf(): string {
  return RATES.pricingAsOf;
}
