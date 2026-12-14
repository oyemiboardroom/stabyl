// Upload and install the AL extension (bc-extension/*.app) through the Business Central
// automation API, using the same Entra app as the integration.
//
//   npm run bc:publish                  newest .app in bc-extension/
//   npm run bc:publish -- path/to.app
//
// Needs the app to hold EXTEN. MGT. - ADMIN in BC (besides D365 AUTOMATION) and the Entra
// permission Automation.ReadWrite.All.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bcConfig, serviceRoot } from "./bcConfig.js";
import { bcCall, bcFetch, getToken } from "./bcClient.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUTO = "api/microsoft/automation/v2.0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findApp() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const dir = path.join(ROOT, "bc-extension");
  const apps = fs.readdirSync(dir).filter((f) => f.endsWith(".app")).map((f) => path.join(dir, f));
  if (!apps.length) throw new Error("No .app in bc-extension/: compile it first (docs/BC-SETUP.md step 4)");
  return apps.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

async function main() {
  const file = findApp();
  console.log(`\nPublishing ${path.basename(file)} to ${bcConfig.environment}\n`);

  const { value: companies } = await bcCall(`${AUTO}/companies`);
  const company = companies[0].id; // extensions are per environment; any company works as the entry point
  const base = `${AUTO}/companies(${company})`;

  // BC keeps at most one upload record; reuse one left by an earlier (possibly failed) attempt
  const { value: pending } = await bcCall(`${base}/extensionUpload`);
  const upload = pending?.[0] || (await bcCall(`${base}/extensionUpload`, { method: "POST", body: { schedule: "Current version", schemaSyncMode: "Add" } }));
  const id = upload.systemId || upload.id;

  const res = await fetch(`${serviceRoot()}/${base}/extensionUpload(${id})/extensionContent`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${await getToken()}`, "Content-Type": "application/octet-stream", "If-Match": "*" },
    body: fs.readFileSync(file),
  });
  if (!res.ok) throw new Error(`Uploading the .app failed (${res.status}): ${(await res.text()).slice(0, 400)}`);
  console.log("  uploaded package");

  const started = new Date(Date.now() - 60_000).toISOString();
  const install = await bcFetch(`${base}/extensionUpload(${id})/Microsoft.NAV.upload`, { method: "POST" });
  if (!install.ok) throw new Error(`Install request failed (${install.status}): ${JSON.stringify(install.data).slice(0, 400)}`);
  console.log("  install requested; waiting for deployment…");

  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    const { value } = await bcCall(`${base}/extensionDeploymentStatus`);
    const row = value.filter((r) => r.name === "Stabyl Posting API" && r.startedOn >= started).sort((a, b) => (a.startedOn < b.startedOn ? 1 : -1))[0];
    if (!row) continue;
    process.stdout.write(`  ${row.status}${row.appVersion ? ` (v${row.appVersion})` : ""}\n`);
    if (row.status === "Completed") return console.log("\n  ✓ extension installed. Next: npm run bc:check");
    if (row.status === "Failed") throw new Error("Deployment failed: see Extension Management → Deployment Status in BC for details");
  }
  throw new Error("Timed out waiting for deployment; check Extension Management → Deployment Status in BC");
}

main().catch((e) => {
  console.error(`\n  ✗ ${e.message}`);
  if (/40[13]|permissions to manage extensions/.test(e.message)) console.error("    Give the app the EXTEN. MGT. - ADMIN permission set on Microsoft Entra Applications in BC.");
  process.exit(1);
});
