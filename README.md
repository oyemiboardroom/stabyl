# Stabyl GL Console (demo)

Demo staging console and posting API for posting Stabyl transactions to **Microsoft Dynamics 365 Business Central + Binary Stream MEM**. It implements the five Oyemi Boardroom posting guides (OTC, Treasury revenue, cNGN, Stabyl Pro, Rebalancing). By default the Business Central hop is **simulated** and nothing leaves your machine. With `BC_MODE=live` it posts to a real BC environment (see [docs/BC-SETUP.md](docs/BC-SETUP.md)).

```
Stabyl platform ──POST /api/v1/events──▶ posting rules ──▶ staged journal (draft)
                                         (guide steps)      balanced per company, dimensions checked
        checker approves (maker-checker) ──▶ queued ──▶ BC $batch (simulated) ──▶ posted | failed
```

## Run

```bash
npm install
npm run dev          # API on :8787 + console on http://localhost:5173 (hot reload)
# or
npm start            # build once, then serve console + API on http://localhost:8787
npm run test:engine  # checks the engine against the worked figures in the guides
```

Sign in to use the console (see **Users and sign-in** below); platforms call the API with the technical user's key (`Authorization: Bearer stb_tech_…`). Demo data is re-seeded with **Reset demo data** on the Overview, or `POST /api/v1/admin/reset`. It is stored in `server/data/db.json`.

## What's in the demo

| Page | What it shows |
| --- | --- |
| Overview | Pipeline counts, recent journals, daily client-funds controls (OTC naira; Pro by asset), intercompany and FX residual controls (pairs that don't agree, journals posted in one company only, foreign-currency accounts left with an LCY residual), BC connection |
| Staging queue | Filter, select, bulk approve / post / reject |
| Journal detail | Documents per BC company in LCY with source amounts and dimensions, trade economics, the exact BC `$batch` request and response, audit trail |
| New entry | Pick any of 55 platform events (or a manual journal). A form is generated from each rule's sample payload, with a live dry-run preview and a curl equivalent |
| Balances / history / trial balance | Per company in LCY, plus a group management view at the closing rate with the intercompany accounts (13010 total: 13011–13016) eliminated. Stabyl Payments holds its balances with Settyl (13013 / 13014) and its recharge cost in NGN: the group view translates them from their NGN amount at the same closing rate as Settyl's side, so they eliminate, and puts the rest (with their month-end revaluation) on 79020 as unrealised FX. Any difference left shows as IC-DIFF, an exception to investigate |
| Accounts & rules | Chart of accounts, rule catalog (Dr/Cr per company) and dimensions |
| Settings | Tabs: Rates (daily rates and rate history), Business Central (posting-date window, maker-checker), OTC charges, Bridge & Augustus (order form, Schedule A), Transfer pricing, Pro & cNGN |
| Posting API | Endpoint reference, request console, simulated BC request log |

### Users and sign-in

Everyone signs in with a username and password; sessions last 12 hours. Roles:

| Role | May |
|---|---|
| Maker | stage and correct entries, and the day-to-day work (clients, statements, matching) |
| Checker | what a maker does, and approve, reject and post others' journals (maker-checker: never their own) |
| Admin | manage users (**Users** in the sidebar) and change settings (rates, charges, BC and control settings, reset and clear) |
| Technical (API) | everything except managing users; it signs in with an API key and may approve its own journals: `"direct": true` on `POST /api/v1/events` (or `/events/batch`) stages, approves and posts to BC in one call |

On first start the server creates `admin`, `tunde.bakare` (checker), `ada.okonkwo` (maker) and the technical user `stabyl-platform`, and prints each person's temporary password once to its log (locally the terminal; on Vercel the function's runtime logs). Each must choose a password (10+ characters) at first sign-in. The admin issues the technical user's API key under **Users**: it is shown once and only its hash is kept. Five wrong passwords lock an account for 15 minutes; an admin's reset unlocks it. Locked out of admin? `npm run users -- reset admin` prints a new temporary password (set `STABYL_STATE_ID=default` for production's store). `STABYL_SESSION_SECRET` sets the session signing key; without it one is generated and kept in the state.

## Rates: deal, daily and book

Daily rates come from two sources. **NGN** (and CNGN, pegged to it) is the **CBN official rate**: the central rate of the Central Bank of Nigeria's "US DOLLAR" row, derived from the NFEM weighted average (the feed behind cbn.gov.ng's rate page, `CBN_RATES_URL`). Every **other currency** comes from [Open Exchange Rates](https://openexchangerates.org), whose NGN ran 1.5–2.5% below the NFEM level in December 2026. Set `OXR_APP_ID` in `.env` and the API server keeps one set of rates per day in `rateHistory` (`GET /api/v1/rates/history`), from `OXR_HISTORY_FROM` (default 2026-12-01) to today: it fetches the missing days at start-up, then checks hourly. Past days hold OXR's end-of-day rates; today holds its latest rates until the day closes. The CBN publishes for business days only, normally the next morning: a weekend or public holiday takes the last business day's rate, today's NGN is provisional (the last published rate), and a past day only counts as closed, and goes into BC, once the CBN has published its rate (Rate history shows "Awaiting CBN" until then). If the CBN is unreachable, NGN falls back to OXR for the days it has to fill, which stay open and are fetched again. Days held with an OXR NGN rate are re-sourced from the CBN automatically: journals already posted keep their amounts in local currency (a posting is never re-translated), and month-end revaluation brings the balances to the closing rate. Every journal (preview, submit, correction) translates its daily-rate lines at the rates of its **value date**, the same rate BC applies on that posting date; the lines show `rate_date`, and a journal dated before the history starts falls back to the current rates with a warning. The group view and FX-residual revaluation use the latest day's rates as the closing rate. `POST /api/v1/rates/refresh` (or **Fetch today's rates** under Settings → Rates) refetches today and fills any gaps. A day edited by hand (`PUT /api/v1/rates`, optional `date`) is not refetched, except that a refresh replaces today's manual rates. Editing NGN moves CNGN with it unless CNGN is set too. Stablecoins are held at their peg (CNGN = NGN, USD stablecoins = 1). `npm run bc:setup -- --rates oxr:FROM..TO` loads the same source into BC's Currency Exchange Rates; in live mode the server also loads each day into BC by itself once it has closed (shortly after midnight UTC), from the same rate history.

**Translation happens in the console, not in BC.** Each line goes to BC with its currency and its LCY amount (`amountLCY`; the extension sets the currency factor from it), so BC posts exactly what the console previewed and never re-translates a posting; loading a day's closing rate into BC later changes nothing already posted. BC can't do this translation itself: deal-rate and book-rate lines don't come from its rate table, every document must already balance in LCY (with 79030 rounding) before it reaches BC, today's rate is only in BC once the day has closed, and the controls and the BC reconciliation need the exact LCY. BC's rate table serves entries keyed in BC, BC's reports and any BC feature that needs a rate for a date.

A journal's daily-rate lines are translated when it is submitted, at the rate held for its value date at that moment: the intraday rate for today, the closing rate for a closed day. Two journals with the same value date can therefore carry slightly different daily rates (one submitted before midnight UTC, one after). Both are spot rates for that date (IAS 21.21–22); month-end revaluation and 79010 absorb any later movement.

Month-end revaluation is the console's `fx.revaluation` (79020, reversed on the 1st), not BC's Exch. Rate Adjustment, which doesn't reverse and would double-count against the booking-rate relief. `bc:check` fails if BC is set up to revalue Stabyl accounts, and **Reconcile with BC** (`/api/v1/controls/bc-fx-reconciliation`) checks BC's foreign-currency balances against the console's once the revaluation is posted. The tax accounts (11950 / 11960 / 11970, 20150 / 20160 / 20170) aren't revalued and aren't FX residuals: a tax line carries its base line's currency, but the tax is fixed in the company's LCY when the supply is made and filed from it, so that currency amount is memo only. Reconcile with BC compares them in LCY alone, because BC derives a tax entry's currency amount from the tax rounded in LCY (USD 0.17 at the line's rate), not from the line's own currency amount as the console does, and the two differ by a few naira per line.

C2 books client naira at the BC daily rate; C3, A1, A2 and B1 trade at the deal rate (OTC guide §12). When a later event reduces an NGN balance in Stabyl Payments (21010, 13013, 11010, 10310), the line posts at the rate that balance was **booked** at: its carrying rate from the ledger (average cost over staged, queued and posted journals; once `BC_MODE=live`, journals posted to the simulated BC no longer count), not today's daily rate. The account then clears in USD when it clears in NGN, even if C2 was on T−1 or the daily rate was reloaded since; the difference from the deal or daily value goes to 79010. These lines show `rate_source: "book rate"`.

The New entry form defaults the value date to today, so a C2 keyed today books at today's daily rate.

### Funding links: each trade relieves at its own rate

Steps that settle a trade's naira link to the step that funded it, and relieve at that **trade's** carrying rate instead of the account's pooled average:

| Step | Links to | Relieves |
|---|---|---|
| C3 | one or more C2 (several for a batch) or P2, never mixed | 21010 (C2), or debits 11010 (P2: `prefunded` follows the link) |
| A1, B1 | the trade's C3 | 13013 |
| C4 | the trade's C3 | 13013 (`prefunded` follows the C3) |
| P3 | the trade's P2 | 11010, and 13013 |

A *lot* is the C2s / P2s plus every staged, queued or posted journal linked to them. The book rate of a linked step is the lot's USD ÷ NGN, so a batch C3 relieves its deposits at their weighted rate and other trades' balances don't affect it.

- **API:** send `funding_journal_ids` (C3) or `funding_journal_id` (the others). Leave it out and the engine matches by `trade_id`. With no match, a missing `trade_id`, a C2 mixed with a P2, a mismatched `trade_id`, or more naira than the lot has open, the journal is staged as Failed with the reason. The trade's `trade_id` and `prefunded` are filled in from the link.
- **Console:** New entry shows a required **Funded by** picker for these steps (`GET /api/v1/funding-sources?event_type=…`), with each lot's open naira and rate. It fills in the trade fields, and for C4 and P3 the amount still open. The journal page shows the links both ways and what's still open in the lot (`GET /api/v1/journals/:id/funding`).
- **Existing journals** were linked by `POST /api/v1/admin/backfill-funding` (by `trade_id`, or same client and amount). This records the link only; amounts already posted don't change. Lots that were relieved at the pooled rate before the backfill can show a small USD remainder with no naira.
- **Order:** a step can link to a staged, queued or posted C2 / P2 / C3, but it can only be **approved or posted once everything it links to is posted**, so BC never relieves a balance before it exists. A journal that other steps link to **can't be rejected or corrected** until they're rejected; bulk actions run oldest first (rejects newest first) to fit.
- **C2 and P2 start a lot**, so they post at their own rate (C2 the daily rate, P2 the deal rate) and never relieve another trade's balance: no 79010.
- **`prefunded`** on C3 and C4 is set by the link (a P2 source means pre-funded); the form shows it read-only. A contradicting value sent to the API fails.
- **The lock's fee on a C3:** on a rate-locked trade, a C3 sent without `fee_ngn` takes the lock's fee pro rata to the principal it converts (lock fee × principal ÷ lock principal); the fill that completes the lock's principal takes whatever fee is left. A warning says how it was taken. A `fee_ngn` that is sent is kept as sent.
- **Surplus deposit:** if the selected C2s hold more than principal + fee, the C3 converts principal + fee and the rest stays open on 21010 (a warning says how much), for a later C3 or a refund.
- **`usd_due`** on B1 and route-B P2 is derived as `amount_ngn ÷ rate`. A `usd_due` sent that differs by more than 0.01 fails, since the document wouldn't balance at the deal rate.
- Steps without a link (C5, P7, IC settlement, Pro and treasury events) still relieve at the pooled book rate. The controls use pooled balances, so they're unaffected.

**IFRS (IAS 21):** C2 at the spot rate of its value date follows IAS 21.21. Relieving each client's payable and each Settyl balance at its own carrying amount follows IAS 21.28 (an exchange difference on settling a monetary item is measured against its carrying amount; IAS 21 has no cost-flow formula for monetary items). Total FX in P&L is the same as with the pooled average; linking changes which trade gets it and the split between 79010 and 79020. Recording C3 revenue at the deal rate rather than the spot rate (guide §12) is a judgement to confirm with the auditors; this doesn't change it.

### Month-end revaluation

Open foreign-currency balances are revalued to the closing rate at each month end (IAS 21.23). **Stage month-end revaluation** on the Overview (`POST /api/v1/fx/revaluation { as_of }`; `GET` the same path to see the lines) stages:

- an `fx.revaluation` journal at `as_of`: per account, the difference between its posted USD and its foreign balance at that day's closing rate, against 79020, as a USD-only line (as BC's Exch. Rate Adjustment would post)
- its reversal on the next day (the 1st, for a month end)

Both go through maker-checker. Lots don't include them, so trades keep their booking rates and settlements realise FX once, in 79010. Only journals posted to this ledger (BC's, once live) up to `as_of` are revalued, and that day's closing rates must be loaded. Don't also run BC's Exch. Rate Adjustment on these accounts, or the difference is counted twice.

