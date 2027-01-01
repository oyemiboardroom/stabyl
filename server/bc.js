// Microsoft Dynamics 365 Business Central adapter.
// Builds the OData $batch request the Stabyl integration sends, then either
//   - simulates posting locally (BC_MODE=simulated, the default), or
//   - sends it to a real Business Central environment (BC_MODE=live, see docs/BC-SETUP.md).
//
// Why a custom API (api/stabyl/posting/v1.0, AL extension in bc-extension/)? The standard
// v2.0 journalLines entity has no currency code or currency factor, and OTC lines must post
// at the deal rate (OTC guide §12.3). The extension exposes Gen. Journal Line with
// currencyCode + amountLCY (BC derives the currency factor) and deep-insert dimensions.
import { companyById, COMPANY_DIM, taxCodeOf } from "./domain.js";
import { bcConfig, customApiPath, serviceRoot } from "./bcConfig.js";
import { BcError, bcCall, bcFetch, eq, errorMessage, filter, glEntriesFor, resolveBatchId, resolveCompanies } from "./bcClient.js";

export const BATCH_BY_PRODUCT = { OTC: "OTC", PRO: "PRO", TREASURY: "TREASURY", CNGN: "CNGN", REBALANCING: "REBAL" };
export const ALL_BATCHES = [...Object.values(BATCH_BY_PRODUCT), "MANUAL", "GENERAL"];

export const batchFor = (journal) => (journal.event_type === "manual.journal" ? "MANUAL" : BATCH_BY_PRODUCT[journal.product] || "GENERAL");

/**
 * @param ctx.companyIds  Stabyl company id -> BC company GUID (live); falls back to domain.js ids
 * @param ctx.batchIds    Stabyl company id -> journal batch GUID (live); falls back to a placeholder
 */
// The batch is all-or-nothing through the "Isolation: snapshot" header. BC rejects OData change
// sets ("Multiple requests within the same change set are not supported"), so requests carry no
// atomicityGroup; BC runs them in order, so each post action follows its lines.
export function buildBcRequest(journal, settings, ctx = {}) {
  const batch = batchFor(journal);
  const template = bcConfig.journalTemplate;
  const requests = [];
  journal.documents.forEach((doc, di) => {
    const company = companyById(doc.company);
    const companyGuid = ctx.companyIds?.[doc.company] || company.bcCompanyId;
    const base = `companies(${companyGuid})`;
    for (const l of doc.lines) {
      // A tax line the engine carved out (tax_of) isn't sent: BC works the tax out itself from the
      // base line's tax fields and posts it to the jurisdiction's tax account, the same account.
      if (l.tax_of && bcConfig.sendTax) continue;
      const sign = l.debit > 0 ? 1 : -1;
      const tax = taxFieldsFor(l, doc.company);
      const body = {
        journalTemplateName: template,
        journalBatchName: batch,
        lineNumber: l.line_no, // engine numbers lines 10000, 20000, ...
        postingDate: journal.value_date,
        documentNumber: doc.document_no,
        // the source system's ID (KongaPay, Bridge, Codex…), so statements auto-match; Document No. carries the trade
        externalDocumentNumber: String(journal.reference ?? journal.external_id ?? "").slice(0, 35),
        accountType: "G/L Account",
        accountNumber: l.account_no,
        description: String(l.description || "").slice(0, 100),
        currencyCode: l.currency === company.lcy ? "" : l.currency,
        amount: sign * r2(l.amount_fcy + (tax?.gross ? l.tax_fcy : 0)),
        amountLCY: sign * r2((l.debit || l.credit) + (tax?.gross ? l.tax_lcy : 0)),
        // COMPANY is Global Dimension 1; set from the company so journals stored before it existed still carry it
        dimensionSetLines: Object.entries({ [COMPANY_DIM]: company.dimCode, ...l.dims, [COMPANY_DIM]: company.dimCode }).map(([code, valueCode]) => ({ code, valueCode })),
      };
      if (bcConfig.sendIcPartner && l.ic_partner) body.icPartnerCode = l.ic_partner;
      if (tax) {
        Object.assign(body, tax.fields);
        if (bcConfig.sendTaxAmount) body.vatAmount = sign * (l.tax_lcy || 0);
      }
      requests.push({ id: `${di + 1}.${l.line_no}`, method: "POST", url: `${base}/journalLines`, headers: { "Content-Type": "application/json" }, body });
    }
    const batchId = ctx.batchIds?.[doc.company] || `{${template}/${batch} batch id}`;
    requests.push({
      id: `${di + 1}.post`,
      method: "POST",
      url: `${base}/journalBatches(${batchId})/Microsoft.NAV.post`,
      headers: { "Content-Type": "application/json" },
      body: {},
    });
  });

  return {
    method: "POST",
    url: `${serviceRoot().replace("{tenant}", settings.tenant)}/${customApiPath()}/$batch`,
    headers: {
      Authorization: "Bearer <Entra ID token: client-credentials, scope https://api.businesscentral.dynamics.com/.default>",
      "Content-Type": "application/json",
      Isolation: "snapshot",
      "Data-Access-Intent": "ReadWrite",
    },
    body: { requests },
  };
}

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * The BC tax fields of an engine line with a GST/HST, VAT or sales tax code (base lines only; WHT
 * has no BC tax fields). gross: the line's Amount must include the tax (bcConfig.taxAmountBasis).
 */
