import { ok } from './format.js';
import { OVER } from './config.js';

// Ethereum holds the fixed issuance. The other contracts represent tokens
// locked on Ethereum. A lock and its corresponding mint can straddle a read.
export function supplyAccounting(chains) {
  const max = OVER.maxSupply;
  let burned = 0, remote = 0;
  for (const name of Object.keys(OVER.tokens)) {
    const c = chains?.[name];
    if (![c?.total, c?.dead, c?.locked].every(n => ok(n) && n >= 0) || c.dead + c.locked > c.total) {
      throw new Error(`${name}: invalid supply balances`);
    }
    if (name !== 'ethereum') remote += c.total;
    burned += c.dead;
  }
  if (chains.ethereum.total !== max) throw new Error('Unexpected Ethereum issuance');
  const locked = chains.ethereum.locked;
  // Inputs are read to six decimals. Retain the sign, including when a
  // remote chain's finalized block is ahead of the Ethereum reading.
  const bridgeGap = Number((locked - remote).toFixed(6));
  if (Math.abs(bridgeGap) > Math.max(1000, remote * 0.005)) {
    throw new Error(`bridge check failed: ${locked} locked on Ethereum vs ${remote} on the other chains`);
  }
  burned = Number(burned.toFixed(6));
  if (burned >= max) throw new Error('Burn balances exceed available supply');
  return { max, burned, circulating: max - burned, bridgeGap };
}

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
