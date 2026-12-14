export const PRODUCTS = [
  { value: "OTC", label: "OTC desk" },
  { value: "PRO", label: "Stabyl Pro" },
  { value: "TREASURY", label: "Treasury revenue" },
  { value: "CNGN", label: "cNGN" },
  { value: "REBALANCING", label: "Rebalancing" },
];

export const PRODUCT_LABELS = Object.fromEntries(PRODUCTS.map((p) => [p.value, p.label]));

export const STATUS_META = {
  draft: { label: "Staged", className: "tone-info" },
  queued: { label: "Approved · queued", className: "tone-warn" },
  posting: { label: "Posting…", className: "tone-warn" },
  posted: { label: "Posted to BC", className: "tone-ok" },
  failed: { label: "Failed", className: "tone-bad" },
  rejected: { label: "Rejected", className: "border-border bg-secondary text-muted-foreground" },
  recorded: { label: "Memo · no entry", className: "border-border bg-secondary/40 text-muted-foreground" },
};

// Queued, or failed in transit (BC may not have answered): posting again checks BC for existing entries first
export const canPost = (j) => j.status === "queued" || (j.status === "failed" && ["bc_transport", "bc_partial"].includes(j.failure_stage));

export const COMPANY_SHORT = { "STABYL-PAY": "Stabyl Payments", SETTYL: "Settyl", "STABYL-INC": "Stabyl, Inc." };
