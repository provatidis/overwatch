import { ok } from './format.js';

// Overtime counts OVER already bought and held in its buyback contracts toward its burn total.
export function dashboardBurnComparison(snapshot) {
  const { supply, sources, generatedAt } = snapshot || {};
  if (!supply || !Number.isSafeInteger(generatedAt) || generatedAt <= 0) return null;
  for (const name of ['supply', 'buybackInventory']) {
    const source = sources?.[name];
    if (source?.ok !== true || source.asOf !== generatedAt) return null;
  }

  const { burned, circulating, max, buybackInventory } = supply;
  if (![burned, circulating, max, buybackInventory].every(value => ok(value) && value >= 0)) return null;
  if (max === 0 || buybackInventory > circulating) return null;
  if (Math.abs(burned + circulating - max) > max * Number.EPSILON) return null;

  return { burned: burned + buybackInventory, remaining: circulating - buybackInventory };
}
