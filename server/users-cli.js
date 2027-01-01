// Console users from the command line, for when nobody can sign in as admin.
//   npm run users -- list
//   npm run users -- reset <username>     new temporary password, printed here
// It works on the store the server uses (.env: SUPABASE_URL, STABYL_STATE_ID; or server/data/
// db.json). For production's store, set STABYL_STATE_ID=default (the deployment's row) for the
// run. With STABYL_STORE=tables only the user changed is written; with the single row the state
// is written whole, so run it while nobody is making changes.
import "./bcConfig.js"; // loads .env
import * as store from "./store.js";
import * as auth from "./auth.js";

const [cmd, id] = process.argv.slice(2);
if (!(await store.load())) {
  console.error("No state found in the store: start the server once first.");
  process.exit(1);
}
console.log(`Store: ${store.backend()}${process.env.STABYL_STATE_ID ? ` (${process.env.STABYL_STATE_ID})` : ""}`);
if (cmd === "list") {
  if (!store.get().users?.length) console.log("No users yet: the server creates them on its next start.");
  for (const u of auth.listUsers()) console.log(`${u.id.padEnd(20)} ${u.role_label.padEnd(16)} ${u.active ? "active" : "inactive"}${u.must_change_password ? ", temporary password" : ""}`);
} else if (cmd === "reset" && id) {
  if (!store.get().users?.length) auth.ensureUsers();
  const { temporary_password } = auth.resetPassword(id, "cli");
  await store.flush();
  console.log(`Temporary password for ${id}: ${temporary_password}\nThey must choose their own at the next sign-in.`);
} else {
  console.log("Usage: npm run users -- list | reset <username>");
  process.exit(1);
}
process.exit(0);