### Rate lock amounts (C1)

A C1 is entered as on the Blotter: `corridor`, then `destination_amount` in the corridor's destination currency (USD, GBP or EUR), then `client_sell_rate`. The server derives `principal_ngn` = `destination_amount` × `client_sell_rate`, rounded up to the kobo, so the amount owed at the locked rate (rounded down) gives the destination amount back. A `principal_ngn` sent with it that differs is replaced, with a warning. A USD-NGN lock pays out naira, so it takes `principal_ngn` and ignores `destination_amount`. A C1 sent with only `principal_ngn` works as before.

A C1 can carry `quoted_buy_rate`, the desk / LP quote the lock was priced against (the preview shows the expected spread it gives). On a rate-locked trade the C3 can't change the lock's rates: `client_sell_rate` and `quoted_buy_rate` are taken from the C1 when left out, a different value is refused, and a later fill keeps fill 1's quote. The C3's execution rate is `actual_buy_rate`. A trade with no rate lock (a deposit alone), or a lock without a quote, has its C3 send the quote itself. The three were called `client_rate`, `quoted_rate` and `actual_rate`: events sent with the old names are renamed on arrival, and journals stored before read the same.

### NGN-EUR and NGN-GBP

These corridors pay the beneficiary in euros or pounds. **NGN-EUR runs on route B-direct only. NGN-GBP runs on route B-direct or route A with the Bridge variant**: under the order form amendment of 20 Oct 2026, Bridge pays GBP by Faster Payments out of OUSD. A C3, B1 or payout on any other route or variant (B-via, B-Inc, route A through Augustus or an LP) is refused, because those routes hold and pay USD.

- **Accounts in the payout currency.** The C3 credits 21022 Beneficiary Payout Payable – EUR (21023 for GBP) and B1 debits 11511 LP Receivable – EUR (11512 for GBP), in that currency. B2-direct, R1 and R2 clear them. 21020 and 11510 stay USD only.
- **Naira converted through the day's rate.** The deal rates (`client_sell_rate`, `quoted_buy_rate`, `actual_buy_rate`) are quoted in naira per euro or pound. Because Stabyl Payments keeps its books in USD, a naira line is converted at the deal rate × that day's EUR (or GBP) per USD rate, and the EUR / GBP line at the day's rate. The C3 memo shows the rate used. Narrations quote the corridor's currency: "Expected spread: NGN 8,500,000 − EUR 5,000 × 1680 @ 1685".
- **GBP through Bridge (route A).** A1 to A3c run as on a USD trade, sized at the GBP owed's USD value. A4–A5 then takes `gbp_amount`, the GBP delivered, and `usd_amount`, the USD Bridge spent. It posts Dr 21023 GBP / Cr 10330 USD. The gap between that USD and the GBP at the day's mid rate is Bridge's exchange charge (25 bps over mid in the rate from 20 Oct 2026), posted Dr 50135 (RAIL = BRIDGE). The memo shows it in bps next to the order form's 25. `payment_rail` defaults to FPS ($0.50, accrued to 20120); SWIFT is the only other rail allowed. R1 and R2 take the same two amounts: 21023 opens or clears in GBP, 10330 moves by the USD, and any gap goes to 50135.
- **Book-rate relief.** B2-direct and A4–A5 clear 21022 / 21023 / 11511 / 11512 at the rates they were booked at (C3, B1). The difference from the day's rate goes to 79010, as with naira. An open balance at month end is revalued like any foreign-currency account.
- **Controls.** Payout liability and payout ageing check 21022 / 21023 as blocks of their own, in their currency. The LP control shows a row per LP and currency ("LP01 (EUR)"). Key in an LP's EUR pending-payout list or statement under source `LP01:EUR` (`LP01:GBP` for pounds), and Bridge's GBP pending payouts under `BRIDGE:GBP`. Execution variance and route margin count the volume at its USD value.
- **BC.** Run `npm run bc:setup` once to create 11511, 11512, 21022 and 21023 in Stabyl Payments before posting a EUR or GBP trade. Trades posted before this change booked EUR / GBP amounts on 21020 / 11510 as if they were USD: reverse them and post again, or correct them with a manual journal.

### Rate locks settling later than T+2 (FX forwards)