export function taxFieldsFor(l, companyId) {
  if (!bcConfig.sendTax || !l.tax_code || l.tax_kind !== "tax" || l.tax_of || l.tax_self_accounted) return null;
  const tc = taxCodeOf(companyId, l.tax_code);
  if (!tc) return null;
  const groups = Object.fromEntries(Object.entries(bcConfig.taxPostingGroups).filter(([, v]) => v));
  return {
    gross: bcConfig.taxAmountBasis === "gross",
    fields: { genPostingType: l.tax_direction === "output" ? "Sale" : "Purchase", taxAreaCode: tc.taxArea, taxGroupCode: tc.taxGroup, taxLiable: true, ...groups },
  };
}

/** A tax line that no longer matches its base line at the code's rate (a hand-edited journal). */
export function taxDrift(doc) {
  const out = [];
  for (const t of doc.lines.filter((l) => l.tax_of)) {
    const base = doc.lines.find((l) => l.line_no === t.tax_of);
    const tc = taxCodeOf(doc.company, t.tax_code);
    if (!base || !tc) {
      out.push(`${doc.company} ${doc.document_no} line ${t.line_no}: tax line without its base line or tax code`);
      continue;
    }
    const want = (base.debit || base.credit) * tc.rate;
    const got = t.debit || t.credit;
    if (Math.abs(got - want) > 0.01) out.push(`${doc.company} ${doc.document_no} line ${t.line_no}: ${tc.code} on ${base.debit || base.credit} is ${r2(want)}, not ${got}`);
  }
  return out;
}

/** Simulate BC posting. Returns { ok, status, body, entries } */
export function simulatePost(journal, state) {
  const { allowPostingFrom, allowPostingTo } = state.settings;
  if (journal.value_date < allowPostingFrom || journal.value_date > allowPostingTo) {
    return {
      ok: false,
      status: 400,
      body: {
        error: {
          code: "Application_DialogException",
          message: `Posting Date ${journal.value_date} is not within your range of allowed posting dates (${allowPostingFrom} to ${allowPostingTo}). CorrelationId: ${cid()}.`,
        },
      },
    };
  }
  const drift = journal.documents.flatMap(taxDrift);
  if (drift.length) return { ok: false, status: 400, body: { error: { code: "Stabyl_TaxMismatch", message: `Tax doesn't match its rate: ${drift.join("; ")}. Stage the event again.` } } };
  const entries = journal.documents.map((doc) => {
    const from = state.seq.gl[doc.company] + 1;
    const to = from + doc.lines.length - 1;
    state.seq.gl[doc.company] = to;
    return { company: doc.company, document_no: doc.document_no, gl_entry_from: from, gl_entry_to: to };
  });
  const responses = [];
  journal.documents.forEach((doc, di) => {
    doc.lines.forEach((l) => responses.push({ id: `${di + 1}.${l.line_no}`, status: 201 }));
    responses.push({ id: `${di + 1}.post`, status: 204 });
  });
  return { ok: true, status: 200, body: { responses }, entries };
}

const entryRange = (company, documentNo, rows) => {
  const nos = rows.map((r) => r.entryNumber);
  return { company, document_no: documentNo, gl_entry_from: Math.min(...nos), gl_entry_to: Math.max(...nos) };
};

// Do BC's G/L entries for a Document No. match this document? Posting date, and net LCY per account
export function sameDocument(journal, doc, entries) {
  const net = new Map();
  const add = (acct, v) => net.set(acct, Math.round(((net.get(acct) || 0) + v) * 100) / 100);
  for (const l of doc.lines) add(String(l.account_no), (Number(l.debit) || 0) - (Number(l.credit) || 0));
  for (const e of entries) {
    if (String(e.postingDate).slice(0, 10) !== String(journal.value_date)) return false;
    add(String(e.accountNumber), -((Number(e.debitAmount) || 0) - (Number(e.creditAmount) || 0)));
  }
  return [...net.values()].every((v) => Math.abs(v) < 0.015);
}

