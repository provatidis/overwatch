# OVER watch

A live tracker for [Overtime](https://www.overtime.io/) ($OVER): the house's money, the house result, buybacks and buyback yield, supply and free float, DEX liquidity and governance votes, with five thesis checks summed up under the headline.

[overwatch.day](https://overwatch.day/)

## How it works

A GitHub Action (`.github/workflows/snapshot.yml`) runs `scripts/snapshot.mjs` once a day, and whenever the script or `lib/` changes. GitHub starts scheduled runs hours late and can drop one, and a late start has slipped past midnight UTC and left a date without a reading. So the workflow asks for a start every two hours, and its first job (`scripts/due.mjs`, rules in `lib/schedule.js`) decides what each start does. The first start after 03:30 UTC takes the day's reading; the wait gives DefiLlama time to finish the figures for the day that closed. Later starts stop at that first job, unless a source failed in the reading or GitHub's build of the page from the newest commit failed, and then they take the reading again. A push or a manual start always takes one, and so does a start whose first job fails before it can decide. Each run replaces its date's row in the history, so there is still one reading per day. It collects:

- **House result, buybacks and treasury** from DefiLlama's public API. The revenue and buyback feeds must each contain one valid value for every one of the last 90 complete UTC dates through yesterday. A missing, invalid or repeated day leaves that source stale and suspends the dependent checks. An explicit zero remains valid.
- **Betting money** straight from the sportsbook's USDC and OVER pools on Optimism, Arbitrum and Base: every round's pool (current, later and the default pool that takes futures and parlays spanning rounds) plus the house's share of open bets (what each bet holds minus the bettor's stake). Every listed bet is read, in batches through Multicall3. The bankroll, the money reconciliation and the house's OVER all use this figure; history rows from before 21 Nov 2026 counted only the current round's pool and are left out of comparisons.
- **The rest of the house's money**, read onchain: the treasury wallets' stablecoins, ETH (native and wrapped) and BTC on all four chains (DefiLlama's treasury doesn't cover Base); the same coins in Overtime's admin multisigs, which DefiLlama doesn't list as treasury (their stablecoins grew by a few hundred dollars a day through late 2026; where that comes from hasn't been traced); the sportsbook's ETH and BTC pools, which the treasury also funds alone; and the casino games' and Speed Markets' bankrolls, including their OVER. ETH and BTC are kept in coins, with the day's prices from DefiLlama's coins API alongside.
- **Who controls the pools.** The betting pools (USDC, OVER, ETH and BTC) are upgradeable (EIP-1967) proxies. Their code and the owner of their upgrade key are read daily.
- **Supply** straight from the OVER contracts on Ethereum, Optimism, Arbitrum and Base through public RPCs, with the top holders from Blockscout to find the Chainlink bridge pool on Ethereum. Blockscout's public explorers now block scripts on some chains (Arbitrum and Base), so the job also takes an optional `BLOCKSCOUT_API_KEY` repo secret (free at dev.blockscout.com) and then uses Blockscout's keyed API first, sending the key in a header and keeping it out of logs. **Overtime's admin multisigs** (the wallets holding each chain's betting-pool upgrade key, found onchain daily) count as the house's OVER alongside the treasury wallets, betting pools, casino and Speed Markets: DefiLlama doesn't count them as treasury, but Overtime controls them, so they aren't free float here. The holders table combines each ordinary wallet's OVER across all four chains (read directly from each chain, so Base counts even without Base's holder list), and labels Overtime's admin multisig (read onchain as the owner of the pools' upgrade key), DEX pools and Safe multisigs, and says which chains it covers.
- **Partial Base holders.** When Blockscout cannot return the list, [GoPlus](https://docs.gopluslabs.io/reference/tokensecurityusingget_1) supplies up to ten candidate addresses and account types. The job checks each balance on Base at the snapshot block. Only positive balances appear. The page labels this coverage as partial. These candidates have no role in calculating supply or the bridge balance.
- **THALES swap contracts.** Holders of THALES, the token OVER replaced, trade it in for OVER at Overtime's `ThalesToOverMigration` contract on each chain. Overtime's multisigs own those contracts and the treasury refills them, so the OVER waiting in them counts as the house's, not as free float, and only what is paid out to swappers counts as outflow. Addresses are in `OVER.swapContracts`, taken from Overtime's own app source. History rows from 16 Dec 2026 on (definition 5) include them.
- **Treasury multisigs found later.** A sweep of the top-holder lists on 16 Dec 2026 found a Safe on Arbitrum with the same six signers and 3-of-6 threshold as the Ethereum treasury Safe; DefiLlama's Overtime treasury list has it too. Its OVER counts as treasury OVER from definition 6 (`OVER.treasuryLater`), and its stablecoins and ETH count in the bankroll from wallet list 2 (`BANK`, below). Checking DefiLlama's list the same day turned up a second one, a Safe on Optimism with the same signers that holds stablecoins and ETH but no OVER, and showed that the three admin multisigs hold stablecoins too. Those four wallets count in the bankroll from wallet list 3 (`HOUSE.walletsLater`).
- **Buyback inventory** is the OVER balance of the SafeBox buyback contracts on Optimism and Base. Estimated free float equals circulating supply less house holdings and this inventory. A purchase removes OVER from estimated float when the SafeBox receives it. Moving those tokens to treasury or burning them from treasury leaves estimated float unchanged. Buyback spend continues to come from the swap data.
- **Liquidity** from DexScreener.
- **Governance** from the `thalesgov.eth` space on Snapshot.
- **Price and market cap** from CoinGecko.

Each run updates `data/latest.json` and the full archive in `data/history.json`. It also writes `data/browser-history.json`, which carries the historical chart figures and the evidence for the current comparison. The page loads the latest snapshot and this compact history, then fetches a live price. If the snapshot is missing, it falls back to DefiLlama for the core charts.

### House transfer evidence

The collector pins balances to a finalized block on each of the four chains and records the block number and hash. The next scan starts one block later. On Optimism and Base, a purchase requires a `BuybackExecuted` event from the configured SafeBox and a matching OVER receipt in that transaction. The reader reconciles all SafeBox movements to the exact balance at both boundaries. It credits transfers to burn addresses only when the tokens came from a tracked house address. Registered bridge pools are identified separately. Token amounts in the transfer history use integer strings in the token’s smallest unit.

Replay the original three published checkpoints against historical chain state with `node scripts/verify-house-history.mjs 2026-11-23 2026-11-25`. The histories retain raw SafeBox balances, cumulative purchase and house burn amounts, and the receipts for each interval. Each row keeps its definition number (`def`), and the replay counts the THALES swap contracts only for rows published with definition 5 or later, and the Arbitrum treasury Safe from definition 6.

Both the check and GitHub alerts link the treasury, admin, SafeBox and THALES swap contract movements and buyback receipts. Payouts from the swap contracts are many small transfers, so they are totalled on one line with their receipts folded away, like the purchases.

When OVER leaves a house wallet for an address that isn't on the house list, the job looks up who controls the recipient: its `owner()`, the owner of its upgrade key if it is a proxy, or its signers if it is a Safe. If that is the treasury, the chain's admin multisig, or enough of Overtime's own multisig signers to move the Safe alone, the receipt says "Transfer to an address Overtime controls" and the check and the alert say how much went that way. The label changes no figure: the transfer still counts as outflow until the address is added to the house list in `lib/config.js`. A failed lookup leaves the receipts unlabelled.

The holders table uses the same signer list (`control.signers` in the snapshot) to mark ordinary wallets that also sign for Overtime's treasury or admin multisigs, and says how much OVER they hold. They are not the multisigs themselves, so their OVER stays in the free float. They show estimated free-float changes since the prior reading and across the grade’s window. The pool and games breakdown explains the operating balances outside that wallet list. An incomplete scan withholds the grade. The next successful run scans from the last complete checkpoint. A change to the tracked custody wallets starts a new comparison series, and readings made under an earlier definition of the house's OVER are never compared with later ones. Adding the swap contracts on 16 Dec 2026 restarted it that day.

### How the numbers are kept honest

- **Finalized blocks.** Each chain must supply a valid finalized header no more than an hour old or 60 seconds ahead of the reading. The job tries the next provider on an invalid reply. If it cannot verify all four chains, it marks previous balances stale and keeps any verified reading already saved for that date. Independent feeds still refresh. The next scheduled start retries.
- **Completed days only.** DefiLlama pulls Overtime hourly and files each day under its UTC start, so the newest entry is today so far. Revenue and buyback-spend checks stop at the last full day. The house outflow check uses onchain readings at the recorded block boundaries.
- **One measure at a time.** On 21 Jul 2026 (OIP-265) DefiLlama switched from counting fees and the SafeBox share of profitable pool rounds to the full betting result. The house-result trend check stays “Not comparable yet” until a 90-day window and the 90 days before it both fall after the switch (17 Jan 2027). Bars that mix both measures are starred.
- **Failures never look like events.** Every onchain read must succeed (a failed balance read never counts as zero), the Ethereum bridge balance must reconcile within the tolerance below, and circulating supply must stay under the maximum. A source that fails is carried over from the last good snapshot with its own “as of” date, the page says so, and checks that depend on it are marked stale and never alert.
- **Who voted.** Each governance row says whether the vote was cast with the council’s TC-NFTs or with OVER.
- **Replies are checked, not trusted.** A daily series that comes back empty, shorter than before or more than three days old counts as a failed read. So does an empty proposal list, and new-vote alerts only fire for proposals created after the last good governance read.

The first two comparable inventory-adjusted float readings are from 23 and 24 November 2026. Historical OVER balances were read on Optimism at blocks [159922978](https://optimistic.etherscan.io/block/159922978) and [159966609](https://optimistic.etherscan.io/block/159966609), and on Base at [61271796](https://basescan.org/block/61271796) and [61708101](https://basescan.org/block/61708101). At the original 14:53 UTC reading on the 24th, the two SafeBoxes held 3,064 OVER in total, down from 569,517. Estimated free float rose by 24,445 OVER (+0.07%). A new run on the same date can update the daily reading.

### Burn balances and bridge timing

Burned OVER is the sum of the zero and dead address balances on Ethereum, Optimism, Arbitrum and Base. Circulating supply is the fixed Ethereum issuance of 69,420,000 OVER less those balances. Estimated free float and the Overtime comparison use this same supply. House-funded burns for the outflow grade are still identified by transaction receipts.

The snapshot records `bridgeGap` as Ethereum escrow minus the combined supply on the other three chains. A positive gap means more tokens are locked than represented there. Transfers in transit and different block times can cause either sign. The supply table shows an adjustment when the gap rounds to at least one OVER. If its absolute size exceeds the greater of 1,000 OVER and 0.5% of remote supply, or Ethereum issuance has changed, the reading fails and the last good figures remain visible.

Run `node scripts/verify-burn-history.mjs` in a full Git clone to replay the 30 original daily snapshots through 21 December 2026. Six dates needed corrections to burns, circulating supply and, where available, estimated float. The audit uses the final published reading on each date, preserving actual burns and the original transfer receipts.

### Comparing Overtime’s dashboard

The [Overtime dashboard](https://www.overtimemarkets.xyz/dashboard) includes SafeBox inventory in burned OVER and subtracts it from remaining supply. OVER watch shows those equivalents beside its own figures using the same snapshot. They disappear if either balance failed to refresh. Inventory is already excluded from estimated free float.

The weekly comparison uses the 18 closed rounds shown on [Overtime’s weekly dashboard](https://www.overtimemarkets.xyz/dashboard?tab=weekly). A round starts Monday at 15:08:31 UTC according to `getRoundStartTime(134)` on the [Optimism USDC pool](https://optimistic.etherscan.io/address/0x0fe1044Fc8C05482102Db14368fE88791E9B8698#readProxyContract). The dashboard displays 15:08. Its reported revenue includes the sportsbook pool result and ticket fees, plus casino and Speed Markets results. The Watch column starts at midnight on the same Monday and uses seven complete UTC days of [DefiLlama revenue](https://github.com/DefiLlama/dimension-adapters/tree/master/dexs/thales), after free-bet winnings and tracked referral fees. Both the accounting and the cutoff can change the comparison. The 90-day grade and alerts use the same series as before.

**Official results.** Direct dashboard requests require a key and the hosted runner could not read the public site unattended. The first reading covers rounds 117–134 on 21 December 2026. A closed round enters the table automatically. Until a reviewer imports its published result, revenue stays blank, both shortfall counts exclude it and the job warns.

**Contract comparison.** The daily job collects SafeBox `BuybackExecuted` events from Optimism and Base for each complete UTC date, including days when the feed reports zero. The two Mondays are split at 15:08:31 UTC, including the opening cutoff and excluding the closing one. Each round needs both chains on all eight dates and positive spend to count. The table shows how many dates have been checked. The comparison covers these two contracts only.

The first 133 closed dates (10 August through 20 December 2026) include 1,539 Optimism events. For older dates without a full Base log scan, `baseSource: "lastBuyback"` records a zero inferred from contract state. The [Base proxy](https://basescan.org/address/0xd5679539c29eebe69347ace5deef867b19dba7b7#code) reported the same [implementation](https://basescan.org/address/0xc6aa8963179fb1f6a9276919e75afdafdfe80afa#code) and a zero last-buyback timestamp at blocks 49,765,326 and 73,104,121. The implementation sets that timestamp on execution. `node scripts/verify-round-baseline.mjs` checks the boundaries and the retained amounts using archive RPCs. The daily reader replaces these historical estimates with event scans as capacity allows. New dates require event scans.

**Feed comparison.** For Tuesday through Sunday the feed uses [DefiLlama’s daily holders revenue](https://api.llama.fi/summary/fees/overtime?dataType=dailyHoldersRevenue) across chains. The Monday splits use the same cutoff, with an explicit, reconciled zero in the chain breakdown allowing a skip for that chain. The combined amount is rounded once to the feed’s precision. Each side of the split retains six USDC decimals. The page lists daily differences and excludes affected rounds from the feed count. The independent contract count still includes a round when both tracked contracts and official revenue are available.

`node scripts/rounds.mjs` saves each completed boundary and date atomically to `data/rounds.json`. It prioritizes new cutoffs and dates, checks up to four full dates per run, and revisits a disagreement after a week or when the reported amount changes. A failed or timed-out step warns in GitHub Actions. Saved progress survives the interruption.

#### Import published weekly results

1. Run `node scripts/weekly-revenue.mjs --bookmark > /tmp/overwatch-bookmark.html`. Open the file and drag the link to your bookmarks bar.
2. Open the [weekly dashboard](https://www.overtimemarkets.xyz/dashboard?tab=weekly) in English. When the latest chart loads, use the bookmark. It selects the 18 closed weeks and downloads their dated revenue headlines as JSON. Keep the export outside the repository.
3. For a local review, run `node scripts/weekly-revenue.mjs --import /path/to/export.json` and inspect the diff. To propose the figures on GitHub, run `node scripts/weekly-revenue.mjs --review /path/to/export.json` with an authenticated GitHub CLI. It compares the export to remote `main` and opens a draft PR limited to `data/rounds.json`. An unchanged reading creates no PR.
4. If a previously published figure changed, both commands stop and list the affected rounds. Check each amount against the dashboard. Run `node scripts/weekly-revenue.mjs --review /path/to/export.json --include-revisions` to propose corrections on a separate branch, even if no new round closed. The draft lists the previous and proposed USD amounts alongside any new results. Retry with the same command and export after a network interruption.

The importer checks the source, cutoff, titles, dates, closed status, signed amounts and overlap with earlier readings. Those checks also apply to revisions. The previous text import remains available with `node scripts/rounds.mjs /path/to/round.txt`. Copy the English page from the Monday cutoff through the headline revenue of the next closed round. Several files can be given in chronological order.

### Where the money went

Since OIP-265 the house's money sits in three places, all funded by the treasury: the treasury wallets (counted together with Overtime's admin multisigs), the betting pools (USDC, ETH and BTC; every round's pool plus the house's share of open bets, never the bettors' stakes) and the casino games' and Speed Markets' bankrolls. DefiLlama's house result counts what all of them win and lose. Each day's reading goes into `history.json`, with ETH and BTC in coins.

The house's money is valued with one ETH price and one BTC price, the latest reading's, on every date, so only coins won, lost or spent move it, never their market price. A swap between ETH and stablecoins shows only by what it gained or lost.

The list of wallets behind the treasury figure has a version, `BANK` in `lib/config.js`, saved on each history row as `bank` (1 when absent). When wallets join the list, the next run brings the earlier readings onto it: the job reads each wallet at each earlier row's own pinned block, after checking the block's saved hash, and adds what it held then to that row's treasury figures. These reads go to providers that serve old state first, since several of the everyday ones refuse them. `data/bankroll-fill.json` logs every figure added and the block it was read at, so anyone with an archive node can check them. A row that can't be read keeps its old list and is left out of the bankroll comparison until a later run fills it in, so readings taken with two different wallet lists are never compared. The added figures go onto rounded ones, so a filled row can differ from a same-day reading by a dollar or a thousandth of a coin.

The reconciliation shows up to 30 days once there are two comparable balance readings at least seven days apart. Expected change is the daily house result less reported buybacks. The unreconciled difference is the change in tracked balances less that expectation. The page shows each compartment and the three consecutive-reading intervals with the largest differences by absolute value. A missing reading can make an interval longer than one day. The bankroll grade keeps its original balance definition.

Balances are sampled during the day, at each chain’s block. DefiLlama’s complete days run from midnight UTC on the first date up to midnight UTC on the last date. The daily series cannot allocate the opening and closing hours precisely. Open bets may settle during those hours. Transfers between tracked compartments cancel in aggregate. Moving money into an untracked asset or account can also affect the difference.

Each feed uses its own last successful read to determine which UTC days are complete. If an update fails after midnight, the unfinished day in the cached response remains excluded. A gap in either daily series withholds the reconciliation until the missing day is available. The separate buyback rate uses the last complete day of the buyback feed.

The supplemental comparison adds the change in canonical USDC held by the Optimism and Base buyback contracts. This distinguishes cash waiting for execution from the cost of purchases already reported. It requires both SafeBoxes at both balance checkpoints. The collector verifies each block number and hash against the saved checkpoint and stores the raw six-decimal USDC amounts in `latest.json → flowReserves`. A missing checkpoint or failed read leaves the supplement unavailable.

When an OVER log scan fails but the bankroll was read at finalized blocks, the job saves just the Optimism and Base block numbers and hashes in `history.json → moneyBlocks`. This lets it verify the USDC comparison independently. The House OVER check still needs the transfer logs.

#### 21 December 2026 reconciliation

The 07:52 and 10:58 UTC readings on 21 December used the same $190,606 reported house result and $65,000 of reported buybacks for the 28 UTC days starting 23 November. The $125,606 expected change stayed fixed. The opening balance snapshot ran on 23 November at 14:38 UTC. [Opening and closing balance history](https://github.com/provatidis/overwatch/blob/a72565a2ff4f83634371ae6b225f2e03b03a8001/data/history.json)

| 23 Nov to 21 Dec, USD | 07:52 UTC close | 10:58 UTC close |
| --- | ---: | ---: |
| Treasury and admin change | +99,604 | +39,530 |
| Betting pools change | −39,174 | −14,899 |
| Casino and Speed Markets change | +730 | +817 |
| Combined balance change | +61,160 | +25,448 |
| Unreconciled difference | −64,446 | −100,158 |
| Change in unspent SafeBox USDC since 23 Nov | −4,400 | +25,400 |
| Difference including SafeBox USDC | −68,846 | −74,758 |

The $35,712 revision includes two transfers of 30,000 USDC each from the treasury. At 09:53 UTC the Base treasury funded its round 103 USDC pool. That moved money between two tracked compartments. At 10:03 UTC the Optimism treasury funded its SafeBox. Its reserve grew by 29,800 USDC between the two readings. The difference including SafeBox USDC changed by $5,912. Each calculation uses its own closing ETH and BTC prices to value both endpoints. [Base pool receipt](https://basescan.org/tx/0x2baa7441d563143432f5732758c13ceee9e77351b6b01c031e80c14b5ec7f913) · [Optimism SafeBox receipt](https://optimistic.etherscan.io/tx/0xc4f76a9e7fa570fe0f0337a7710dd87bbce1587ca8db51803f5688d09dbf2c23) · [07:52 snapshot](https://github.com/provatidis/overwatch/blob/798464d58025f67557505bbde4c54b086a59bf7d/data/latest.json) · [10:58 snapshot and round 103 pool address](https://github.com/provatidis/overwatch/blob/a72565a2ff4f83634371ae6b225f2e03b03a8001/data/latest.json)

To reproduce the reserve adjustment, call canonical USDC’s `balanceOf` on each SafeBox at the three saved block numbers in chronological order. Optimism blocks 159922978, 161119918 and 161125488 yield 10,644.332930, 6,244.332930 and 36,044.332930 USDC. Base blocks 61271796, 73239490 and 73295035 yield 3.067596 USDC each. At **10:58 UTC** the reserve change accounted for $25,400 of the $100,158 gap. The remaining $74,758 at that reading has no verified expense attribution. The largest differences between consecutive balance readings were +$206,734 from 14–16 December, −$135,605 from 29–30 November and −$62,409 from 13–14 December. There was no complete 15 December balance reading. [Token and SafeBox addresses](lib/config.js)

The [18:44 UTC reading](https://github.com/provatidis/overwatch/blob/d69cc4c99570dec4a2e890d50cee9cb766af2d9c/data/latest.json) reported a stale finalized Base block. Its balance figures imply an unadjusted gap of $123,142, but no matching finalized checkpoints were available to verify the reserves. The 10:58 UTC adjustment applies only to the earlier reading.

## Alerts

Each check remembers its last fresh grade through a failed or incomplete reading. Once the source recovers, the job compares against that grade so a deterioration or recovery during the outage can still trigger the appropriate alert. Buyback increases use the last valid rate ratio.

Five checks run every day: the house bankroll, the house-result trend, **buyback cover** (the 90-day house result divided by buybacks: Healthy from 1.5×, Alert below 1×, with 30 and 7 days and the weekly record since the method change shown for context, since a sportsbook's week is noisy), the **buyback rate** (last 7 days against the 30 before; a cut or a pause turns it amber or red) and **estimated net house outflow**. The last check compares operating holdings plus SafeBox inventory against a reading about seven days earlier, or the first comparable reading while history builds. Net outflow equals the decrease in those holdings, plus executed purchases, less burns from tracked house addresses. The grade is relative to starting operating holdings. Betting pools include the house’s share of open tickets, so settlement can move the estimate. A house bridge transfer still in transit can also affect the endpoint balances. A line under the headline sums up all five, worst first, and each check opens with one line on why it matters, for readers new to the case.

When a thesis check gets worse (Healthy → Watch → Alert), the job opens an issue in this repo, and it closes that issue when the check is Healthy again. A check that starts out at Watch or Alert, the first time it's comparable, opens one too. Checks running on stale data never alert. House outflow alerts include the verified receipts, dated free-float changes and the house wallets that moved since the last reading. A buyback raise of 20% or more gets its own one-off issue. A change to a betting pool's code, or to who holds its upgrade key, opens one issue listing every change that day. It also opens an issue for every new Snapshot vote, saying who votes on it. GitHub emails you about new issues in your own repos, so watching the repo is enough.

## Tuning

- Check thresholds: `THRESHOLDS` in `lib/config.js`.
- Betting pools read onchain: `OVER.bettingPools` (USDC), `OVER.overPools` (OVER) and `HOUSE.otherPools` (ETH and BTC) in `lib/config.js`; casino and Speed Markets contracts and the tokens counted: `HOUSE.games` and `HOUSE.tokens`.
- Treasury wallets counted in the supply panel: `OVER.treasury` in `lib/config.js`. If the panel's note shows a big gap between DefiLlama's own-token value and the treasury figure, a wallet is missing.
- Run the job by hand: Actions → Daily snapshot → Run workflow.

## Tests

```sh
npm test
```

Node's built-in test runner, no dependencies. `test/metrics.test.js` covers the checks, buyback cover's history and the money reconciliation. `test/snapshot.test.js` runs the real snapshot job day by day against a fake world (`test/fake-world.js`) and stages every failure found so far: empty, short or stale replies, a down feed, a bridge mismatch, a failed pool read, a failed read of the casino or a price feed, an empty proposal list, buyback cuts and raises, OVER leaving the house and alerts closing themselves. `test/schedule.test.js` covers which scheduled starts take a reading. Tests run on every push, and the daily job runs them first, so a broken change never publishes data.

## Local preview

Plain HTML, CSS and JavaScript modules; no build step or dependencies.

```sh
python3 -m http.server 8765 --bind 127.0.0.1   # page
node scripts/snapshot.mjs                       # refresh data/ (Node 20+)
```

Open http://127.0.0.1:8765. The home links point at provatidis.com, so they only resolve once deployed.

## Brand

The mark is a stopwatch drawn as the O of OVER, its hand just past twelve. Colors: night ink `#0e1511`, chalk `#f2f3ec`, floodlight lime `#c6f05b` (deep lime `#4f7a16` on light backgrounds). Type: Inter Tight, with Instrument Serif italic for *watch*, both served from `assets/fonts` under the SIL Open Font License. Charts keep a separate blue and orange pair that passes colorblind checks.

## License

Code: [MIT](LICENSE), © 2026 Apostolos Provatidis.

Data in `data/` comes from DefiLlama, CoinGecko, DexScreener, Snapshot and public blockchain reads, and stays under those sources' own terms. Fonts in `assets/fonts` are under the SIL Open Font License (`assets/fonts/LICENSE.txt`).

I hold a small OVER position. Not financial advice.
