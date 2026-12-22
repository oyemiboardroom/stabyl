# Connecting the GL console to a Business Central trial

This guide takes the console from simulated posting to a real Microsoft Dynamics 365 Business Central environment. Steps 1–3 happen in Microsoft's portals and need a person to sign in. Steps 4–6 are scripted in this repo.

| Step | Where | Time |
| --- | --- | --- |
| 1. Sign up for a Business Central trial | dynamics.microsoft.com | 10 min |
| 2. Create a sandbox and the three companies | BC admin center, BC | 15 min |
| 2b. Install and configure Binary Stream MEM | BC | 30 min |
| 3. Register the Entra app and trust it in BC | Azure portal, BC | 15 min |
| 4. Publish the AL extension | VS Code | 10 min |
| 5. `npm run bc:check` then `npm run bc:setup` | this repo | 5 min |
| 6. `BC_MODE=live` and post a journal | this repo | 2 min |
| 7. Starting over: delete and recreate the companies | BC, this repo | 30 min |

## 1. Sign up for the trial

1. Go to <https://dynamics.microsoft.com/business-central/overview/> and choose **Try for free**.
2. Enter a **work or school email address**. Gmail and Outlook.com addresses aren't accepted. If your domain has no Microsoft 365 tenant, the sign-up creates one, for example `stabyl.onmicrosoft.com`. You become its global admin.
3. Verify by phone, pick the country (this sets the BC localization, so choose **United States** or **Canada** for USD as the local currency) and finish. The trial runs for 30 days and can be extended once by 30 days from inside BC.
4. Note the **tenant**: the `xxxx.onmicrosoft.com` domain or the Directory (tenant) ID shown in the Azure portal under *Microsoft Entra ID → Overview*. This is `BC_TENANT_ID`.

## 2. Environment and companies

1. Open the admin center at `https://businesscentral.dynamics.com/<tenant>/admin`. Under **Environments → New**, create a **Sandbox** (ours is named `StabSandbox`). Its name is `BC_ENVIRONMENT`. If the trial won't create a sandbox, use the trial's `Production` environment and set `BC_ENVIRONMENT=Production`.
2. Open the environment and search for **Companies → New**. In the *Create New Company* wizard, create three companies with **no sample data**, named exactly:
   - `Stabyl Payments Ltd` (local currency USD)
   - `Settyl Limited` (local currency NGN)
   - `Stabyl, Inc.` (local currency USD)

   Use new, empty companies rather than CRONUS. CRONUS's chart of accounts uses some of the same account numbers as headings or totals, and its local currency can't be changed once it has entries. If you choose other names, set `BC_COMPANY_*` in `.env`.

3. In **each** new company, before running `bc:setup`:
   - Open **General Journals** once. BC creates the `GENERAL` journal template when the page opens, and `bc:setup` puts the Stabyl batches under it. A company created with no set-up data has no template, so creating the batches fails.
   - Open **Accounting Periods → Create Year**: starting date 2026-01-01 (the first year you will post in), 12 periods, period length `1M`. Run it again for each later year up to the end of next year. Then check that **New Fiscal Year** is ticked on each 1 January row, and tick it where it isn't. `bc:setup` tries to create the periods itself, but on BC 29 the *Create Fiscal Year* report creates nothing when it is run through the API.

   If the trial was created with another country's localization (for example the environment opens on **CRONUS UK Ltd.** with GBP), you don't need a new trial. New empty companies start without entries, so `bc:setup -- --set-lcy` (step 5) can set USD or NGN as their local currency. Leave CRONUS alone.

## 2b. Binary Stream Multi-Entity Management (MEM)

The integration keeps one BC company per legal entity and also tags every journal line with the `COMPANY` dimension (STABYL-PAY, SETTYL, STABYL-INC). MEM uses that dimension to identify the entity for consolidation, entity reporting and intercompany elimination.

Menu and page names differ between MEM versions. Check them against Binary Stream's documentation for the version you install.