/**
 * Post a journal to a real Business Central environment.
 * Returns { ok, status, body, entries, request }. Throws BcError only for set-up problems
 * (no token, company or batch not found) before anything is written.
 */
// CUSTOMER dimension values carry the client's name. The extension creates an unknown value on
// first use named after its code, so before a document goes to BC its customers are created (or
// renamed, while still named after the code) with the name from the console's client list.
// Best effort: a failure here never stops a posting.
const namedCustomers = new Set(); // "<company guid>|<code>" already checked by this process
// AGENT values (OTC agents, AG-nnn) are named the same way, from the console's agent list.
async function nameCustomers(companyGuid, doc, nameOf, dim = "CUSTOMER") {
  const codes = [...new Set(doc.lines.map((l) => l.dims?.[dim]).filter(Boolean))].filter((c) => !namedCustomers.has(`${companyGuid}|${dim}|${c}`));
  const base = `${customApiPath()}/companies(${companyGuid})`;
  for (const code of codes) {
    const name = String(nameOf(code) || "").trim().slice(0, 50);
    try {
      const { value = [] } = await bcCall(`${base}/dimensionValues?${filter(`${eq("dimensionCode", dim)} and ${eq("code", code)}`)}&$select=id,code,name`);
      if (!value.length) await bcCall(`${base}/dimensionValues`, { method: "POST", body: { dimensionCode: dim, code, name: name || code } });
      else if (name && value[0].name !== name && (!value[0].name || value[0].name === code))
        await bcCall(`${base}/dimensionValues(${value[0].id})`, { method: "PATCH", body: { name }, headers: { "If-Match": "*" } });
      namedCustomers.add(`${companyGuid}|${dim}|${code}`);
    } catch (e) {
      console.warn(`BC: couldn't name ${dim} ${code}: ${e.message}`);
    }
  }
}

// A client renamed in the console: rename its CUSTOMER dimension value in every company that has it
export async function renameCustomer(code, name) {
  const companyIds = await resolveCompanies();
  for (const guid of Object.values(companyIds)) {
    const base = `${customApiPath()}/companies(${guid})`;
    const { value = [] } = await bcCall(`${base}/dimensionValues?${filter(`${eq("dimensionCode", "CUSTOMER")} and ${eq("code", code)}`)}&$select=id,name`);
    if (value.length && value[0].name !== name.slice(0, 50))
      await bcCall(`${base}/dimensionValues(${value[0].id})`, { method: "PATCH", body: { name: name.slice(0, 50) }, headers: { "If-Match": "*" } });
  }
}

