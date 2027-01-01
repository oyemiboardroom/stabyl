export const PRODUCTS = [
  { value: "OTC", label: "OTC desk" },
  { value: "PRO", label: "Stabyl Pro" },
  { value: "TREASURY", label: "Treasury revenue" },
  { value: "CNGN", label: "cNGN" },
  { value: "REBALANCING", label: "Rebalancing" },
];

export const PRODUCT_LABELS = Object.fromEntries(PRODUCTS.map((p) => [p.value, p.label]));

// Journal statuses as DS Chips: the word carries the meaning, the tone reinforces it.
export const STATUS_META = {
  draft: { label: "Staged", tone: "info", icon: "draft" },
  queued: { label: "Approved · queued", tone: "orange", icon: "hour-glass" },
  posting: { label: "Posting…", tone: "orange", icon: "hour-glass" },
  posted: { label: "Posted to BC", tone: "green", icon: "checkbox-circle" },
  failed: { label: "Failed", tone: "red", icon: "alert" },
  rejected: { label: "Rejected", tone: "default", icon: "forbid" },
  recorded: { label: "Memo · no entry", tone: "default", icon: "note" },
};

// Queued, or failed in transit (BC may not have answered): posting again checks BC for existing entries first
export const canPost = (j) => j.status === "queued" || (j.status === "failed" && ["bc_transport", "bc_partial"].includes(j.failure_stage));

export const COMPANY_SHORT = { "STABYL-PAY": "Stabyl Payments", SETTYL: "Settyl", "STABYL-INC": "Stabyl, Inc." };