1. In BC, open **Extension Management → Marketplace**, find Binary Stream **Multi-Entity Management** and install it in the environment. Your Binary Stream partner may provide a licence key or a separate install link.
2. Finish steps 3–5 first, so that `bc:setup` has created the `COMPANY` dimension and its values in each company.
3. In **each** of the three companies, open **Change Global Dimensions** and set **Global Dimension 1 = COMPANY**. BC rewrites existing entries, so do this before you post much.
4. In **each** company, run **Assisted Setup → Set up Multi-Entity Management**:
   - **Entity Dimension:** Global Dimension 1 Code (`COMPANY`).
   - **Access to All Entities:** on.
   - **Disable Intercompany Distribution:** off.
   - **Stop Posting w/o Intercompany:** off.
   - **Install the MEM Sample Data:** off.

   MEM entities are dimension values *within one company*. MEM's due-to/due-from (on the **MEM Intercompany Setup** page) only applies to a transaction in one company that involves two entities. Each Stabyl company posts only its own `COMPANY` value, so MEM's distribution never triggers on API journals. Cross-company intercompany is posted by the integration itself, as one balanced document per company through the intercompany current accounts:

   | Account | Type | Held by |
   | --- | --- | --- |
   | 13010 Intercompany Current Accounts | Total (`13011..13016`) | all |
   | 13011 Due From – Stabyl Payments / 13012 Due To – Stabyl Payments | Posting | Settyl, Stabyl Inc. |
   | 13013 Due From – Settyl / 13014 Due To – Settyl | Posting | Stabyl Payments, Stabyl Inc. |
   | 13015 Due From – Stabyl, Inc. / 13016 Due To – Stabyl, Inc. | Posting | Stabyl Payments, Settyl |

   Each intercompany leg posts to the account for its counterparty. Settyl's side of the OTC flows goes to 13012 Due To – Stabyl Payments and Stabyl Payments' side to 13013 Due From – Settyl. 13010 can't be posted to. `bc:setup` creates these accounts, and converts an existing posting 13010 to the Total account if it has no entries.

   Optionally, add MEM Intercompany Setup pairs that use the same accounts (for example, in Stabyl Payments: originating STABYL-PAY, destination SETTYL, Due To 13014, Due From 13013), so that a multi-entity journal keyed by hand lands on the same accounts. Don't enable MEM's **Intercompany Suite** for these companies while `BC_SEND_IC_PARTNER=false`. It would create the partner-side document that the integration already posts. If intercompany posting later moves to MEM's intercompany journal, the integration must send only the originating side. Before relying on it, force the destination company to fail in the demo and confirm that MEM posts neither side.
5. If MEM ships a permission set that's needed to post, add it to the Entra app on **Microsoft Entra Applications**, next to D365 AUTOMATION and STABYL POSTING.
6. Set `BC_REQUIRE_MEM=true` in `.env` and run `npm run bc:check`. It should report the Binary Stream extension as installed and `Global Dimension 1 is COMPANY` in all three companies. With the flag set, a company without COMPANY as Global Dimension 1 counts as a problem and the check exits with an error.
7. Post one intercompany journal live (for example the cNGN C2 sample) and confirm that MEM's posting validations accept the API-created lines, and that the consolidated view eliminates the 13011–13016 balances.

## 3. Entra app (client credentials)