export async function livePost(journal, settings, { customerName = () => null, agentName = () => null } = {}) {
  const companyIds = await resolveCompanies();

  // Idempotency: if BC already holds G/L entries for these document numbers (e.g. an earlier
  // attempt timed out after BC committed), don't post again.
  const existing = await Promise.all(journal.documents.map((d) => glEntriesFor(companyIds[d.company], d.document_no)));
  // Entries under the same Document No. count as this document only when they are this document:
  // same posting date and the same debits and credits per account. Anything else is another
  // document that reused the number (e.g. a trade ID handed out again after the console was
  // cleared): refuse, rather than take its entries as ours and send nothing.
  const clashes = journal.documents.map((d, i) => (existing[i].length && !sameDocument(journal, d, existing[i]) ? { d, e: existing[i] } : null)).filter(Boolean);
  if (clashes.length)
    return {
      ok: false,
      status: 409,
      body: {
        error: {
          code: "Stabyl_DocumentNoInUse",
          message: clashes
            .map(({ d, e }) => `${d.company} already holds a different document ${d.document_no} (G/L ${e[0].entryNumber}–${e.at(-1).entryNumber}, posted ${e[0].postingDate})`)
            .concat("Nothing was sent. Give the trade an unused trade ID (or reverse the old document in BC), then stage it again.")
            .join(". "),
        },
      },
      entries: [],
      request: null,
    };
  const todo = journal.documents.filter((_, i) => !existing[i].length);
  if (!todo.length) {
    const entries = journal.documents.map((d, i) => entryRange(d.company, d.document_no, existing[i]));
    return { ok: true, status: 200, body: { note: "Already posted in Business Central; no request sent" }, entries, request: null };
  }

  const batch = batchFor(journal);
  const batchIds = {};
  for (const d of todo) batchIds[d.company] ??= await resolveBatchId(companyIds[d.company], batch);

  // A BC transaction can't span companies ("Could not open the company ... another company was
  // already open"), so each company's document goes as its own all-or-nothing $batch. If a later
  // company fails, the journal keeps its document numbers and posting again sends only the
  // documents BC doesn't hold yet (checked above).
  const request = { ...buildBcRequest(journal, settings, { companyIds, batchIds }), note: "Sent as one $batch per company: BC transactions can't span companies" };
  const responses = [];
  const sent = [];
  for (const doc of todo) {
    const part = buildBcRequest({ ...journal, documents: [doc] }, settings, { companyIds, batchIds });
    await clearLeftoverLines(companyIds[doc.company], batch, doc.document_no);
    await nameCustomers(companyIds[doc.company], doc, customerName);
    await nameCustomers(companyIds[doc.company], doc, agentName, "AGENT");
    const res = await bcFetch(`${customApiPath()}/$batch`, {
      method: "POST",
      body: part.body,
      headers: { Isolation: "snapshot", "Data-Access-Intent": "ReadWrite" },
      retryOn: [429], // never resend a posting batch BC may already have run
    });
    const inner = res.data?.responses || [];
    responses.push({ company: doc.company, document_no: doc.document_no, status: res.status, responses: inner });
    const failedInner = inner.find((r) => r.status >= 300);
    if (!res.ok || failedInner || inner.length !== part.body.requests.length) {
      const errBody = failedInner?.body || res.data;
      const done = [...journal.documents.filter((_, i) => existing[i].length), ...sent];
      const partial = done.length > 0;
      const message = errorMessage(errBody);
      return {
        ok: false,
        status: failedInner?.status || res.status,
        body: {
          error: {
            code: partial ? "Stabyl_PartiallyPosted" : errBody?.error?.code || "BusinessCentral_Error",
            message: partial
              ? `${doc.company} ${doc.document_no} failed: ${message} Already in BC: ${done.map((d) => `${d.company} ${d.document_no}`).join(", ")}. Fix the cause in BC, then post again: only the missing document is sent.`
              : message,
          },
          responses,
        },
        entries: await entriesFor(journal, companyIds),
        request,
      };
    }
    sent.push(doc);
  }

  return { ok: true, status: 200, body: { responses }, entries: await entriesFor(journal, companyIds), request };
}

// The batch must be empty before posting: the post action posts every line in it. A failed earlier
// attempt can leave unposted lines (BC doesn't always roll a failed $batch back): lines for this
// document (the G/L check above showed it isn't posted) and blank stubs (no account, zero amount)
// are removed. Any other line belongs to something else, so posting stops before writing anything.
// Lines of another document, or a read that fails while another post changes the batch ("JIT
// loading of field(s) … failed"), mean a post from elsewhere is in flight: wait for it (up to ~20 s).
async function clearLeftoverLines(companyGuid, batchName, documentNo, { tries = 8, waitMs = 2500 } = {}) {
  const base = `${customApiPath()}/companies(${companyGuid})`;
  const stale = (l) => l.documentNumber === documentNo || (!l.accountNumber && !Number(l.amount));
  let value = [];
  let foreign = [];
  for (let attempt = 1; ; attempt++) {
    try {
      ({ value = [] } = await bcCall(`${base}/journalLines?${filter(eq("journalBatchName", batchName))}&$select=id,documentNumber,lineNumber,accountNumber,amount`));
    } catch (e) {
      if (attempt < tries && /JIT loading/i.test(e.message)) {
        await sleep(waitMs);
        continue;
      }
      throw e;
    }
    foreign = value.filter((l) => !stale(l));
    if (!foreign.length || attempt >= tries) break;
    await sleep(waitMs);
  }
  if (foreign.length) {
    throw new BcError(
      `Journal batch ${batchName} already holds unposted lines (${foreign.map((l) => `${l.documentNumber} line ${l.lineNumber}`).join(", ")}). Posting would post them too: post or delete them in Business Central first.`,
    );
  }
  for (const l of value) await bcCall(`${base}/journalLines(${l.id})`, { method: "DELETE", headers: { "If-Match": "*" } });
}

async function entriesFor(journal, companyIds) {
  const posted = await Promise.all(journal.documents.map((d) => glEntriesFor(companyIds[d.company], d.document_no)));
  return journal.documents.map((d, i) =>
    posted[i].length ? entryRange(d.company, d.document_no, posted[i]) : { company: d.company, document_no: d.document_no, gl_entry_from: null, gl_entry_to: null },
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
