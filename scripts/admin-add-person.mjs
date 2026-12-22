// Add (or update) someone in the /admin people list from the command line. Use it for the
// first owner, who can then add everyone else on /admin/people/.
//
//   node scripts/admin-add-person.mjs --local  you@example.com "Your Name" owner
//   node scripts/admin-add-person.mjs --remote you@example.com "Your Name" owner invoice-approver

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const [where, email, name, ...roles] = process.argv.slice(2);
if (!["--local", "--remote"].includes(where) || !email?.includes("@") || !name || !roles.length) {
  console.error(
    'Usage: node scripts/admin-add-person.mjs --local|--remote email "Name" role [role...]\n' +
      "Roles: owner, invoice-submitter, invoice-approver",
  );
  process.exit(1);
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const e = q(email.trim().toLowerCase());
const sql = [
  `INSERT INTO people (email, name, active, created_at) VALUES (${e}, ${q(name)}, 1, ${q(new Date().toISOString())})
     ON CONFLICT(email) DO UPDATE SET name = excluded.name, active = 1;`,
  ...roles.map((r) => `INSERT OR IGNORE INTO roles (email, role) VALUES (${e}, ${q(r)});`),
].join("\n");

// Through a file, so no shell ever sees the SQL.
const file = join(mkdtempSync(join(tmpdir(), "hr-admin-")), "person.sql");
writeFileSync(file, sql);
try {
  execFileSync(
    "npx",
    [
      "wrangler",
      "d1",
      "execute",
      "hr-admin",
      where,
      process.platform === "win32" ? `--file="${file}"` : `--file=${file}`,
    ],
    {
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
} finally {
  rmSync(dirname(file), { recursive: true, force: true });
}