A C1 whose expected settlement date is more than 2 days after the lock is not regular-way: it is treated as an FX forward on the naira principal, measured in USD (Stabyl Payments' LCY) against the closing rate on the lock day.

- **At C3:** the server sets `forward` on the payload, so the conversion moves the market move since the lock (principal ÷ closing rate on the C3 day − principal ÷ closing rate on the lock day) out of the expected spread (40110) into **79050 FX Forward Gain or Loss**. A weaker naira is a loss: Dr 79050 / Cr 40110. The C3 memo shows the split. Each fill and each batch leg is measured on its own principal.
- **At month-end:** revaluation also marks each lock still open (principal not yet converted) to the closing rate: Dr/Cr **11910 FX Forward Contracts – Fair Value** against 79050, reversed on the 1st with the rest. The C3 in the next month then books the full move since the lock.
- `GET /api/v1/controls/locked-quotes` shows `mtm_usd` for each open not-regular-way lock.

Day-one value (the client's spread over the market) isn't booked as part of the forward. It stays in 40110 at C3.

## Route A variants

A route A trade settles one of three ways. The C3 carries `variant`; ROUTE stays `A` in BC, so C5, P7, margins and the ROUTE dimension are unchanged. Later steps on the same trade take the variant (and an LP's `lp_code`, from the C3's rail) from the C3, and a step that belongs to another variant is refused.

| Variant | C3 rail | Steps after A1 / A2 | Booking |
|---|---|---|---|
| `BRIDGE` (default) | BRIDGE / STABYLPRO | A3a, A3b, A3c, A4–A5 | USDT → USDC → OUSD → Bridge 10330 → payout |
| `BANK` | AUGUSTUS | A3d `otc.bank_offramp`, A4b `otc.bank_payout` | A2 buys USDC. A3d: Dr 10450 Augustus FBO (OWN) / Cr 10322; shortfall to 50135, gas 50140. A4b: Dr 21020 / Cr 10450; `fee_usd` to 50110 (RAIL AUGUSTUS). Warns before Q1 2027, when the FBO account opens |
| `LP` | LP01…LP99 | A3l `otc.lp_stablecoin_sent`, then B2-direct `otc.lp_confirmed` | A2 buys USDT. A3l: Dr 11510 (RAIL = LP) / Cr 10321 at `usd_credited` (default the USDT's USD value; less goes to 50135). B2-direct clears 11510 against 21020 |

The OTC tracker expects A1, A2, A3D, A4B, C4 (BANK) or A1, A2, A3L, B2D, C4 (LP). R1 / R2 return to and pay from 10450 (fee 50110) or 11510 (fee 50120 / 21510), and the payout-liability control lists them under AUGUSTUS or the LP's code.

## Route A arbitrage (re-route to B)

After A2 the desk holds the USDT (USDC on BANK) it bought for the fill. When Stabyl Pro's bid is rich, the desk can sell that coin back for naira and pay a Route B LP from the naira for the **same USD owed**, keeping what's left as an arbitrage gain. In the OTC tracker a route A fill whose A2 is in, with the coin still on the desk, shows **Arbitrage** beside its A3 button. The form takes the coin sold (default: what A2 bought), the naira received, the LP's rate, the route (B-DIRECT, B-VIA or B-INC) and the LP code. It previews the figures, then stages both journals for a checker.

| Step | Event | Stabyl Payments |
|---|---|---|
| A2X | `otc.desk_arbitrage_sale` | Dr 10310 `proceeds_ngn` / Cr 10321 (or 10322), HOLDER OWN, at the coin's USD value. The naira is carried at proceeds ÷ that value (the sale rate), so A2X has no P&L. Links to the fill's C3 |
| C3R | `otc.conversion_rerouted` | Dr 11510 `usd_owed` (RAIL = the LP) / Cr 10310 `usd_owed × lp_rate` at the sale rate / Cr **40130 OTC Arbitrage Gain** for the difference (a loss is a debit, with a warning). Links to the A2X |

- **The original C3 stays as booked.** 21010, 21020 and its 40110 / 40120 / 40190 aren't touched, so the beneficiary is owed what the lock said and nothing is counted twice. C3R's `usd_owed` is the fill's C3's, set by the server (a different value is refused), as are the sale rate and proceeds from the A2X.
- **The gain** is the naira left on 10310 at the sale rate. Worked example: USD 6,896.55 bought at 1435, sold at 1460 for NGN 10,068,963; the LP charges 1440, NGN 9,931,032; NGN 137,931 is left, a gain of USD 94.47. The leftover naira stays on 10310 as the desk's own. 40130 carries ROUTE = the new route and RAIL = the LP, and counts in route margin and in the tracker's Gross P&L (valued at the fill's actual rate).
- **After C3R the fill is route B.** It needs that route's payout steps without B1 (C3R paid the LP): B2D, or B2VR + B2VP, or B2IR + B2IP, then C4 as usual (the original margin, linked to the original C3). Those steps, and R1 / R2, take the route and the LP's code from the C3R. Route A steps after A2 (A3…, A4, A3D, A4B, A3L) and B1 are refused on a re-routed fill, and the payout-liability control lists its 21020 under the LP, IFX or Mercury.
- **Refused:** A2X before A2, after the coin moved on (a swap, off-ramp or LP leg), or twice on a fill; C3R on a route A leg, without an LP code, twice on a fill, or when the LP needs more naira than the sale raised. The C3R can be approved only once its A2X is posted.
- **API:** `POST /api/v1/trades/{trade_id}/arbitrage` `{ fill?, amount_sold?, proceeds_ngn?, sale_rate?, lp_rate, route, lp_code, value_date?, external_id?, direct? }` stages both (external IDs `<external_id>-A2X` and `-C3R`); if the C3R fails, both are rejected and the call returns 422 with the reasons. `?dry_run=true` returns `reroute: { usd_owed, sale_rate, ngn_to_lp, ngn_left, gain_usd, gain_ngn, amount_sold, coin_kept }`. The two events can also be sent to `/events` one after the other (the C3R with `funding_journal_id` of the A2X, or its `trade_id`).
- **Keep the gain in the coin.** Send `sale_rate` (the order-book price, NGN per coin) and leave out `amount_sold`. The endpoint then sells only the coin the LP needs: USD owed × `lp_rate` ÷ `sale_rate`, rounded up to the cent. `proceeds_ngn` defaults to that × `sale_rate`. The rest of the coin A2 bought stays on the desk's hot wallet (HOLDER = OWN), so the gain is held in USDT/USDC, not naira, with no FX exposure on 10310. 40130 is the same: with 6,896.55 owed, LP at 1440 and the sale at 1460, it sells 6,802.08 USDT and keeps 94.47, and 40130 is USD 94.47. The response's `sizing` shows the figures. Once the Pro fill is done, send the actual `amount_sold` and `proceeds_ngn` if they differ. The console's Arbitrage form has the same option.
- **Shortfall warning.** If the A2X raised less naira than the LP is paid, C3R warns that the desk's other naira on 10310 pays the rest. The dry run refuses it.

## Document numbers

Every document posts under **Document No. = `STB-<Unix timestamp>-<fill><step code>`**, at most BC's 20 characters (e.g. `STB-1765843200-1C3`). The stamp is the 10-digit Unix time, in seconds, at which the document was staged; the stage is the fill number (1 unless the trade is filled in parts) followed by the step code.

- **Trade steps share one stamp: the trade ID.** A trade's first step (the C1, or the C2 when there is no rate lock) gets a new trade ID, `STB-<stamp>`; every later step and fill posts under it: `STB-1765843200-1C1`, `-1C2`, `-1C3`, `-2C3`, `-1A1`, `-1A3A`, `-1A4A5`, `-2B1`, `-1C4`… Filter BC's General Ledger Entries on `STB-1765843200*` to see the whole trade. Step codes: C1, C2 (top-ups C2B, C2C…), C3, C3R (re-route after arbitrage), C4, A1, A2, A2B, A2X (arbitrage sale), A3A, A3B, A3C, A4A5, A3D, A4B, A3L, B1, B2D, B2VR, B2VP, B2IR, B2IP, P1, P2, P3 (P3B…), P4, P5, P6 (later accruals P6B, P6C…), C2R, R1, R2. A3a and A3b are told apart by the asset converted into (OUSD = A3B). The same step twice for one fill of a trade is refused at staging.
- **Every other document** (batch mode, C5, P7, treasury, rebalancing, manual journals) gets a stamp of its own, with its rule's step as the stage (`STB-1765843260-1T2`, `-1MJ`). A manual journal sent with its own `document_no`, and withdrawals posted under their withdrawal reference, keep that number.
- **Stamps never repeat.** A new stamp is the current second, or one past the last stamp handed out, so two documents staged in the same second differ and one trade's filter never shows another's documents. A preview shows the next stamp without taking it. A correction keeps its document's stamp.
- **Older numbers stay.** Documents already in BC keep their `TRD-…-C3` / `OTC-YYMMDD-nnnn` numbers, and a trade begun under `TRD-` numbers keeps posting under them until it is done, so its filter still works.

**Trade IDs are `STB-<Unix timestamp>` (e.g. `STB-1797462229`), the trade's stamp, so its Document Nos. are the trade ID plus the stage (`STB-1797462229-1C1`, `-1C2`, `-1C3`…). Nobody types them in the console.** A new trade ID is the next free stamp, like any document's. Trades staged before keep their `TRD-YYMMDD-NNNN` (or `TRD-YYYYMMDD-NNNN`) IDs: one whose first step already posted under an `STB-` number carries on under that stamp; older ones keep their `TRD-` Document Nos.

- **A step that starts a trade (C1 rate lock, C2 deposit, O1 off-ramp)** sent with no `trade_id`, or with `"new"`, gets the next free stamp (`GET /api/v1/trades` returns `next_trade_id`; the preview shows the ID as `assigned_trade_id`). The stamp is taken when the journal is staged: a preview, or a journal refused at validation, doesn't use it. A `trade_id` sent by the platform is kept as sent.
- **In the console:** C1 always gets a new ID. C2 either carries on an open rate lock (a C1 with no C2, P2 or C3 yet), which brings its trade ID and client, or starts a new trade. P2 always pays out a rate lock: it's picked from the open locks, and its corridor is the lock's (sent with no `trade_id`, or one with no lock, it's refused).
- **Linked steps (C3, A1, B1, C4, P3)** take the trade ID from their funding link. A batch C3 converting deposits from several trades gets a new ID, and the A1 / B1 / C4 linked to it inherit that ID.
- **Other per-trade steps (A2–A5, B2, P4)** are picked from a list of live trades that don't have that step yet.
- Matching by `trade_id` (an API step sent without a funding link) only happens when exactly one live C2, P2 or C3 carries that ID. Otherwise the journal fails and asks for the link.

The platform's own ID for the event (KongaPay, Bridge, Codex reference…) stays the idempotency key. The journal keeps it as `reference`, and it goes to BC as **External Document No.**, so statements still auto-match. The journal's `external_id` is the trade step's Document No.

## Clients

The **Clients** page lists OTC clients. Each client has an ID (`CL-nnnn`, assigned when added), name, status, default route and corridor, email and phone, plus trade counts and last activity taken from journals. The list was first seeded from the clients on existing journals.

- **API routes:** `GET /api/v1/clients?status=active|inactive|all`, `GET /api/v1/clients/:id`, `POST /api/v1/clients` and `PATCH /api/v1/clients/:id`. Names must be unique, and the ID never changes.

### OTC agent commission

Agents introduce OTC clients. Each agent (AG-nnn, on the Clients page → Agents) has its own terms: `PERCENT` of the C3's spread + fee (40110 + 40120; execution variance isn't commissionable), or `PER_USD`, naira per USD of the payout (0.5 = 50 kobo per USD; on NGN-EUR / NGN-GBP the payout's USD value). A client's `agent_id` attaches it.

- **Accrued at C3.** A conversion for a client with an active agent books Dr **50180 Agent Commission** (ROUTE, CORRIDOR) / Cr **20130 Agent Commissions Payable** (AGENT = the agent), at the deal rate. The server stamps the agent's terms on the C3 (`agent`; a batch C3's legs each carry their client's), so a later rate change doesn't move booked commission. A loss-making trade earns a PERCENT agent nothing. The C3 memo shows the commission. The client comes from the C3, else from the trade's deposit, pre-funding or lock.
- **Paid per trade by Settyl: AC `otc.agent_commission_paid`.**
  - Settyl, the Nigerian company, pays the agent and deducts the withholding tax: Dr 13011 Due From – Stabyl Payments the gross / Cr 10131 the net (HOLDER = OWN) / Cr **20170 WHT Payable** the WHT, for remittance to FIRS. The WHT line carries tax code NG-WHT5 or NG-WHT10 (see Tax).
  - Stabyl Payments: Dr 20130 the gross (relieved at the rate it was accrued at; the difference to 79010) / Cr 13014 Due To – Settyl.
  - 20140 in Stabyl Payments is no longer posted and is kept for history.
  - A `wht_pct` with no WHT code is refused. `wht_pct` defaults to the console's agent WHT rate (OTC charges, 5%). `amount_ngn` defaults to what the trade owes the agent, and more is refused; a part payment leaves the rest for ACB. `agent_id` defaults to the trade's only agent. The tracker shows a **Pay <agent> (AC)** button while commission is open. AC posts under the trade's Document No. (`STB-…-1AC`, `-1ACB`).
- **API routes:** `GET /api/v1/agents?status=active|inactive|all`, `GET /api/v1/agents/:id`, `POST /api/v1/agents` (`name`, `basis`, `rate`, optional `email`, `phone`, `bank_details`) and `PATCH /api/v1/agents/:id`.
- **BC:** 50180, 20130, Settyl's 20170 and the AGENT dimension need `npm run bc:setup`; each agent's AGENT value is created (with its name) when its first line posts, as CUSTOMER values are.
- **Console C1 and C2** pick the client from the active list. `client_name` comes from the list, and picking a client fills its default route and corridor. An unknown or inactive client is refused.
- **A C2 that carries on a rate lock** takes the lock's client, read-only. Any C2 (API included) whose `client_id` differs from its trade's lock is refused.
- **Deposit vs lock:** the lock fixes what's due (principal + fee).
  - **Paid more:** the C2 warns, and the excess stays open on 21010 as the client's money, to refund or use on a later C3.
  - **Paid less:** the C2 warns, and the trade takes **top-up deposits** on the same trade ID (`-C2B`, `-C2C`…; the console prefills what's still due) until it's paid. The C3 then picks all of the trade's deposits and relieves 21010 at their blended rate.
  - **Fully paid or converted (C3):** the trade takes no more deposits.
- **A1, B1 and C4 take their values from the C3 they're linked to.** Leave these fields out, or send the same values; a different value is refused. In the console they're shown read-only.
  - A1 / B1 amount = the C3's NGN paid (USD owed × actual rate), at the actual rate, with the C3's route and corridor. B1's `lp_code` is the C3's rail when that's an LP.
  - C4 amount = the C3's margin (principal + fee − NGN paid).
  - A1 needs a route-A trade and B1 a route-B one.
- **A batch C3** converts deposits from several trades under a new trade ID of its own. It still posts **by client**: one set of lines per trade, each with its CUSTOMER and the trade ID in the narration ("Customer funds converted – TRD-261212-0002 (batch TRD-261212-0005)").
  - The lines per trade are 21010 at that client's own deposit rate, 21020 USD owed, and 40110 / 40120 / 40190.
  - Client money and revenue reconcile by customer, and the totals equal the unsplit batch.
  - **In the console:** on the OTC tracker, click **Batch convert**, or open New entry → OTC desk → C3 Conversion executed. Then tick the deposits of the trades to convert together. With every trade locked, the form fills in the summed principal, fee and USD owed. A trade's own Convert button converts that trade alone.
  - **OTC tracker:** each client trade in the batch shows "Converted in batch <batch trade ID>" with its share of the naira, and follows the batch's state (settling, then complete once the batch's payout and C4 are posted). The batch trade's card lists the client trades it holds. Searching any of these trade IDs finds the others.
  - The locks supply each client's principal, fee and USD owed (rounded down per client). The batch's totals must match the locks, and `usd_owed` is filled in from them when left out.
  - Each client converts at its own lock's `client_sell_rate` and `quoted_buy_rate`: the clients need not share either rate. Each client's expected spread (40110) and execution variance (40190) come from its own rates, and the batch's spread and variance are the sum of the clients'. A lock without a quote takes the batch's `quoted_buy_rate`, which must then be sent.
  - With every trade locked, leave both rates out. The server fills in the batch's: the locks' common rate, or their blend when they differ (Σ principal ÷ Σ USD owed; the quotes weighted by USD owed), with a warning. A different value sent is refused. The form shows each client's rates read-only.
  - A trade with no lock splits only its client money.
  - Locks converted in a batch count as executed in the locked-quotes report.
- **Payouts clear 21020 by client.** A4/A5, B2-direct, the B2-via payout and the B2-Inc payout take the client split from the trade's C3: one CUSTOMER line for a single trade, or one line per client (at its USD owed) for a batch. Each client's USD owed then clears by customer.
  - A deposit's funding panel shows the batch it went into.
- **Pre-funding (P2)** warns when its USD (amount ÷ rate) isn't what the lock owes the beneficiary, or when its route differs from the lock's.
- **The client's payment on a pre-funded trade (P3)** warns when it's short of the receivable (11010). The rest comes in as **top-up payments** linked to the same P2 (`-P3B`, `-P3C`…). An overpayment is refused: book the excess as a client deposit (C2).
- **Linked steps** (C3, P3…) show the client from their funding link, read-only.
- **Platform (API) events** with an unknown `client_id` add the client when staged, using the `client_name` sent. The preview warns that it will be added.

## OTC events

C1 (memo only, recorded with no G/L entry; open locks at `GET /api/v1/controls/locked-quotes`), C2–C5, A1, A2, A2b (maker fee, PRODUCT = PRO), A3a–A5, B1, B2-direct, B2-via (receipt, payout), B2-Inc (receipt, payout), P0 (the KongaPay facility disbursed to Settyl, booked once in full: Dr 10131 / Cr 25010; see Shared costs and transfer pricing), P1 (earmarks part of the facility for one rate-locked trade, sent with its `trade_id`: recorded with no G/L entry, since P0 already booked the loan), P2 (pays the P1 naira out: pre-funded A1/B1 from 10131, on a rate-locked trade only; send `prefunded: true` on C3, whose route, rail and `actual_buy_rate` are taken from the P2 and refused if different), P3 (client naira arrives, CLIENT), P4 (settled naira moves to own funds, 10131), P5 (the trade's earmark released and its interest paid; the 25010 principal is repaid from 10131 only with `repaid_to_kongapay: true`) and P6 (interest accrued daily on the facility applied), both sent with the trade's `trade_id`, P6I (idle interest on the rest of the facility, daily) and P7 (monthly cost-of-funds recharge). On a pre-funded trade C4 takes `prefunded: true` and pays the margin from 10131. **P6 posts itself** at the facility rate set under Settings → OTC charges (default 27% a year, actual/365; each accrual saves the `rate_pa` it used, so a rate change applies from the next day on): posting a trade's P2 enrols the trade and posts its first accrual at once; then one P6 per day (each on its own value date, numbered `-1P6`, `-1P602`, `-1P603`…) until the facility is repaid (P5, whose day isn't accrued). The schedule stages, approves (`system:interest-schedule`, no checker: each is a formula on the posted P2) and posts them: hourly on a local server, on the first API request of each hour on Vercel (the daily `/api/health` cron guarantees one a day). A day already accrued is refused. P5 (from the tracker) starts from the facility applied (P1) and the interest owed to its value date: the P6s accrued plus the days still to accrue, and warns when either differs. Pro and cNGN fees (Multigate pay-in and payout, cNGN deposit and withdrawal fees, the Vantage rate, the Polytope rebate) are set on the Pro and cNGN charges panel beside the OTC charges; each journal saves the rate it used. `POST /api/v1/jobs/facility-interest` runs it now; with `{ "trade_id" }` it enrols a pre-funded trade whose P2 was posted before the schedule existed and accrues it from its P2 day. C5 takes optional `allocations: [{ route, corridor, amount }]`; P7 takes `allocations: [{ route, corridor, interest_ngn }]` (see Shared costs and transfer pricing).

### USD in (no OTC corridor)

The USD-NGN OTC corridor is retired: C1, C2 and C2R take the naira-in corridors only (NGN-USD, NGN-GBP, NGN-EUR), and its steps (U1–U4) are gone. A client's USD comes in as a Stabyl Pro on-ramp (D6, into its Pro balance), and the client trades it for naira there. USDT-USD is the off-ramp (O1, O2). O2 picks the route A variant the USDT goes out by, as a C3 does: `BRIDGE` (default: A3a, A3b, A3c, A4–A5), `BANK` (Augustus: A3a USDT → USDC, A3d, A4b) or `LP` (`rail` = LP01…: A3l, B2-direct). The trade then takes only that variant's steps (plus R1 / R2), the tracker follows its path, and a top-up O2 keeps the first receipt's variant and LP. Accounts 21011 and 21021 are no longer posted.

### Exceptions (guide §10)

| Step | Event | When | Entry |
|---|---|---|---|
| C2R | `otc.client_refund` | `reason`: `CANCELLED` (before execution), `UNFILLED` (the rest of a partial fill), `EXCESS` (deposit above the trade) | Settyl Dr 13012 / Cr 10130 (CLIENT). Stabyl Payments Dr 21010 / Cr 13013, both at the C2 lot's book rate, the difference to 79010 |
| R1 | `otc.payout_returned` | A USD payout fails or comes back | Dr 10330 (A), 11510 (B-direct; 11511 / 11512 on EUR / GBP), 10350 (B-via) / Cr 21020 (21022 / 21023 on EUR / GBP). Route A on GBP: Dr 10330 `usd_amount` / Cr 21023 `gbp_amount`, the gap to 50135. B-Inc: Stabyl, Inc. Dr 10510 / Cr 13012; Stabyl Payments Dr 13015 / Cr 21020. Rail fees already paid stay in cost |
| R2 | `otc.payout_resent` | The returned USD is paid out again: `payee` `BENEFICIARY` (corrected details) or `CLIENT` (USD refund) | Dr 21020 / Cr the same account. Optional `fee_usd` posts as on the first payout (50130, 50120 against 21510, 50110) |

- **C2R links to the trade's C2 deposit(s)**, like a C3. Leave the link out and the trade's deposits are matched by `trade_id`. The amount can't exceed what is still open on 21010 in that lot, so on a partial fill it is the unfilled rest after the C3. A second refund from the same deposits posts as C2RB.
- **The cancellation fee is set on the console** (Settings → OTC charges, "Cancellation fee", default NGN 25,000). A CANCELLED C2R sent without `cancellation_fee_ngn` keeps it, capped at the naira open. If `amount_ngn` plus the fee is more than is open, the refund is cut to what's open less the fee, with a warning. Send `cancellation_fee_ngn: 0` to waive it. The tracker's Cancel button and the New entry form fill it in.
- **A kept fee** (`cancellation_fee_ngn`, with `route`: 40120 carries ROUTE) is allowed on `CANCELLED` (the client cancels) and on `UNFILLED`, where it is the lock's customer fee that no fill took. Send `amount_ngn: 0` to keep the fee and refund nothing (Dr 21010 / Cr 40120, the fee remitted from Settyl's 10130 to 10210, no KongaPay payout fee). `EXCESS` refunds only.
- **The tracker's buttons.** When a trade has naira open on 21010 (not batched, not pre-funded), the OTC tracker offers a C2R with the reason and amounts filled in, linked to the trade's deposits:
  - **Cancel** before any fill.
  - **Refund unfilled** after a partial fill.
  - Once the fills have converted the lock's whole principal, **Keep fee** (the lock's fee no fill took, kept as revenue) and **Refund excess** (anything above it). Fill more is then no longer offered.
- **Remitting a kept fee:** in the same journal as Dr 21010 / Cr 40120, it also leaves Settyl's client account for 10210, as C4 does for margin, so the client-funds test still passes. Send `remit_fee: false` to leave it in Settyl until it is remitted.
- **The tracker's Gross P&L** = expected spread (40110) − execution variance (40190) + customer fee and other income + FX forward (79050) + arbitrage (40130) − charges, fees and recharges (5xxxx, with the cost of funds). Customer fee and other income are Stabyl Payments' other 4xxxx lines on the trade's journals: the fee on each C3 (40120) and a fee kept on a C2R. A cancelled trade with no fill shows its kept fee less the refund's charges. "See more" lists the lines. Every figure is net of the GST/HST carved out of its line (see Tax): output tax is owed to the CRA on 20150, not income, so with 40110 at CA-GST5 a ₦100,000 spread counts as ₦95,238.10. Not counted:
  - **Stabyl Pro's trading fee** on A2b (40210, PRODUCT = PRO), which is in Stabyl Pro's P&L.
  - **79010 and 79030**: realised FX on the naira balances (21010, 13013) measured in USD, and the rounding cent, which don't change the trade's naira result.
  - **The monthly settlement service fee** (C5, 50150), which isn't charged per trade. From 2027 Settyl's fee is charged at C4 (50150 with the trade's ROUTE) and does count.
- **R1 and R2 follow the trade's C3**: `route`, `corridor`, the client and (B-direct) `lp_code` are taken from it when left out, and 21020 posts by client, as payouts do.
- **The USD → NGN corridor is not built.** The guide gives no entries for it yet. A returned payout can only be re-sent or refunded in USD, not re-converted to naira.

### Daily controls and reconciliations (guide §13)

All 14 controls in the guide's table run from **OTC controls** in the console (`/controls`), or `GET /api/v1/controls/group/otc-daily?as_of=` (`otc-monthly` for the fixed-cost allocation).

| Control | Ledger side | Outside side (keyed on **Statements**) |
|---|---|---|
| Client funds | Settyl 10130 (CLIENT) vs Stabyl Payments 21010 | Platform unconverted deposits |
| Settyl own money | 10131 explained by P0, P1 (posted before P0), P2, P4, P5, C4 (pre-funded, and the settlement fee from 2027), AC, KongaPay payout fees and the opening balance; no journal touches 25010/25020 and 10130 together | — |
| Intercompany | Settyl 13011/13012 vs Stabyl Payments 13013/13014 in NGN; documents posted on one side only | — |
| Payout liability | 21020 open by trade, grouped by who pays it out (A Bridge, B-via IFX, B-Inc Mercury, B-direct the LP) | Pending-payout lists, matched by trade ID |
| LP | 11510 and 21510 by LP (RAIL); open tickets on 11510 | LP confirmation or statement, matched by ticket |
| Desk and wallets | 10310; 10321–10323 and 10340 (with opening balances) | Stabyl Pro desk ledger; on-chain balance per wallet |
| Bridge | 10330; 50130 accrued on each payout, return and VA deposit vs the order form on its date; 20120 by month (alerts when a month has no invoice journal 10 days after month end) | Bridge statement |
| Bridge invoice (monthly) | History imported, invoice keyed, invoice vs history vs order form (fails on amounts to dispute), BI posted, minimum accrued | Bridge's transaction history and invoice |
| Margin remittance | C3 margin (principal + fee − NGN paid) vs C4 by trade, and for the day | — |
| Facility | 25010, 25020; 25010 equals the facility disbursed (P0) less what KongaPay was repaid (P5 with `repaid_to_kongapay`); the month's interest (P6 + P6I) against KongaPay's charge (`interest_charged` on the statement, else an info row); 11010 open items each backed by a P2 | KongaPay facility statement (principal, interest and the month's interest charged) |
| Execution variance | 40190 ÷ C3 USD volume by day, route and rail, in bps | — (alert above the threshold) |
| Route margin | (40110 + 40120 + 40130 − 40190 − 50110…50160 − 50180 agent commission) ÷ USD volume, month to date, by route, rail costs by rail. The Bridge minimum's shortfall (BM, and its re-measurement or waiver on BI) is a fixed commitment: shown apart, with the margin and bps after it, and left out of the bps judged against the target | — (against the target per route) |
| Fixed-cost allocation (monthly) | C5 posted with ROUTE and CORRIDOR on every line, for months before the settlement fee at C4 starts; from then, the month's fee at C4 (40510 / 50150). P7 posted, and recharging the month's interest (P6 + P6I) in full at cost; its applied lines carry ROUTE and CORRIDOR, the idle and handling lines are marked unattributed. Every markup in force (settlement, P7 handling, shared services and each pool's own) inside its agreed range (`markupRanges`). In December, the year's true-up (C5T) posted. A Stabyl, Inc. recharge of shared costs (`ic.shared_cost_recharge`, ICR) posted: Stabyl, Inc. Dr 61020 / Cr 10510 for the cost and Cr 40530 for the recharge, Stabyl Payments Dr 61010 / Cr 13016, Settyl as an imported service (see Shared costs and transfer pricing); 40530 and 61010 eliminate in the group (49900, and the management view). Mercury payout fees are recharged on each B2-Inc payout and R2 re-send (Stabyl, Inc. Dr 13011 / Cr 10510; Stabyl Payments Dr 50110 RAIL = MERCURY / Cr 13016), at cost: `mercury_fee_usd`, else the console's Mercury payout fee | — |
| FX sanity | 79010 with PRODUCT = OTC, per company | — |
| Payout ageing | 21020 open items older than T+2 business days; payouts with no open liability | — |
| Payout coverage (added to the guide's table) | Each trade's open 21020 – 21023 vs what backs it (see below) | — |

- **A reconciliation passes only against a statement dated the same day.** A missing or older statement fails, and says which date the latest one is. A second statement for the same source and date replaces the first. Lists of items (pending payouts, LP tickets) can be pasted as CSV `ref,amount`.
- **Bridge float warning.** Any journal that takes Stabyl's own USD out of Bridge (10330, HOLDER = OWN: A4–A5, R2, BP) warns on preview and staging when it leaves that balance below the console's **Bridge float minimum** (Settings → OTC charges; default 0). The balance counts posted and staged journals plus the opening balance. Pro clients' USD (HOLDER = CLIENT) doesn't count: below zero means client money paid the difference. The trade's conversion spread (A3a–A3c) leaves its payout short of the USD it brought to Bridge, and Bridge's fees are paid from the same balance, while the margin that covers them stays in naira. So top the float up from Operating Bank – USD (10220). It is a warning, so the payout still posts.
- **Payout coverage** asks: if every open payout fell due today, is there enough behind it? After C3 the client's claim is the payout owed, and its backing moves with the steps: the naira the C3 committed until A1 / B1 pays it out (at the trade's executed rate), desk naira (10310), stablecoin, USD at Bridge, IFX, Augustus or Mercury, or the LP's receivable (11510 – 11512).
  - **Not counted:** the margin waiting for C4, a pre-funded client's receivable (11010), and Stabyl Pro clients' money (HOLDER = CLIENT). One trade's surplus doesn't cover another's shortfall.
  - **Passes** when Stabyl's own spare USD (10220, 10330, 10350, 10450, less what backs open trades) covers every shortfall. Conversion spreads and rail fees leave route A trades slightly short. **Alerts** when a trade is short by more than `payout_coverage_alert_bps` (default 25) even if covered. **Fails** when own money doesn't cover the shortfalls, or Settyl doesn't hold the committed naira.
  - It also shows the backing by kind and by LP. A pass means the payouts are backed, not that client funds are legally safeguarded: an LP receivable is an unsecured claim.
- **Run and save** records the day's results (`CTL-…`). **Sign-off** is by someone other than the person who ran it (maker-checker), and needs a note when there are exceptions.
- **Thresholds the guide leaves open** are settings, not code (`GET/PUT /api/v1/controls/settings`): tolerances, the execution-variance alert (default 25 bps), route-margin targets (A 60 bps, B-DIRECT 45 bps; none yet for B-VIA and B-INC; a saved target replaces its route's default, `null` removes it), payout ageing (T+2) and the Bridge order form (`bridge_fee_schedule`, set under Settings → Bridge & Augustus).
- **11520 LP Prefunding is not in the chart of accounts, and no entry posts to it.** The LP control reconciles 11510–11512 and 21510. It picks up 11520 once the account is added to `domain.js`, but an LP-prefunding entry is also needed before anything lands there.
- **The seed keys today's statements** to agree with the ledger, with two breaks: IFX shows the B-via payout as paid (the ledger has it staged), and one gas wallet is 2.15 below 10340.

### Reconciling items and transaction matching

Each outside-source row is a reconciliation workpaper: **statement + items in the ledger only − items on the statement only = ledger**, and whatever is left is *unexplained*. A row fails on anything unexplained, and alerts when an item is past its expected clear date, or an unmatched line or an item under investigation is older than `recon_item_alert_days` (5).

- **Reconciling items** (`/api/v1/recon-items`) are raised against one reconciliation, e.g. `BRIDGE_BALANCE`, `PENDING_PAYOUTS:IFX`, `LP_STATEMENT:LP01`, `WALLET:10321`, `KONGAPAY:10130` or `FACILITY:principal`. Each has a category: in transit, not posted, timing, counterparty error, or under investigation. Every item needs a reason. An item is open from its `raised_on` date until it is cleared, so it carries forward day to day. A cleared item, or one a signed-off run relied on, stays as evidence. Payout and LP rows offer an item for each unmatched ticket, so it can be raised in one click.
- **Transaction matching** (`/matching`) covers Bridge 10330, KongaPay 10130 and 10131, and wallets 10321–10323 and 10340.
  - **Importing.** Paste the statement CSV and map its columns. Opening + lines must equal closing, or nothing is imported. A line imported twice is refused. The closing balance is keyed as that day's statement.
  - **Auto-matching** pairs lines by reference first: the platform reference, document no. or trade ID. One statement line can match several lines of the same journal. Bridge's fees aren't on 10330 at payout (they're invoiced monthly), so a payout matches its principal and the invoice debit matches BP by invoice number. It then pairs lines by amount within `match_date_window_days` (2), and only where there is a single candidate. Anything else is matched by hand, and the two sides must add up.
  - **What stays unmatched** becomes the reconciliation's items. Ledger lines not on the statement are *in transit*; statement lines not in the ledger are *not posted*.
- **The seed** imports Bridge and KongaPay statement lines built from the ledger, with two differences:
  - Bridge has debited its November invoice (INV25757), whose journal (BI) is staged and whose payment (BP) isn't posted yet.
  - The last KongaPay client deposit isn't on the statement yet.

  It also raises a timing item for the IFX payout. All three reconcile with nothing unexplained. The gas wallet's 2.15 is left unexplained, to show a failing rec.

## Shared costs and transfer pricing (report §14)

The intercompany charges follow section 14 of the project report. Every figure is a dated setting under **Settings → Transfer pricing** (`PUT /api/v1/settings/otc-charges`). Each change is kept with who made it and why (`GET /api/v1/settings/otc-charges/history`), so the tax adviser's figures replace the indicative ones without a release. The figures in force now are indicative.

- **The facility, booked once.**
  - P0 `otc.facility_disbursed` (Settyl Dr 10131 OWN / Cr 25010) books the loan in full when KongaPay pays it. Its form proposes the facility size (`facilitySizeNgn`, NGN 2,000,000,000) less what 25010 already holds.
  - P1 only earmarks part of it for a trade. P5 repays 25010 only with `repaid_to_kongapay: true`.
- **Idle interest (P6I, `otc.facility_idle_interest`).** Interest on the facility outstanding less what trades use that day (the day's P6 principals), at the facility rate: Settyl Dr 70110 / Cr 25020, PRODUCT = OTC, no route.
  - The interest schedule posts one a day from `facilityDisbursedOn` (2026-11-01). Its first run catches up every day missed, and a closed period can take one `catch_up: true` P6I with `days`.
  - `interest_earned_ngn` and `own_use_ngn` reduce it.
- **P7, the cost of funds, in three parts.**
  - The interest on funds applied, from the month's P6 and by the trade's route and corridor, is attributed.
  - The idle interest (the month's P6I) is unattributed.
  - Settyl's own handling cost (`handling_cost_ngn`) is charged at cost plus `costOfFundsHandlingMarkupPct` (5%) and is unattributed.
  - The form proposes each part from the ledger unless you send it. The interest is recharged at cost.
  - Canadian Part XIII withholding (`caInterestWhtSchedule`, 12.5% from 2026-11-01) applies to the interest only. Stabyl Payments grosses the interest up to interest ÷ (1 − rate) so Settyl receives it in full: Stabyl Payments Dr 50160 the gross / Cr 13013 the net / Cr 20180 Non-resident WHT Payable (CA-NR12.5); Settyl Dr 13012 the net / Dr 11970 the tax (CA-WHT12.5) / Cr 40520 the gross.
  - `markup_pct` is no longer used.
- **Settyl's settlement fee at C4 (`settlementFeeSchedule`), from 2027-01-01.**
  - Each C4 with a positive margin keeps the fee % of the margin for Settyl: Settyl Dr 10131 OWN / Cr 40510; Stabyl Payments Dr 50150 with the C3's ROUTE and CORRIDOR, and Dr 10210 the rest. `fee_pct` on the C4 overrides it.
  - A blank fee % is budget × (1 + markup) ÷ expected margin. `GET /api/v1/transfer-pricing/settlement-fee-proposal?year=` proposes a year's fee from the year before.
  - C5 is refused for any month the schedule covers.
  - C5T `otc.settlement_fee_true_up` (December, once a year) brings the year's fees to Settyl's cost base × (1 + markup), plus imported group charges at cost, less the fees charged. It can go up or down. The cost base is every Settyl expense except 50110, 61010, 70110 and 79xxx.
  - C5, the fee and C5T are zero-rated exports from Nigeria: Settyl's 40510 defaults to NG-EXPORT (0%), set once on the Tax page with a note. The tax report shows zero-rated supplies apart from exempt ones.
- **Stabyl, Inc.'s shared costs (ICR, D14).**
  - A cost belongs to a pool (PEOPLE, TECH, PROVIDER, PROFESSIONAL, PREMISES or OWNER). The pool's dated key (`sharedCostPools`: shares per company by month, and its own markup) splits it. `recipients` sets the split from an invoice. OWNER costs aren't recharged.
  - The markup is the pool's own, else `incRechargeMarkupPct` (5%).
  - Settyl's share is an imported service: Dr 61010 the gross / Cr 13016 the net / Cr 20170 the 10% WHT (`importWhtPct`, NG-WHT10). It also self-accounts the VAT (`importVatPct` 7.5%): Dr 11960 / Cr 20165 (NG-IMPVAT, not carved, and kept off BC's VAT fields). Stabyl, Inc. Dr 13013 the net / Dr 11975 the WHT.
- **Bridge's GBP cost to Stabyl, Inc. (ICB, `ic.bridge_cost_recharge`, D23)**, at cost: Stabyl Payments Dr 13015 / Cr 50130; Stabyl, Inc. Dr 50130 / Cr 13012.
- **VAT on pass-throughs (`passThroughVatRecovery`).** With a share of the VAT recoverable, the payer takes it to input VAT (Settyl 11960) and recharges the net. None is recoverable by default.
- **`GET /api/v1/intercompany/export?year=&format=csv`**: every posted intercompany charge of the year (C4 fee, C5, C5T, P7, ICR, ICB, AC, KongaPay and Mercury pass-throughs) by month, company pair and type, the base of the local transfer-pricing file. The console's Transfer pricing panel downloads it.

## Bridge fees and invoices

Bridge bills monthly in arrears (net 30) and collects from Stabyl's own USD at Bridge; nothing is taken out of a payout. The order form is a dated schedule (Settings → Bridge & Augustus; `bridgeFeeSchedule` on `PUT /api/v1/settings/otc-charges`), one row per amendment:

| From | Change |
|---|---|
| 27 Mar 2026 | Orchestration 0.075%, OUSD volume credited in full; VA deposits 0.10%; wire $10, ACH / FedNow / Faster Payments $0.50, wire return $50; minimum $8,000 a month |
| 27 Sep 2026 | Minimum $12,500 |
| 13 Oct 2026 | Orchestration 0.05%; SWIFT $20 + 0.05%; minimum $20,000 |
| 20 Oct 2026 | GBP exchange 0.25% over mid (in the rate, not invoiced) |

- **Accrued as it happens.** A4–A5, W2, R1 (return fee), R2, D2 with `virtual_account` and D6 post their fee Dr 50130 (RAIL = BRIDGE) / Cr **20120 Accrued Bridge Fees**. A payout from OUSD pays only its rail fee; one from USDC/USDT (`source_asset`) also pays orchestration. `payment_rail` is WIRE, SWIFT, ACH, FEDNOW or FPS.
- **BI `otc.bridge_invoice`** (monthly): Dr 20120 the month's accrued fees / Cr 20110 AP the invoice total; the difference is a true-up to 50130. The server fills `accrued_usd` and `minimum_accrued_usd` from the ledger, and refuses a second BI for the month. The minimum's shortfall stays accrued until Bridge bills it, or is reversed with `release_minimum: true` once Bridge waives it.
- **BM `otc.bridge_minimum_accrual`** (month end): the minimum (pro-rated by day across amendments) less the month's fees (the invoice once BI is in), Dr 50130 / Cr 20120, split across every route and corridor active in the month by its USD volume (as C5 is split by principal: with its `allocations` left out, the server sends `[{ route, corridor, principal_ngn }]` from the month's C3s): with `allocations` left out, the server sends `[{ route, corridor, usd_volume }]` from the month's C3s, the volume route margin divides by. `[{ route, corridor, amount_usd }]` sets the split by hand; a month with no trades puts it all on route A. The 50130 lines carry `commitment_usd`, the minimum's part (on BI, the re-measurement or waiver, apart from the fee true-up), so route margin keeps the commitment out of the per-trade bps.
- **BP `otc.bridge_invoice_paid`**: Dr 20110 / Cr 10330 (OWN). Send the invoice number as `external_id` so the statement line matches it.
- **Invoice reconciliation** (Statements → Bridge invoices; `POST /api/v1/bridge/activity`, `POST /api/v1/bridge/invoices`, `GET /api/v1/bridge/invoices/:period/recon`, `POST /api/v1/bridge/invoices/:invoice_no/stage`): Bridge's transaction-history CSV is tagged excluded / OUSD-discounted / standard with the invoice line each row drives, then each invoice line is checked for count, rate, classification (OUSD paid out in GBP billed as standard) and the minimum. Each variance is marked *dispute* or *in Stabyl's favour*.

## Stabyl Pro events

All post in Stabyl Payments (LCY USD) with PRODUCT = PRO, following the Stabyl Pro posting guide. TigerBeetle is the client subledger; the GL holds 21110 by ASSET, so individual client balances are not posted.

| Step | event_type | Posting |
|---|---|---|
| D1 | `pro.ngn_deposit` | Dr 10410 (CLIENT) / Cr 21110 (NGN) |
| D2 | `pro.usd_deposit` | Dr 10330 (CLIENT) / Cr 21110 (USD). `account: "AUGUSTUS"` posts to 10450 Augustus FBO (warns before Q1 2027). `virtual_account: true` accrues Bridge's VA fee (Dr 50130 / Cr 20120) |
| D3 | `pro.stablecoin_deposit` | Dr 10321–10323 (CLIENT) / Cr 21110; sweep gas Dr 50140 / Cr 10340 |
| D4 | – | cNGN deposits: `cngn.client_deposit` (cNGN tab) |
| D6 | `pro.bridge_va_onramp` | How a client's USD comes in (the OTC desk has no USD-NGN corridor): USD into the client's Bridge virtual account, credited as USDC/USDT. Dr 10321–10322 (CLIENT) / Cr 21110 `amount_credited`; `developer_fee` Dr wallet (OWN) / Cr 40260; Bridge's VA volume, rail (FedNow: Bridge's virtual accounts take `payment_rail` FEDNOW only, anything else is refused) and orchestration fees Dr 50130 / Cr 20120. With `provider: AUGUSTUS` the USD arrives in the client's Augustus FBO virtual account and is converted to USDC only, by any Schedule A incoming rail (Fedwire by default): Augustus's on-ramp fee Dr 50130 and rail fee Dr 50110, both paid from 10450 (RAIL = AUGUSTUS). CORRIDOR = USD-NGN on every line. The client then sells the coin for naira on the order book (T1) and withdraws the naira (W1) |
| D5 | `pro.multigate_deposit` | GHS / XOF, in development. Dr 10440 / Cr 21110 gross; pay-in fee (GHS 0.3%, XOF 0.25%, or `payin_fee`) Dr 50170 / Cr 10440 (OWN); optional `deposit_fee` Dr 21110 / Cr 40220 |
| T1 | `pro.order_match` | trade_date is the day it matched (empty is today; it must agree with executed_at when both are sent, and can't be in the future); credit terms run from executed_at. Each match posts between the two clients' balances: Dr 21110 seller / Cr 21110 buyer in the base, the reverse in the quote (CUSTOMER on each line). Each external side pays its trading fee on the asset it receives, Dr 21110 / Cr 40210 (COUNTERPARTY EXTERNAL or LP): the client's own `trading_fee_bps` (Clients), else `proTradingFeeBps` (5). The OTC desk and Atrium (`pro_role: ATRIUM`) pay none. `buyer_id` or `seller_id` `DESK` is the OTC desk: only the client's side posts, against client money (e.g. Dr 21110 / Cr 10321 CLIENT, Dr 10410 CLIENT / Cr 21110); the desk's side is its OTC step (A2, A2X, U1), linked by `otc_trade_id`. The desk's own fee has no entry; a third-party maker's fee on a desk order is A2b. `credit_side` BUYER or SELLER: a credit-backed order, needing the client's credit privilege and headroom in its USD limit (Clients). What it owes is Dr 11710; what it got is reserved (withdrawals refused) until T4, due `creditTermsHours` (48) after `executed_at` |
| T2 | `pro.trading_fee` | Fees not charged on a match (T1 books its own): Dr 21110 / Cr 40210, COUNTERPARTY EXTERNAL or LP. Warns when the day's T1 matches already booked fees in the asset |
| T3 | `pro.fee_sweep` | Dr 10210 (NGN), 10220 (USD) or 10411 (stablecoins) / Cr the client-money account. GHS / XOF move CLIENT → OWN inside 10440. `client_account` picks e.g. 10450 |
| T4 | `pro.credit_trade_funded` | Posts under the trade's document number (STB-…-1T4, then 2T4 for a further part payment). `funded_from` EXTERNAL (new funds): Dr the asset's client-money account (CLIENT) / Cr 11710. BALANCE (the client's Stabyl Pro balance, checked first, less what's reserved): Dr 21110 / Cr 11710, no money moves. 11710 at carrying value; a rate move to 79010 |
| T5 | `pro.credit_trade_closeout` | Posts under the trade's document number (STB-…-1T5). A credit-backed T1 past its terms, closed out with a replacement trade (send `trade_ref`, `counterparty_id` and `execution_rate`, quote per base; the rest comes from the trade). What's owed (`asset`, `amount`) is traded at `execution_rate` with another client, Atrium included, who pays its usual trading fee (not the OTC desk). The defaulting client's own fee on the match is reversed (Dr 40210 / Cr 21110), its whole reserve goes to 21120 Credit Close-out Clearing, the replacement's cost (`sold_amount`) is paid to the counterparty out of 21120, and 11710 clears at carrying value (its rate move to 79010). What's left on 21120 is the close-out gain or loss (79040), moved between client money and own funds. The default fee (`creditDefaultFeePct`, 1% of what's unpaid), at the rate in the reserved asset, comes off the client's balance: Dr 21110 / Cr 40270 (a warning if its free balance is short). Part paid (T4): the reserve and the fee reversed pro rata. |
| W1 | `pro.ngn_withdrawal` | Gross (P1): Dr 21110; Dr 50110 / Cr 10410; Cr 40250; Cr 40230. KongaPay fee NGN 50, NGN 250 from 1 Jan 2027. `presentation: "NET"` drops 50110 and 40250 |
| W2 | `pro.usd_withdrawal` | Dr 21110 / Cr 10330 (CLIENT). Bridge's fee for the `payment_rail` (WIRE $10, SWIFT $20 + 0.05%, ACH / FedNow $0.50; `swift: true` still means SWIFT; or `bridge_fee_usd`) accrues Dr 50130 / Cr 20120: Bridge invoices it monthly. `client_charge_usd` Dr 21110 / Cr 40240, and moves from CLIENT to OWN inside 10330 |
| W3 | `pro.stablecoin_withdrawal` | Dr 21110 (amount + charges) / Cr hot wallet; Cr 40610 MTM charge (REBALANCING); Cr 40240 network fee; gas Dr 50140 / Cr 10340 |
| W4 | `pro.multigate_payout` | GHS / XOF, in development. Dr 21110 / Cr 10440; payout fee (GHS 10, XOF 1,100, or `payout_fee`) Dr 50110 / Cr 10440 (OWN) |

New accounts: 10440 Multigate Virtual Accounts (GHS, XOF), 10450 Augustus FBO – USD, 79040 Gain / Loss on Credit Trade Close-outs.

The client-funds control (`GET /api/v1/controls/client-funds`, Overview page) tests each asset's client-money accounts (`CLIENT_MONEY_ACCOUNTS` in domain.js) against 21110:
- Pooled accounts (10440, 10325) count only their lines in that asset.
- A client-money account whose own (OWN) balance is overdrawn counts as a shortfall: a rail fee paid from Stabyl's money before any was there was paid with client money.
- A shortfall covered by open credit trades says so.
- `credit` lists 11710 open by customer and asset, oldest unfunded trade first. Anything older than `CREDIT_TERMS_DAYS` (1 day, an assumption until the credit policy, P4) is flagged overdue.

Not built: the month-end steps (§7), which are BC procedures or are covered elsewhere, and the fee-revenue, desk-activity, NGN-payout and gas controls, which need TigerBeetle, the trade tape or the KongaPay report. Open decisions P1 (gross shown by default), P2 (who earns the NGN withdrawal fee), P3, P4, P5 and P7 are unchanged.

## Treasury events

All post in Stabyl Payments (LCY USD) with PRODUCT = TREASURY and RAIL = the partner, following the Treasury Revenue posting guide.

| Step | event_type | Posting |
|---|---|---|
| OS1 | – | No entry. OUSD wallets are tagged HOLDER = CLIENT / OWN; registration is checked by the treasury control |
| OS2 | `treasury.os_fee_accrual` | Dr 11610 / Cr 40310, net of the programme fee (T2). `presentation: "GROSS"` with `programme_fee_usd` books 40310 gross and the fee to 50310 |
| OS4 | `treasury.os_fee_trueup` | Statement vs accrual: Dr/Cr 11610 / 40310 in the month the statement arrives |
| OS3 (–OS4) | `treasury.os_fee_received` | Dr 10326 at fair value / Cr 11610 `accrued_usd`; a quantity difference trues up 40310, a value difference (OUSD ≠ $1) goes to 79010 |
| OS5 | `treasury.rewards_transfer` | 10326 → 10323 (or 10325), gas Dr 50140 / Cr 10340 |
| OS6 | `treasury.ousd_conversion` | Dr 10323 OUSD / Cr 10322 USDC or 10330 USD; spread to 50135, gas to 50140; `rail` CODEX or OPENFX |
| BR1 | `treasury.bridge_rewards` | Dr 10325 (USDB) / Cr 40320 at fair value. Refused after 31 Oct 2026 (BR2) |
| BR3 | `treasury.bridge_usdb_to_ousd` | Dr 10325 (OUSD) at fair value / Cr 10325 (USDB) at carrying value; difference to 79010 |

10325 now holds USDB or OUSD (ASSET tells them apart). `GET /api/v1/controls/treasury` runs the guide's section 7 controls:
- Open Standard accrued vs settled by period, unpaid 30 days after month-end flagged.
- OUSD held per wallet account and whether it is registered (`OUSD_WALLETS` in domain.js; agree it to the portal's list).
- TREASURY spread and gas by partner, to agree to the Codex / OpenFX statements.
- The Bridge cut-off.

The client / own split test is in the client-funds control: client OUSD covers 10323 and 10325.

**Live Business Central.** Treasury journals go to the `GENERAL/TREASURY` batch in Stabyl Payments: wallet lines in their coin (`currencyCode` OUSD, USDB or USDC, with the fair-value `amountLCY`), everything else in USD. `npm run test:engine` checks that request for every treasury event. Folder *7 Treasury cycle* of the Postman collection (`postman/Stabyl-technical-user.postman_collection.json`, environment `postman/environments/local.postman_environment.json`) posts BR1, BR3, OS2, OS4, OS3, OS5 and OS6 to BC and asserts each one has G/L entries. It runs the BC FX reconciliation before and after, and passes when the run leaves every wallet account's console-vs-BC difference unchanged. 10325 has no fixed currency in BC; the reconciliation still lists it (and the other multi-asset accounts) so a USDB or OUSD balance that only BC holds shows up.

Not implemented, because the guide names no account: BR1's month-end accrual of unpaid reward days. Open decisions T1 (revenue on client balances) and T3 (stablecoin measurement) are unchanged.

## cNGN events

All post in Stabyl Payments (LCY USD) with PRODUCT = CNGN and RAIL = the partner, following the cNGN posting guide. The CNGN currency code carries the NGN daily rate while the peg holds (C2), so the at-par legs only produce FX when they post on different days.

| Step | event_type | Posting |
|---|---|---|
| M1 | `cngn.mint_sent` | Dr 11640 / Cr 10210 (NGN). KongaPay fee (NGN 50, NGN 250 from 1 Jan 2027) and an optional `strails_fee_ngn` to 50110 |
| M2 | `cngn.minted` | Dr 10324 (OWN) / Cr 11640 at its carrying value; a rate move since M1 to 79010 |
| M3 | `cngn.redemption_sent` | Dr 11650 / Cr 10324 (OWN) at par; optional `gas_usd`. Warns over ₦500M (one business day's notice) |
| M4 | `cngn.redemption_received` | Dr 10210 / Cr 11650 at its carrying value; a rate move since M3 to 79010 |
| M5 | `cngn.gas` | Dr 50140 / Cr 10340, for gas not posted with its transfer (the other cNGN events take `gas_usd`) |
| CD1–CD2 | `cngn.client_deposit` | Dr 10324 (CLIENT) / Cr 21110; 2 bps fee (`fee_bps`) Dr 21110 / Cr 40430, moved CLIENT → OWN in 10324; sweep gas to 50140 |
| CD3 | `cngn.client_withdrawal` | Dr 21110 / Cr 10324 (CLIENT); gas to 50140; `gas_recovered_cngn` Dr 21110 / Cr 40240 and moved CLIENT → OWN. `fee_bps` (default 0) to 40430 with a warning until C4 is decided |
| V2 | `cngn.vantage_accrual` | Dr 11620 / Cr 40410: balance × `rate_pa` (9%) × `days` ÷ 365. Optional `client_balance_cngn` records the CLIENT / OWN split for C1 as a memo |
| V3 | `cngn.vantage_payment` | Dr 10324 (OWN) / Cr 11620 (`accrued_cngn`, default the open balance) at its carrying value; a statement difference trues up 40410, a rate move goes to 79010 |
| PR1 | `cngn.polytope_accrual` | Dr 11630 / Cr 40420 (NGN): `bps` (2) × qualifying volume |
| PR2 | `cngn.polytope_payment` | Dr 10321 / 10322 (USDT / USDC) or 10210 (NGN) / Cr 11630 (`receivable_ngn`, default the open balance) at its carrying value. Paid in NGN, a quantity difference trues up 40420; any value difference goes to 79010 |

`GET /api/v1/controls/cngn` runs the guide's section 9 controls (also on the Overview page): 10324 by holder; 10324 (CLIENT) vs 21110; mint and redemption receivables open more than one business day; the Vantage incentive by Saturday–Friday week (accrued vs 9% × balance ÷ 365 vs paid); Polytope receivables unpaid after T+5; the deposit fee vs 2 bps × deposits; CNGN gas. The external sides (on-chain wallets, Vantage and Polytope statements, Wrapped CBDC confirmations, TigerBeetle) are not in the console: each row gives the ledger figure to agree to them.

Open decisions C1 (keeping the incentive on client cNGN), C4 (a withdrawal fee), C5 (stablecoin measurement) and C6 (minting route and StRails rate card) are unchanged.

## Intercompany settlement

`ic.settlement` settles an open intercompany balance in cash, at least monthly (guide: Intercompany). Stabyl Payments is always one side; `partner` is the other, and `payer` is whichever entity owes the balance:

| Pair | Currency | Partner | Stabyl Payments |
|---|---|---|---|
| Settyl | NGN (`amount_ngn`) | 10131 KongaPay (HOLDER = OWN) ⇄ 13012 Due To – Stabyl Payments | 10210 Operating Bank – NGN ⇄ 13013 Due From – Settyl |
| Stabyl, Inc. | USD (`amount_usd`) | 10510 Mercury ⇄ 13012 Due To – Stabyl Payments | 10220 Operating Bank – USD ⇄ 13015 Due From – Stabyl, Inc. |

```json
{ "event_type": "ic.settlement", "external_id": "KPAY-IC-202612", "value_date": "2026-12-31",
  "payload": { "partner": "SETTYL", "payer": "STABYL-PAY", "amount_ngn": 7686.78, "period": "2026-12" } }
```

In Stabyl Payments, 13013 clears at its book rate and the naira moves at the BC daily rate, so the difference is realised FX on 79010, tagged with `product` (default OTC) and `corridor` (default NGN-USD). The amount can be part of the balance but not more: staging refuses a payer that owes nothing or an amount above the open balance in the platform's ledger. Read the balance from BC first, because unposted drafts count toward it. Documents are numbered `GL-YYMMDD-nnnn`.

**Fee recharges** are kept apart from the trade balances: KongaPay's payout fee, recharged by Settyl on A1, B1, P2 and C2R, and Mercury's payout fee, recharged by Stabyl, Inc. on B2-Inc and R2. They sit on the partner's 13011 Due From – Stabyl Payments against Stabyl Payments' 13014 (Settyl) or 13016 (Stabyl, Inc.). Settle them with `"balance": "RECHARGE"` (the default, `TRADE`, settles the table above). Only Stabyl Payments owes a recharge, so `payer` is always `STABYL-PAY`:

| Pair | Partner | Stabyl Payments |
|---|---|---|
| Settyl (NGN) | Dr 10131 KongaPay (OWN) / Cr 13011 | Dr 13014 Due To – Settyl (book rate, difference to 79010) / Cr 10210 |
| Stabyl, Inc. (USD) | Dr 10510 Mercury / Cr 13011 | Dr 13016 Due To – Stabyl, Inc. / Cr 10220 |

```json
{ "event_type": "ic.settlement", "external_id": "MERC-IC-202612", "value_date": "2026-12-31",
  "payload": { "partner": "STABYL-INC", "payer": "STABYL-PAY", "balance": "RECHARGE", "amount_usd": 10, "period": "2026-12" } }
```

## Tax

All three companies are in one BC environment with the **Canadian (CA) localization**. Each company maps its tax codes (`TAX_CODES`, `server/domain.js`) onto the same North American sales tax objects: a tax jurisdiction, tax area, tax group and tax detail per code.

| Company | Codes | Accounts |
| --- | --- | --- |
| Stabyl Payments (USD) | CA-EXEMPT, CA-GST5, CA-HST13 | 20150 Sales Tax Payable (GST/HST), 11950 ITC Receivable |
| Settyl (NGN) | NG-VAT7.5, NG-EXEMPT, NG-WHT5, NG-WHT10 | 20160 VAT Output, 11960 VAT Input, 20170 WHT Payable, 11970 WHT Receivable |
| Stabyl, Inc. (USD) | US-NONTAX | 20150, 11950 |

- **Which lines carry a code.** Every revenue line carries its company's default code. The built-in defaults (`TAX_DEFAULTS`) are exempt or non-taxable until the advisors' tax matrix is signed off. The Tax page's **Default tax codes** panel (`GET`/`PUT /api/v1/tax/defaults`, settings permission) changes them per account, revenue (output tax) or expense (input tax), with a note; the change is kept in the console's settings with its history and applies to journals built after it. A rule line, or a manual journal line, can set its own `tax_code`, or `null` to leave the default off.
- **The engine carves the tax out.** Payload amounts are tax-inclusive. A GST/HST or VAT line keeps the base and is followed by a tax line on the same side: to the payable account on revenue (output tax), to the receivable account otherwise (input tax). Cash and client lines don't change. For example, USD 113 at CA-HST13 is 100 to 40120 and 13 to 20150. A zero-rate code only tags the line, so the report shows exempt supplies.
- **WHT** is an explicit deduction line that a rule posts, tagged with its code and the gross it was deducted from (`wht_base`); the engine checks the amount. Settyl deducts it when it pays agent commission (AC, 20170).
- **To BC.** With `BC_SEND_TAX=true`, a taxed line carries its tax area, tax group, Tax Liable and Gen. Posting Type (Sale or Purchase). The engine's tax line folds into its base line, so BC works the tax out itself, posts it to the same tax account and writes its tax entries; those feed BC's GST/HST return. While `BC_SEND_TAX` is off (the default), tax lines post as plain G/L lines. A simulated post refuses a tax line that no longer matches its rate. Set-up and the one-line test that settles `BC_TAX_AMOUNT_BASIS` are in [docs/BC-SETUP.md](docs/BC-SETUP.md), step 2d.
- **Tax report** (console → Tax, `GET /api/v1/tax/report?company=&from=&to=`) shows, per company and period and by code: taxable and exempt supplies, output and input tax, and WHT deducted and suffered, in LCY.
  - Stabyl Payments' figures also come in **CAD**, at each line's posting-date rate from the rate history. The GST/HST return is filed in CAD, and its LCY is USD.
  - It is the source for the returns BC doesn't produce: Nigeria, the UK later, and Canada if not from BC.
  - The CSV has every tax line.
- **Controls (month-end).**
  - `tax.lines` is in the registry: tax lines still match their rates, WHT matches its gross, and no line on a tax account lacks a tax code.
  - **Reconcile with BC** (`GET /api/v1/controls/tax-reconciliation?month=YYYY-MM`, live) compares GST/HST and VAT with BC's tax entries per code and document, and WHT with BC's net change on 20170 and 11970.

## Seeded scenario (Dec 2026)

- OTC Route B-direct trade using the guide's per-transaction figures, fully settled (C2 → C3 → B1 → B2 → C4)
- A Route A trade re-routed through LP01 after an arbitrage sale (A2X → C3R → B2D, C4 staged; 40130 gain USD 94.47), and a Route A fill at A2 where the tracker offers A3 or Arbitrage
- OTC Route A trade using the guide's batch figures, part-way through settlement. The client-funds control flags NGN 542,239.40 of margin not yet remitted (C4 is staged)
- OTC agents: Ade Introductions (AG-001, 10% of spread + fee) introduced Adeyemi Imports, whose B-direct C3 accrued NGN 14,293.35, paid at AC net of 5% WHT (NGN 13,578.68 paid, 714.67 to 20140); Kano Brokers (AG-002, NGN 0.50 per USD) introduced Ogun Textiles, whose B-via C3 accrued NGN 2,413.79, still open (the tracker offers Pay Kano Brokers)
- A USDT off-ramp through Augustus (route A variant BANK) for Delta Cocoa: O1 → O2 → A3a USDT to USDC → A3d Augustus off-ramp, with the USD 49,855 payout (A4b) staged
- A Blotter trade with no `route`, which fails validation ("ROUTE is mandatory": gap D12)
- A late September accrual that BC rejects (outside the allowed posting dates, 1 Oct – 31 Dec 2026)
- A pre-funded Route B-direct trade end to end (C1, P1, P2, C3 to 11010, B2-direct, P6, P3, P4, C4 from own funds, P5), with the December cost-of-funds recharge (P7) staged
- A Route B-via trade (IFX receipt posted, IFX payout staged) and a Route B-Inc trade (Mercury receipt posted, intercompany payout approved)
- An open rate lock settling at T+7, listed by the locked-quotes control as not regular-way (D3)
- A third-party maker's fee on the Route A desk fill (A2b) and Settyl's November settlement service fee (C5), split by route
- Stabyl Pro deposits, fees and withdrawals with unswept fees showing in the client-money test; USD in and out through Bridge (D2, W2); an Atrium credit-backed order paid the next day (T1 → T4) and a Meridian one that defaulted and was closed out with a replacement trade at a loss (T1 → T5); cNGN minting and redemption, a client deposit and withdrawal, Vantage accruals with the Friday payment staged, a Polytope rebate accrued and paid in USDT; Rebalancing flows; a manual journal waiting for a checker
- Bridge October and November 2026: the transaction history and both invoices (INV23477, INV25757) keyed. October is closed (BM, BI, BP posted; $575.49 to dispute, $2,563.15 of minimum not billed); November's BM is posted and its BI staged ($35.88 to dispute, $19,044.30 of minimum not billed). Also a USD-NGN virtual-account on-ramp (D6) and a manual journal accruing October's unbilled SWIFT and FedNow fees
- Treasury: October Bridge USDB rewards and the switch to OUSD (BR1, BR3); the guide's October Open Standard example (OS2 $34,000 → OS4 $120 true-up → OS3 34,120 OUSD on 9 Nov → OS5 to treasury); November accrued with its 9 Dec receipt staged; a USDC → OUSD conversion via Codex (OS6)

## Trade scenarios posted to Business Central (Postman)

`postman/Stabyl-trade-scenarios.postman_collection.json` posts a worked trade for every OTC, Stabyl Pro and cNGN flow to Business Central, one folder per scenario. Each step is a platform event sent with `direct: true`, so it is staged, approved and posted in one call. That needs the technical user's API key. Every response is checked: it must be `posted`, with BC G/L entries for each document, plus the key lines of the step.

| Folders | What they post |
|---|---|
| 01–18 OTC | Route B-direct, B-via (paid into Wema, C2S), B-Inc (Providus, C2S). Route A via Bridge, Augustus (BANK) and an external LP (paid to KongaPay directly). Arbitrage (A2X + C3R). Payout returned and re-sent (R1, R2). A daily batch C3 over three clients locked at different client rates and quotes. A partial fill with the rest refunded, and one completed later (fill 2). A top-up (C2B). A cancellation (C2R, at the console's cancellation fee) and an excess refund. An FX forward (lock settling after T+2). The pre-funded cycle (P1–P7; P1 an earmark with no G/L entry, P7 at cost grossed up for Part XIII). The NGN-GBP and NGN-EUR corridors. The month's settlement fee (C5). Transfer pricing (18): a trade whose C4 keeps Settyl's settlement fee, the Stabyl, Inc. recharge split 80/20 with Settyl's share an imported service and by a pool's own key. Previewed, since posting would repeat a once-only entry or shrink the shared facility: P0, P6I, the month's P7 (idle and handling), C5 refused in 2027, C5T up and down, P5 with `repaid_to_kongapay`, and D23 (ICB). The maker's exchange fee (A2b) appears in 04, 06 and 07, covering NGN, USDT and USDC and the EXTERNAL and LP counterparties. The USD-NGN corridor is not included. |
| P1–P8 Stabyl Pro | NGN, USD and stablecoin deposits and withdrawals (W1 GROSS and NET; W2 wire and SWIFT). Rebalancing through Codex before the USDT withdrawal (RB2, RB3). The Bridge virtual-account on-ramp (D6) on every asset (USDC, USDT, OUSD) by FedNow (another rail refused), with the fee from the console, as sent, or `bridge_fee_usd`; the Augustus on-ramp (USDC by Fedwire; USDT refused). Multigate GHS and XOF. Credit-backed orders paid (T1 → T4) and closed out with a replacement trade (T1 → T5). Trading fees for every counterparty and their sweep. P8: order-book matches (T1) between clients and against the OTC desk, credit-backed orders refused without the privilege or over the limit, a reserved coin that can't be withdrawn, paid (T4) and closed out at spot with the default fee (T5). |
| N1–N4 cNGN | Mint and redeem (M1–M5, PORTAL and STRAILS). A client deposit and withdrawal. Vantage accruals and the weekly payment with its true-up. Polytope accruals paid in USDT, USDC and NGN. |
| T1 Treasury | The Open Standard fee accrued (OS2), trued up (OS4), received in OUSD (OS3) and swept to the treasury wallet (OS5). USDC → OUSD through Codex (OS6). Bridge USDB rewards refused after 31 Oct 2026 (BR1, previewed for October) and USDB → OUSD (BR3). The treasury control. |
| W1–W3 | Intercompany settlement of what is open. The month's Bridge invoice (BM, BI keyed from the ledger, BP). The month-end revaluation (FX1, W2b) and its reversal, staged, approved and posted (skipped when there is nothing to revalue or no closing rates for the day). The controls, read-only. |

Value dates are today − 10, − 3, − 2 and − 1, so every date is in the past and inside BC's allowed posting window. Set `runDate` to run as of another day. Each run takes new external IDs and Document Nos, so the collection can be run again. On a rerun, W2 skips a month already invoiced.

**November and December runs.** Two environments set `runDate`: `postman/environments/november.postman_environment.json` (as of 2026-11-20) and `december.postman_environment.json` (as of 2026-12-20), so each run posts on the 10th, 17th, 18th and 19th of its month. Import both, paste the key as `apiKey`'s current value, pick one and run the whole collection, then switch and run again (from the CLI: `-e postman/environments/november.postman_environment.json`). Switching environment starts a new run by itself. The November run needs November's closing rates in the rate history: the server fetches from `OXR_HISTORY_FROM` (default 2026-12-01), so check Settings → Rates (rate history) first.

```sh
postman collection run postman/Stabyl-trade-scenarios.postman_collection.json --env-var apiKey=<technical user key>
# a local server instead: --env-var baseUrl=http://localhost:8787/api/v1
# in simulated mode, add --env-var expectSimulated=true
```

Edit the scenarios in `postman/scripts/build-trade-scenarios.mjs`, then run `node postman/scripts/build-trade-scenarios.mjs` to regenerate the JSON.

## Code map

```
server/
  domain.js    companies, chart of accounts, dimensions, rates
  rules.js     one posting rule per guide step: event payload → documents per company
  bridgeFees.js Bridge's order form by date, fee per transaction, history tagging and the invoice reconciliation
  engine.js    LCY translation (deal rate, BC daily rate, or book rate when relieving an NGN balance), mandatory dimensions, balance + 79030 rounding
  service.js   staging workflow, idempotency, maker-checker, ledgers, trial balance, client-funds controls
  controls/    OTC daily controls (guide §13): lib.js helpers, otc.js one function per control, recon.js reconciling items,
               matching.js statement-line import and matching, bridgeInvoice.js Bridge history, invoices and their control,
               tax.js tax.lines and the BC tax reconciliation,
               index.js registry, statements, runs and sign-off
  fixtures/    anonymised Bridge history and invoices (Oct–Nov 2026) for the seed and self-test
  tax.js       tax report per company and period, by tax code (LCY, and CAD for Stabyl Payments)
  bc.js        builds the BC OData $batch request (tax fields, tax lines folded); simulates posting and the posting-date lock
  index.js     HTTP API (no framework) + static hosting of the built console
src/           React + TanStack Router + Tailwind console (reuses the existing Stabyl components)
```

## Posting to a real Business Central environment

Posting is simulated by default. To post to a Business Central trial or sandbox, follow **[docs/BC-SETUP.md](docs/BC-SETUP.md)**. In short:

1. Sign up for a BC trial, create a sandbox and the three companies, and register an Entra app that BC trusts.
2. Publish the AL extension in `bc-extension/`. It exposes `api/stabyl/posting/v1.0`: journal lines with `currencyCode` and `amountLCY` (posts at the deal rate) and deep-inserted dimensions, journal batches with a post action, and set-up entities.
3. Copy `.env.example` to `.env`, then run `npm run bc:check` and `npm run bc:setup`. These create the accounts, dimensions, currencies and batches in each company.
4. Set `BC_MODE=live`. Posting then sends one atomic `$batch` per journal, checks for G/L entries already in BC before sending, and retries HTTP 429 with backoff.

**Consolidation.** Three layers, all in one BC environment: MEM is the day-to-day group view (COMPANY as Global Dimension 1), the console's group trial balance and management accounts are the management view at one closing rate, and the BC consolidation company **Stabyl Group** (USD) produces the statutory group accounts. `bc:setup` builds Stabyl Group's chart, statement lines and one business unit per company, and gives every account in the three companies its consolidation account and translation method: income statement at the month's average rate, balance sheet at the closing rate, equity at historical rates. The Due From / Due To accounts 13011–13016 consolidate into one elimination account per company pair (13091–13093), and the recharges 40510 / 40520 / 50150 / 50160 into 49900, so the eliminations happen in the run itself. VAT on a recharge (Settyl's 40510 at NG-VAT7.5) is not eliminated: Settyl's income is net of it while Stabyl Payments' cost is gross, so the console's management view shows it as the group's cost on its own line, **Irrecoverable VAT on Intercompany Recharges** (`IC-VAT`, under cost of sales; none where the payer recovers it as input VAT), and 50150 / 50160 eliminate to zero, and in Stabyl Group it is what is left on 49900 besides the translation difference. At month-end, after the revaluation is posted, `POST /api/v1/consolidation/rates` sets each foreign-currency business unit's average and closing rate from the rate history (the CBN for NGN), a person runs consolidation in Stabyl Group, and `GET /api/v1/controls/consolidation-eliminations` confirms 13091–13093 net to zero. The console's **Consolidation** page runs these steps for a month, the revaluation and its reversal included (all but the run in BC), and shows the group statements from Stabyl Group's posted entries (`GET /api/v1/consolidation/statements?month=YYYY-MM`). Steps in [docs/BC-SETUP.md](docs/BC-SETUP.md), step 2c.

| File | Role |
| --- | --- |
| `server/bcConfig.js` | `.env` settings (`BC_MODE`, tenant, environment, app credentials, company mapping) |
| `server/bcClient.js` | Entra token, throttling retry, company and batch lookups |
| `server/bc.js` | `$batch` builder, simulator, `livePost` |
| `server/bc-setup.js` | `bc:check` / `bc:setup` |
| `server/groupStatements.js` | Group statements from Stabyl Group's G/L entries (Consolidation page, `/consolidation/statements`) |
| `server/bc-group-statements.js` | `bc:group-statements`: a month's group statements from Stabyl Group's G/L entries, as CSV |
| `server/consolidation.js` | Stabyl Group: business units' monthly rates, elimination check |
| `server/controls/tax.js` | Tax reconciliation against BC's tax entries and WHT balances |
| `bc-extension/` | AL extension (API pages, posting codeunit, permission set) |

Map the illustrative account numbers to the signed-off Stabyl chart of accounts before production.
