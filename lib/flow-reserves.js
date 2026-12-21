// Canonical USDC awaiting execution is outside the three bankroll compartments.
// The supplemental comparison reads the two SafeBoxes at the same blocks as the balances.
import { HOUSE, OVER } from './config.js';

const chains = Object.keys(OVER.buybackContracts);
const uint = /^0x[0-9a-f]{64}$/i;
const balanceCall = address => '0x70a08231' + address.slice(2).padStart(64, '0');

export async function collectFlowReserves(opening, closing, rpc) {
  async function endpoint(row) {
    const evidence = row?.houseTransfers ?? { asOf: row?.moneyAsOf, blocks: row?.moneyBlocks };
    if (!Number.isSafeInteger(evidence?.asOf) || (row.moneyAsOf ?? evidence.asOf) !== evidence.asOf ||
        Math.floor(evidence.asOf / 86400) !== Date.parse(row.date) / 86400000) throw new Error('missing matching balance checkpoint');
    const entries = await Promise.all(chains.map(async chain => {
      const pin = evidence.blocks?.[chain];
      if (!Number.isSafeInteger(pin?.number) || pin.number < 0 || !uint.test(pin.hash)) throw new Error(chain + ': missing block');
      const tag = '0x' + pin.number.toString(16);
      const header = await rpc(chain, 'eth_getBlockByNumber', [tag, false]);
      if (header?.hash?.toLowerCase() !== pin.hash.toLowerCase() || Number(header.number) !== pin.number) throw new Error(chain + ': mismatched block');
      const [token] = HOUSE.tokens[chain].stable.USDC;
      const raw = await rpc(chain, 'eth_call', [{ to: token, data: balanceCall(OVER.buybackContracts[chain]) }, tag]);
      if (!uint.test(raw) || BigInt(raw) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(chain + ': invalid USDC balance');
      return [chain, { block: pin.number, hash: pin.hash, usdcRaw: Number(BigInt(raw)) }];
    }));
    return { day: row.date, asOf: evidence.asOf, chains: Object.fromEntries(entries) };
  }
  const [from, to] = await Promise.all([endpoint(opening), endpoint(closing)]);
  return { from, to };
}

export function reserveAdjustment(flow, evidence) {
  function balance(endpoint, day, sampled) {
    if (!Number.isSafeInteger(sampled) || sampled !== endpoint?.asOf || Date.parse(endpoint.day) / 1000 !== day) return null;
    const amounts = chains.map(chain => endpoint.chains?.[chain]?.usdcRaw);
    if (!amounts.every(v => Number.isSafeInteger(v) && v >= 0)) return null;
    const total = amounts.reduce((a, b) => a + b, 0);
    return Number.isSafeInteger(total) ? total : null;
  }
  const from = balance(evidence?.from, flow.from, flow.fromTime), to = balance(evidence?.to, flow.to, flow.toTime);
  if (from === null || to === null) return null;
  const change = (to - from) / 1e6;
  return { change, difference: flow.other + change };
}
