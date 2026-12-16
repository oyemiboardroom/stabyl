// Document numbers: STB-<10-digit Unix timestamp>-<fill><step code>. Pure: works on the journals
// and sequence it is given, so the self-test can run it without the store.
import { stbDocumentNo, tradeDocumentNo } from "./engine.js";

const STB_DOC = /^STB-(\d{10})-/;
export const stampOf = (docNo) => STB_DOC.exec(String(docNo || ""))?.[1] || null;
// A trade ID STB-<stamp> (new trades) is its own stamp: its steps post as STB-<stamp>-<fill><step>
const STB_TRADE = /^STB-(\d{10})$/;
export const tradeStampOf = (tradeId) => STB_TRADE.exec(String(tradeId || "").trim())?.[1] || null;

// The next free stamp: the current second, or one past the last handed out (seq.stamp, kept
// through a clear) or used by any document or trade ID, so stamps never repeat
export function nextStamp({ journals, seq, nowSec = () => Math.floor(Date.now() / 1000) }) {
  let used = Number(seq?.stamp || 0);
  for (const j of journals) used = Math.max(used, Number(stampOf(j.document_no)) || 0, Number(tradeStampOf(j.payload?.trade_id)) || 0);
  return Math.max(nowSec(), used + 1);
}
const sameTrade = (j, id) => String(j.payload?.trade_id || "").trim() === id;

// How a trade's documents are numbered: { stamp } for an STB- trade ID, or a TRD- trade whose first
// step already has an STB- number; { legacy: true } for a trade begun under TRD- numbers (it keeps
// them until it is done); null for a trade with no number yet (a platform's own trade ID)
export function tradeNumbering(journals, tradeId) {
  const id = String(tradeId || "").trim();
  if (!id) return null;
  const own = tradeStampOf(id);
  if (own) return { stamp: own };
  const docs = journals.filter((j) => j.document_no && sameTrade(j, id));
  const stamp = docs.map((j) => stampOf(j.document_no)).find(Boolean);
  if (stamp) return { stamp };
  return docs.some((j) => /^TRD-/.test(j.document_no)) ? { legacy: true } : null;
}

// The Document No. a trade step would take, or null when the trade has no number yet
export function tradeDocNo(journals, tradeId, step, fill = 1) {
  const n = tradeNumbering(journals, tradeId);
  if (n?.legacy) return tradeDocumentNo(tradeId, step, fill);
  return n?.stamp ? stbDocumentNo(n.stamp, step, fill) : null;
}

/**
 * The engine's docNoFactory. A trade step takes its trade's stamp (an STB- trade ID is one); a
 * document without a trade takes a new one (nextStamp), so two documents staged in the same second
 * never share a stamp and one trade's filter never shows another's documents.
 * @param journals the journals that hold numbers (not rejected, not refused at validation)
 * @param seq      state.seq: seq.stamp is advanced unless dryRun
 * @param keep     the Document No. of a journal being corrected: its stamp is kept
 */
export function makeDocNoFactory({ journals, seq, dryRun = false, keep = null, nowSec = () => Math.floor(Date.now() / 1000) }) {
  let issued = null;
  const fresh = () => {
    if (issued) return issued;
    const stamp = nextStamp({ journals, seq, nowSec });
    if (!dryRun) seq.stamp = stamp;
    return (issued = String(stamp));
  };
  return ({ tradeId, stage, fill = 1 }) => (tradeId && tradeDocNo(journals, tradeId, stage, fill)) || stbDocumentNo(stampOf(keep) || fresh(), stage, fill);
}
