import { OVER } from './config.js';

// The fallback suggests addresses and account types only. Never accept its
// reported balances, tags or any input to the supply or bridge calculations.
export const baseDiscoveryUrl = 'https://api.gopluslabs.io/api/v1/token_security/8453?contract_addresses=' + OVER.tokens.base;

export async function baseHolders(data, readBalances) {
  const list = data?.code === 1 && data.result?.[OVER.tokens.base]?.holders;
  if (!Array.isArray(list) || !list.length) throw new Error('No Base holder candidates');
  const seen = new Set(), candidates = [];
  for (const item of list.slice(0, 10)) {
    const address = String(item?.address).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address) || seen.has(address) || ![0, 1, '0', '1'].includes(item.is_contract)) continue;
    seen.add(address);
    candidates.push({ address, contract: Number(item.is_contract) === 1, name: null });
  }
  if (!candidates.length) throw new Error('Invalid Base holder candidates');
  const balances = await readBalances(candidates.map(h => h.address));
  if (balances.length !== candidates.length || balances.some(n => !Number.isFinite(n) || n < 0 || n > OVER.maxSupply)) {
    throw new Error('Incomplete Base balances');
  }
  const holders = candidates.map((h, i) => ({ ...h, tokens: balances[i] })).filter(h => h.tokens > 0);
  if (!holders.length) throw new Error('No Base holders verified');
  return holders.sort((a, b) => b.tokens - a.tokens);
}
