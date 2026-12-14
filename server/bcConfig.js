// Business Central connection settings, read from environment variables (or a .env file
// in the project root). BC_MODE=simulated keeps everything on this machine; BC_MODE=live
// posts to a real Business Central environment. See docs/BC-SETUP.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMPANIES } from "./domain.js";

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
};

export const isLive = () => bcConfig.mode === "live";

export function missingLiveSettings() {
  const need = { BC_TENANT_ID: bcConfig.tenantId, BC_CLIENT_ID: bcConfig.clientId, BC_CLIENT_SECRET: bcConfig.clientSecret, BC_ENVIRONMENT: bcConfig.environment };
  return Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
}

export const serviceRoot = () => `${bcConfig.apiBaseUrl}/v2.0/${bcConfig.tenantId || "{tenant}"}/${bcConfig.environment}`;
export const customApiPath = () => `api/${bcConfig.apiPublisher}/${bcConfig.apiGroup}/${bcConfig.apiVersion}`;
export const standardApiPath = () => "api/v2.0";
