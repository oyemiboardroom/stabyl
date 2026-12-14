const ISO = ["USD", "NGN", "GBP", "EUR", "CAD", "GHS", "XOF"];

export function formatNumber(value, digits = 0) {
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Number(value) || 0);
}

export function formatMoney(value, currency = "USD") {
  const n = Number(value) || 0;
  if (ISO.includes(currency)) {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(n);
  }
  return `${formatNumber(n, 2)} ${currency || ""}`.trim();
}

export function formatCompact(value, currency = "USD") {
  const n = Number(value) || 0;
  const s = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(Math.abs(n));
  const sym = currency === "USD" ? "$" : currency === "NGN" ? "₦" : "";
  return `${n < 0 ? "−" : ""}${sym}${s}${sym ? "" : ` ${currency}`}`;
}

export function formatDate(value) {
  if (!value) return "—";
  const d = new Date(String(value).length === 10 ? `${value}T00:00:00Z` : value);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function formatDateTime(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
}