1. In the [Azure portal](https://portal.azure.com), go to **Microsoft Entra ID → App registrations → New registration**. Name it `Stabyl GL Posting`, choose single tenant, and leave the redirect URI empty. Copy the **Application (client) ID** (`BC_CLIENT_ID`).
2. Under **Certificates & secrets → New client secret**, copy the secret **value** (`BC_CLIENT_SECRET`). It is shown only once.
3. Under **API permissions → Add a permission → Dynamics 365 Business Central → Application permissions**, add `API.ReadWrite.All` and `Automation.ReadWrite.All`, then choose **Grant admin consent**.
4. In Business Central, search for **Microsoft Entra Applications → New**:
   - Client ID: the app's client ID. Description: `Stabyl GL Posting`. State: **Enabled**.
   - User Permission Sets: add **D365 AUTOMATION** with Company blank (all companies). Add **STABYL POSTING** after step 4.
   - Choose **Grant Consent** and sign in as the admin.

## 4. Publish the AL extension (`bc-extension/`)

The extension adds `api/stabyl/posting/v1.0`, which includes:

- `journalLines` with `currencyCode`, `amountLCY` (sets the currency factor so lines post at the deal rate) and deep-inserted `dimensionSetLines`
- `journalBatches` with the `Microsoft.NAV.post` action
- set-up entities used by `bc:setup`: `glAccounts`, `dimensions`, `dimensionValues`, `currencies`, `exchangeRates` and `generalLedgerSetups`
- financial statement set-up (from 1.0.0.13): `accountCategories` (G/L Account Categories), `financialReports` (read-only, with status), the account's `accountSubcategoryEntryNo`, and the `generalLedgerSetups` actions `Microsoft.NAV.initializeAccountCategories`, `Microsoft.NAV.generateFinancialReports` and `Microsoft.NAV.createFiscalYears`, and the editable `financialReportPeriodType`

To publish to a sandbox:

1. In VS Code, install the **AL Language** extension (`ms-dynamics-smb.al`).
2. Open the `bc-extension` folder. In `.vscode/launch.json`, set `tenant` and `environmentName`.
3. Run **AL: Download Symbols** (sign in as the admin), then **F5** (publish). The build must finish with no errors.
4. Go back to *Microsoft Entra Applications* and add the **STABYL POSTING** permission set to the app.

To publish to a production environment instead, run **AL: Package** and upload the `.app` file in BC under **Extension Management → Manage → Upload Extension**.

To publish a later version of the extension, run `npm run bc:publish`. The extension is installed once for the whole environment, so deleting or adding companies doesn't remove it.

## 5. Check and set up the companies

```bash
cp .env.example .env       # fill in BC_TENANT_ID, BC_ENVIRONMENT, BC_CLIENT_ID, BC_CLIENT_SECRET
npm run bc:check           # read-only: token, companies, extension, what's missing
npm run bc:setup -- --set-lcy --posting-window 2026-10-01..2026-12-31
npm run bc:check           # should end with "ready"
```

`bc:setup` only adds records that are missing. It never edits or deletes existing ones. In each company it creates:

- the Stabyl G/L accounts for that company
- the 10 dimensions and their values (LP01–LP99 for RAIL; CUSTOMER values are created on first use)
- every Stabyl currency other than the company's local currency, with a starting exchange rate dated 2026-01-01 (OTC lines override it with the deal rate)
- with `--rates oxr:2026-12-01..2026-12-31`, daily exchange rates from the agreed sources: NGN (and CNGN) at the CBN official rate, every other currency from Open Exchange Rates (needs `OXR_APP_ID` in `.env` and a plan with historical rates; `--rates oxr` alone loads today's). Past days use OXR's end-of-day rate, today its latest. Stablecoins are held at their peg: USDT, USDC, OUSD and USDB at 1 USD, CNGN at the NGN rate. Load them before month-end translation. Without them every posting date uses the 1 January rate.
- in live mode the API server then keeps BC up to date by itself: within an hour of midnight UTC it fetches the day that just closed and adds that day's rates in every company (the Rate history table on Accounts → Rates & BC shows which days are in BC). It adds the rates BC doesn't have and replaces any that differ from the console's rate history (for example the December 2026 days whose NGN was re-sourced from OXR to the CBN), deleting and re-inserting the rate so its adjustment amounts follow; `bc:setup --rates` itself never changes an existing rate. A day waits for the CBN's NGN rate (normally out the next morning) before it is loaded. These rates never translate a Stabyl posting: each journal line is sent with its LCY amount, so a trade posted during the day at the intraday rate keeps that amount after the closing rate arrives (see the README, "Rates: deal, daily and book").
- or `--rates rates.csv`: the same from a file, one line per `date,currency,units_per_usd` (for example `2026-12-09,NGN,1448.5`).
- journal batches OTC, PRO, TREASURY, CNGN, REBAL, MANUAL and GENERAL under template GENERAL, with no number series
- the financial statement lines: every Stabyl posting account is assigned to a G/L Account Category (`STATEMENT_LINES` in `server/domain.js`), with the Stabyl lines BC's standard category tree lacks (OTC Revenue, Digital Assets (Stablecoins), Client Funds Payable, Intercompany Receivables/Payables, Foreign Exchange Gains and Losses, …) added and put in report order. It then regenerates BC's four standard financial reports from those categories (Balance Sheet `M-BALANCE`, Income Statement `M-INCOME`, Cash Flow `M-CASHFLOW`, Retained Earnings `M-RETAIND`) and sets them, with their row and column definitions, to **ACTIVE**. BC creates them as **DRAFT**, a blocked status that stops the reports from being run. A line is only created in a company that holds one of its accounts. The 13010 Total account is on no line, because its children are. Regenerating rewrites those four row definitions, so put custom layouts in a copy (Financial Reports → Copy). New accounts must be added to `STATEMENT_LINES`: `npm run test:engine` fails while a posting account is on no line.
- what the reports need to show amounts: calendar fiscal years of 12 monthly accounting periods through the end of next year (the companies were created without any), and *Financial Report Period Type* = Month in General Ledger Setup. BC's initial value there is Day, so a report with **View by = Default** showed only the work date's net change and the Income Statement looked empty.

With `--set-lcy` it also sets the local currency in General Ledger Setup, which BC only allows before a company has entries. `--posting-window` sets the allowed posting dates. If `bc:check` reports that Source Currency Revaluation is on for a Stabyl account, run `npm run bc:setup -- --fix-reval`.

Rates after setup: in live mode, the running API server loads every closed day from its rate history into all three companies. It does this at startup and every hour after that. To start the load straight away, call `POST /api/v1/rates/refresh` (needs `OXR_APP_ID`). The console records which days are in BC: see the Rate history table on Accounts → Rates & BC.

Then make COMPANY Global Dimension 1 in each company (step 2b, item 3). Posting works without it, because every line still carries the COMPANY dimension, but MEM needs it.

## 6. Go live

```bash
# in .env
BC_MODE=live
npm start                  # console + API on http://localhost:8787
```

Approve a staged journal as the checker and choose **Post**. The service then:

1. looks up the BC company and journal-batch IDs (cached)
2. checks `generalLedgerEntries` for the journal's document numbers, so a journal that is already in BC is never posted twice
3. sends one `$batch` **per company**, in order: that company's lines plus its post action. A Business Central transaction can't span companies, so an intercompany journal can't be all-or-nothing across both companies. Before each batch it removes unposted lines a failed attempt left for that document (and blank stubs), and stops if the batch holds anyone else's lines
4. reads back the G/L entry numbers and shows them on the journal

BC errors such as a posting date outside the allowed range, an unknown dimension value or an unbalanced document come back on the journal as `failed`, with BC's message. If one company posts and the next fails, the journal is marked **partly posted**. It keeps its document numbers and can only be posted again (not corrected): posting again checks BC and sends only the documents that are missing. The same applies if a request times out. Throttled requests (HTTP 429) are retried with backoff; a posting batch is never resent on 503/504, because BC may already have run it.

Treasury: BR1 (Bridge USDB rewards) is dated on or before 2026-10-31, so Stabyl Payments' allowed posting dates must start by then (`--posting-window 2026-10-01..2026-12-31`). Leave 10325 without a currency code: it holds USDB and OUSD, told apart by the ASSET dimension. Postman folder *7 Treasury cycle* posts the whole cycle and reconciles it (README, Treasury events). `postman/Stabyl-trade-scenarios.postman_collection.json` posts a worked trade for every OTC, Stabyl Pro and cNGN flow, dated in the last ten days (README, Trade scenarios).

Document numbers are at most 20 characters (BC's limit), e.g. `OTC-261210-0036`; corridor and route are on every line as dimensions.

The seeded demo journals marked *posted* were posted by the simulator. Only journals you post after switching to live reach BC. `Reset demo data` stays local.

## 7. Starting over: delete and recreate the companies

Use this to wipe everything posted to BC and start from empty companies. The console's **Clear data** button only empties the console. It never deletes anything in BC, so the companies have to be deleted in BC itself.

### What a reset removes and what it keeps

| Level | Survives deleting the companies | Lost, so it has to be redone |
| --- | --- | --- |
| BC environment | The Stabyl posting extension, MEM (if installed), the Entra app record on *Microsoft Entra Applications* and its permission sets | |
| BC company | | G/L accounts and entries, dimensions and values, journal batches, statement lines and financial reports, accounting periods, local currency, allowed posting dates, Global Dimension 1, MEM entity setup, currencies and exchange rates |
| Console (after Clear data) | Clients, rates and rate history, settings, users, number sequences | Journals, statements, control runs, reconciling items, openings, and the record of which days' rates are in BC |

Number sequences carry on (for example `OTC-261222-0001` won't restart at 0001). With empty companies, that does no harm.

### Checklist

1. **Stop the API server.** This makes sure nothing posts or loads rates while the companies are missing.
2. **Delete the companies in BC.** Open the environment, search for **Companies**, then delete `Stabyl Payments Ltd`, `Settyl Limited` and `Stabyl, Inc.` one at a time. Leave CRONUS, because an environment needs at least one company.
   - For a completely clean environment instead, reset or recreate the sandbox in the admin center. That also removes the environment-level items above, so redo step 3.4 (Entra app record in BC), step 4 (publish the extension) and step 2b.1 (install MEM) as well.
3. **Recreate the three companies** with the same names and **no sample data** (step 2.2). Because the names are unchanged, `.env` (`BC_COMPANY_*`) stays as it is. In each one, open General Journals once and create the accounting periods (step 2.3).
4. **Rebuild each company's set-up:**

   ```bash
   npm run bc:check                     # lists what's missing in each company
   npm run bc:setup -- --set-lcy --posting-window 2026-10-01..2026-12-31
   npm run bc:setup -- --fix-reval      # only if bc:check flags Source Currency Revaluation
   npm run bc:check                     # repeat until it ends with "ready"
   ```

   `--set-lcy` works only now, while the companies have no entries.
5. **Redo MEM in each company** (step 2b, items 3–6): Global Dimension 1 = COMPANY, then the Multi-Entity Management assisted setup.
6. **Start the API server** (`npm start`). It looks up the new company IDs when it starts.
7. **Clear the console.** On Overview, choose **Clear data**. Do this on each console that points at this BC environment: the local server and the production API (stacc.loyacc.com) keep separate state.
8. **Reload exchange rates.** Clear data dropped the record of which days are in BC, so the next rate load fills the new companies. To start it straight away, call `POST /api/v1/rates/refresh`, or run `npm run bc:setup -- --rates oxr:<from>..<to>`. Then check *Currency Exchange Rates* in each company.
9. **Post one test journal** end to end (New entry → approve → Post), and check that the G/L entries appear in the right company.

## Troubleshooting

| Message | Fix |
| --- | --- |
| `Entra ID token request failed (400/401)` | Wrong tenant, client ID or secret, or the secret has expired |
| `... → 401` / `403` from BC | App not added or not enabled on *Microsoft Entra Applications*, consent not granted, or permission sets missing |
| `custom API api/stabyl/posting/v1.0 not found` | Extension not published to this environment (step 4) |
| `company not found` | Company names don't match; set `BC_COMPANY_*` to the name or ID listed |
| `Dimension value X does not exist` | Run `npm run bc:setup`, or add the value in BC |
| `G/L account ... exists as ... (Heading)` | You're in CRONUS or a company with a different chart of accounts; use an empty company |
| `Global Dimension 1 is "..."; MEM needs COMPANY` | Run Change Global Dimensions in that company (step 2b), or unset `BC_REQUIRE_MEM` until MEM is in use |
| `Binary Stream MEM not installed` | Install MEM from the Marketplace (step 2b). Only a warning |
| `G/L account ... has Source Currency Revaluation on` | BC would revalue the account as well as the console's fx.revaluation. Run `npm run bc:setup -- --fix-reval` |
| `financial statement lines need extension 1.0.0.13` | Publish the current extension: `npm run bc:publish` |
| `... report M-BALANCE is not ACTIVE (DRAFT ...)` | Run `npm run bc:setup`, or set Status = ACTIVE on the report and its row and column definitions in Financial Reports |
| `BC's Exch. Rate Adjustment has posted to ...` | Someone ran Exch. Rate Adjustment over Stabyl accounts. Reverse that register (or post the opposite entry), then turn the flag off |
| `can't check BC's source-currency revaluation` | The extension is older than 1.0.0.6; publish the current one (`npm run bc:publish`) |
| Recreated companies have no daily exchange rates | The console still believes the days were loaded. Choose **Clear data** (step 7.7), then `POST /api/v1/rates/refresh` |
| `company not found` right after recreating the companies | The server cached the old company IDs. Restart it |
| `Journal Template Name ... (GENERAL) that cannot be found` | The company has no GENERAL template. Open General Journals once in that company (step 2.3), then run setup again |
| `createFiscalYears → 400: The Accounting Period table is empty` | BC's Create Fiscal Year report creates nothing through the API. Create the periods in BC (step 2.3), then run setup again |
| `Posting Date ... not within your range of allowed posting dates` | Expected for out-of-window journals; change the window in General Ledger Setup or with `--posting-window` |

## Not covered yet

- **FX residuals and revaluation.** Linked steps (C3, A1, B1, C4, P3) relieve 21010, 13013 and 11010 at their own trade's booking rate, so a trade clears in USD when it clears in NGN. Unlinked steps still use the pooled rate. The *FX residuals* control (`/api/v1/controls/fx-residuals`) counts only journals posted to this ledger and lists any residual: post it to 79010. Revalue open balances with **Stage month-end revaluation** on the Overview: it posts the 79020 adjustment as LCY-only lines and reverses it on the 1st, so trades keep their booking rates and settle their realised FX once, in 79010. BC's Exch. Rate Adjustment is **not used** for Stabyl accounts: it doesn't reverse, so it would leave LCY residuals on settlement and count FX twice. `bc:check` enforces this (extension 1.0.0.6 or later): it fails when a Stabyl G/L account has *Source Currency Revaluation* on (`bc:setup --fix-reval` turns it off) or when BC has posted Exch. Rate Adjustment entries (Source Code `EXCHRATADJ`, or `BC_EXCH_ADJ_SOURCE_CODE`) to one. Month end:
  1. Stage the revaluation for the last day of the month; a checker approves both it and its reversal.
  2. Post the revaluation.
  3. Run **Reconcile with BC** (`GET /api/v1/controls/bc-fx-reconciliation?as_of=…`): every foreign-currency account's LCY and currency balance in BC must equal the console's. Entries keyed directly in BC and opening balances loaded outside the console show up here as differences.
  4. The reversal posts on the 1st.
- **Consolidation.** The console's group trial balance is a management view at one closing rate. Statutory consolidation (P&L at average rates, equity at historical rates, eliminations) belongs in a BC consolidation company.
- **Intercompany partners.** Due To / Due From lines (13011–13016) post as ordinary G/L lines. To send `icPartnerCode`, set up IC partners in each company and set `BC_SEND_IC_PARTNER=true`.
- **Binary Stream MEM configuration.** `bc:check` confirms that MEM is installed and that COMPANY is Global Dimension 1. It can't read or change MEM's own entity set-up, which is done by hand (step 2b).
- **Mandatory-dimension rules in BC** (Default Dimensions with *Code Mandatory*). The Stabyl engine enforces them before staging. Add them in BC as well if journals keyed by hand should follow the same rules.
- **Chart of accounts.** The account numbers are the illustrative ones from the posting guides. Map them to the signed-off chart before production.
