// Business Central connection settings, read from environment variables (or a .env file
// in the project root). BC_MODE=simulated keeps everything on this machine; BC_MODE=live
// posts to a real Business Central environment. See docs/BC-SETUP.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMPANIES, GROUP_COMPANY } from "./domain.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = path.join(ROOT, ".env");
if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === "function") process.loadEnvFile(ENV_FILE);

const env = (k, d = "") => (process.env[k] ?? d).trim();
const companyEnvKey = (id) => `BC_COMPANY_${id.replace(/-/g, "_")}`;

export const bcConfig = {
  mode: env("BC_MODE", "simulated").toLowerCase() === "live" ? "live" : "simulated",
  tenantId: env("BC_TENANT_ID"),
  environment: env("BC_ENVIRONMENT", "Sandbox"),
  clientId: env("BC_CLIENT_ID"),
  clientSecret: env("BC_CLIENT_SECRET"),
  apiPublisher: env("BC_API_PUBLISHER", "stabyl"),
  apiGroup: env("BC_API_GROUP", "posting"),
  apiVersion: env("BC_API_VERSION", "v1.0"),
  journalTemplate: env("BC_JOURNAL_TEMPLATE", "GENERAL"),
  // Test hooks: point at a mock Business Central / Entra endpoint
  apiBaseUrl: env("BC_API_BASE_URL", "https://api.businesscentral.dynamics.com").replace(/\/$/, ""),
  loginBaseUrl: env("BC_LOGIN_BASE_URL", "https://login.microsoftonline.com").replace(/\/$/, ""),
  sendIcPartner: env("BC_SEND_IC_PARTNER", "false").toLowerCase() === "true",
  // Binary Stream MEM: when true, bc:check fails unless COMPANY is Global Dimension 1 in every company
  requireMem: env("BC_REQUIRE_MEM", "false").toLowerCase() === "true",
  // Stabyl company id -> BC company name or GUID (defaults to the legal name in domain.js)
  companies: Object.fromEntries(COMPANIES.map((c) => [c.id, env(companyEnvKey(c.id), c.name)])),
  // Tax (domain.js TAX_CODES). How BC reads the Amount of a journal line that carries tax fields:
  // "gross" (tax-inclusive: BC carves the tax out to the jurisdiction's tax account) or "net" (BC
  // adds the tax on top). Settled by posting one taxed line by hand (docs/BC-SETUP.md, step 2d).
  // Send BC the tax fields (extension 1.0.0.14+ and bc:setup's tax objects needed). Off: the
  // engine's tax lines go as plain G/L lines and BC writes no tax entries.
  sendTax: env("BC_SEND_TAX", "false").toLowerCase() === "true",
  taxAmountBasis: env("BC_TAX_AMOUNT_BASIS", "gross").toLowerCase() === "net" ? "net" : "gross",
  // Posting groups sent with every taxed line, if the localization needs them (blank: not sent)
  taxPostingGroups: {
    genBusPostingGroup: env("BC_TAX_GEN_BUS_POSTING_GROUP"),
    genProdPostingGroup: env("BC_TAX_GEN_PROD_POSTING_GROUP"),
    vatBusPostingGroup: env("BC_TAX_VAT_BUS_POSTING_GROUP"),
    vatProdPostingGroup: env("BC_TAX_VAT_PROD_POSTING_GROUP"),
  },
  // Send the engine's tax amount (vatAmount) so BC posts exactly that, within Max. VAT Difference
  sendTaxAmount: env("BC_TAX_SEND_AMOUNT", "false").toLowerCase() === "true",
  // BC consolidation company (statutory group accounts), name or GUID; "off" leaves consolidation out
  groupCompany: env(companyEnvKey(GROUP_COMPANY.id), GROUP_COMPANY.name),
};

export const consolidationOn = () => !!bcConfig.groupCompany && bcConfig.groupCompany.toLowerCase() !== "off";

export const isLive = () => bcConfig.mode === "live";

export function missingLiveSettings() {
  const need = { BC_TENANT_ID: bcConfig.tenantId, BC_CLIENT_ID: bcConfig.clientId, BC_CLIENT_SECRET: bcConfig.clientSecret, BC_ENVIRONMENT: bcConfig.environment };
  return Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
}

export const serviceRoot = () => `${bcConfig.apiBaseUrl}/v2.0/${bcConfig.tenantId || "{tenant}"}/${bcConfig.environment}`;
export const customApiPath = () => `api/${bcConfig.apiPublisher}/${bcConfig.apiGroup}/${bcConfig.apiVersion}`;
export const standardApiPath = () => "api/v2.0";
