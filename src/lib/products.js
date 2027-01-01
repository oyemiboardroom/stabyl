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

// Route A's variants (server: rules.js ROUTE_A_VARIANTS). ROUTE stays A in BC; BANK is Augustus
// National Bank (off-ramp into the DDA, 10450, and payout from it: A3d, A4b)
export const VARIANT_LABEL = { BRIDGE: "BRIDGE", BANK: "BANK (Augustus)", LP: "LP" };
export const variantLabel = (v) => VARIANT_LABEL[String(v || "BRIDGE").toUpperCase()] || v;
// "A · BANK (Augustus)" for route A, the route alone otherwise
export const routeLabel = (route, variant) => (route === "A" ? `A · ${variantLabel(variant)}` : route || "");

export const COMPANY_SHORT = { "STABYL-PAY": "Stabyl Payments", SETTYL: "Settyl", "STABYL-INC": "Stabyl, Inc." };
