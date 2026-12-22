// Invoices. A line is one piece of work (from the editor's Google Sheet, or typed in).
// An invoice is the drafts an editor ticks and submits together.
// Invoice: submitted -> approved -> paid, or submitted/approved -> rejected.
// Rejecting (or the editor pulling it back) returns its lines to drafts.

import {
  h,
  page,
  back,
  redirect,
  readForm,
  field,
  normEmail,
  nowIso,
  todayEastern,
  fmtTime,
  fmtDate,
  fmtMoney,
  centsToInput,
  parseMoney,
  isDate,
  hasRole,
  TYPES,
} from "./lib.js";
import { mailLater, adminUrl } from "./email.js";
import { syncAll, syncSheets, parseSpreadsheetId, sheetUrl } from "./sheets.js";

const BASE = "/admin/invoices/";
const isSubmitter = (u) => u.roles.has("invoice-submitter");
const isApprover = (u) => hasRole(u, "invoice-approver");
// Google Sheet sync stays hidden until the service account exists (or locally, for the demo sheet).
const sheetsOn = (env) => !!(env.GOOGLE_SERVICE_ACCOUNT || env.DEV);

export default {
  id: "invoices",
  title: "Invoices",
  blurb: "Editors' work, approval and payment.",
  path: BASE,
  roles: [
    { id: "invoice-submitter", label: "Invoices: submit their own work" },
    { id: "invoice-approver", label: "Invoices: approve, reject and mark paid" },
  ],
  canUse: (u) => isSubmitter(u) || isApprover(u),
  async handle(c, rest) {
    const get = c.request.method === "GET";
    const post = c.request.method === "POST";
    const u = c.user;
    let m;
    if (!sheetsOn(c.env) && (rest === "sync" || rest.startsWith("sheets"))) return null;

    if (rest === "" && get) return isSubmitter(u) ? mine(c) : redirect(c, `${BASE}review`);
    if (rest === "lines" && post && isSubmitter(u)) return addLine(c);
    if ((m = /^lines\/(\d+)$/.exec(rest)) && isSubmitter(u)) {
      return get ? editLinePage(c, +m[1]) : post ? saveLine(c, +m[1]) : null;
    }
    if ((m = /^lines\/(\d+)\/delete$/.exec(rest)) && post && isSubmitter(u)) {
      return deleteLine(c, +m[1]);
    }
    if (rest === "submit" && post && isSubmitter(u)) return submit(c);
    if (rest === "sync" && post) return sync(c);

    if (rest === "review" && get && isApprover(u)) return review(c);
    if (rest === "approve" && post && isApprover(u)) return approve(c);
    if (rest === "pay" && post && isApprover(u)) return pay(c);
    if (rest === "export.csv" && get && isApprover(u)) return exportCsv(c);
    if (rest === "sheets" && get && isApprover(u)) return sheetsPage(c);
    if (rest === "sheets/add" && post && isApprover(u)) return saveSheet(c, null);
    if ((m = /^sheets\/(\d+)$/.exec(rest)) && post && isApprover(u)) return saveSheet(c, +m[1]);
    if ((m = /^sheets\/(\d+)\/delete$/.exec(rest)) && post && isApprover(u)) {
      return deleteSheet(c, +m[1]);
    }

    if ((m = /^(\d+)$/.exec(rest)) && get) return detail(c, +m[1]);
    if ((m = /^(\d+)\/withdraw$/.exec(rest)) && post) return withdraw(c, +m[1]);
    if ((m = /^(\d+)\/reject$/.exec(rest)) && post && isApprover(u)) return reject(c, +m[1]);
    if ((m = /^(\d+)\/undo$/.exec(rest)) && post && isApprover(u)) return undo(c, +m[1]);
    return null;
  },
};

// ---- Shared bits ------------------------------------------------------------------------

function subnav(c, current) {
  const u = c.user;
  const links = [
    isSubmitter(u) && ["", "My work"],
    isApprover(u) && ["review", "Review"],
    isApprover(u) && sheetsOn(c.env) && ["sheets", "Sheets"],
    isApprover(u) && ["export.csv", "Export CSV"],
  ].filter(Boolean);
  if (links.length < 2) return "";
  return h`<ul class="sub">${links.map(
    ([p, label]) =>
      h`<li><a href="${BASE}${p}"${p === current ? h` aria-current="page"` : ""}>${label}</a></li>`,
  )}</ul>`;
}

const status = (s) => h`<span class="status status-${s}">${s[0].toUpperCase() + s.slice(1)}</span>`;
const ids = (form, key) =>
  [...new Set(form.getAll(key).map((v) => parseInt(v, 10)))].filter((n) => n > 0).slice(0, 500);
const json = (a) => JSON.stringify(a);

async function nameMap(c) {
  const { results } = await c.env.DB.prepare("SELECT email, name FROM people").all();
  return new Map(results.map((r) => [r.email, r.name]));
}

async function approverEmails(c) {
  const { results } = await c.env.DB.prepare(
    `SELECT DISTINCT p.email FROM people p JOIN roles r ON r.email = p.email
      WHERE p.active = 1 AND r.role = 'invoice-approver'`,
  ).all();
  return results.map((r) => r.email);
}

function lineRows(lines, { checkbox = false } = {}) {
  return lines.map(
    (l) => h`<tr>
  ${checkbox ? h`<td><input type="checkbox" name="line" value="${l.id}" aria-label="Include line"></td>` : ""}
  <td>${fmtDate(l.posted_date)}</td>
  <td>${TYPES[l.type] || l.type}</td>
  <td>${l.title}${l.sheet_changed ? h` <span class="flag">changed in sheet since submitted</span>` : ""}${
    l.maybe_repeats_invoice
      ? h` <span class="flag">may repeat a line on <a href="${BASE}${l.maybe_repeats_invoice}">invoice #${l.maybe_repeats_invoice}</a></span>`
      : ""
  }</td>
  <td class="num">${fmtMoney(l.amount_cents)}</td>
  ${
    checkbox
      ? h`<td>${l.source === "manual" ? h`<a href="${BASE}lines/${l.id}">Edit</a>` : h`<span class="muted">From sheet</span>`}</td>`
      : ""
  }
</tr>`,
  );
}

function lineFields(l = {}) {
  return h`<label>Type <select name="type" required>
    ${Object.entries(TYPES).map(
      ([k, v]) => h`<option value="${k}"${l.type === k ? h` selected` : ""}>${v}</option>`,
    )}
  </select></label>
  <label>Title or description <input type="text" name="title" value="${l.title || ""}" required maxlength="300"></label>
  <label>Date posted <input type="date" name="posted_date" value="${l.posted_date || todayEastern()}" required></label>
  <label>Amount ($) <input type="text" name="amount" value="${l.amount_cents ? centsToInput(l.amount_cents) : ""}" inputmode="decimal" required placeholder="25.00"></label>`;
}

function readLine(form) {
  const type = field(form, "type");
  const title = field(form, "title", 300);
  const posted = field(form, "posted_date");
  const cents = parseMoney(field(form, "amount"));
  if (!TYPES[type]) return { error: "Choose a type." };
  if (!title) return { error: "Enter a title or description." };
  if (!isDate(posted)) return { error: "Enter the date it was posted." };
  if (!cents) return { error: "Enter an amount, like 25 or 25.00." };
  return { type, title, posted, cents };
}

// ---- Editor: my work ---------------------------------------------------------------------

async function mine(c, error) {
  const db = c.env.DB;
  const me = c.user.email;
  const [drafts, invoices, sheets] = await db.batch([
    db
      .prepare(
        "SELECT * FROM invoice_lines WHERE editor_email = ? AND invoice_id IS NULL ORDER BY posted_date, id",
      )
      .bind(me),
    db
      .prepare(
        `SELECT i.*, (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id) AS n
           FROM invoices i WHERE editor_email = ? ORDER BY submitted_at DESC LIMIT 200`,
      )
      .bind(me),
    db
      .prepare(
        "SELECT id, tab, last_synced_at, last_error, skipped_json FROM invoice_sheets WHERE editor_email = ?",
      )
      .bind(me),
  ]);
  const draftTotal = drafts.results.reduce((s, l) => s + l.amount_cents, 0);
  const unpaid = invoices.results
    .filter((i) => i.status === "submitted" || i.status === "approved")
    .reduce((s, i) => s + i.total_cents, 0);

  return page(c, {
    title: "My work",
    error,
    body: h`<h1>My work</h1>
${subnav(c, "")}
${sheets.results.length ? sheetStatus(sheets.results) : ""}

<h2>Drafts</h2>
${
  drafts.results.length
    ? h`<form method="post" action="${BASE}submit">
<div class="table-wrap"><table>
<thead><tr><th></th><th>Posted</th><th>Type</th><th>Title</th><th class="num">Amount</th><th></th></tr></thead>
<tbody>${lineRows(drafts.results, { checkbox: true })}</tbody>
<tfoot><tr><td></td><td colspan="3">All drafts</td><td class="num">${fmtMoney(draftTotal)}</td><td></td></tr></tfoot>
</table></div>
<div class="actions"><button>Submit ticked lines as one invoice</button></div>
</form>`
    : h`<p class="muted">No drafts. Add a line below${sheets.results.length ? ", or they come in from your sheet" : ""}.</p>`
}

<h2>Add a line by hand</h2>
<form class="row box" method="post" action="${BASE}lines">
  ${lineFields()}
  <button>Add</button>
</form>

<h2>My invoices</h2>
${
  invoices.results.length
    ? h`<div class="table-wrap"><table>
<thead><tr><th>Invoice</th><th>Submitted</th><th>Lines</th><th class="num">Total</th><th>Status</th></tr></thead>
<tbody>${invoices.results.map(
        (
          i,
        ) => h`<tr><td><a href="${BASE}${i.id}">#${i.id}</a></td><td>${fmtTime(i.submitted_at)}</td>
<td>${i.status === "rejected" ? JSON.parse(i.lines_json || "[]").length : i.n}</td>
<td class="num">${fmtMoney(i.total_cents)}</td><td>${status(i.status)}</td></tr>`,
      )}</tbody>
<tfoot><tr><td colspan="3">Not paid yet</td><td class="num">${fmtMoney(unpaid)}</td><td></td></tr></tfoot>
</table></div>`
    : h`<p class="muted">Nothing submitted yet.</p>`
}`,
  });
}

function sheetStatus(sheets) {
  const last = sheets
    .map((s) => s.last_synced_at)
    .filter(Boolean)
    .sort()
    .pop();
  const skipped = sheets.flatMap((s) =>
    JSON.parse(s.skipped_json || "[]").map((k) => ({ ...k, tab: s.tab })),
  );
  return h`<div class="box">
<form class="row" method="post" action="${BASE}sync">
  <span>Lines come in from your Google Sheet every 12 hours. ${last ? h`Last synced ${fmtTime(last)}.` : "Not synced yet."}</span>
  <button class="secondary">Sync now</button>
</form>
${sheets.filter((s) => s.last_error).map((s) => h`<p class="error">The sheet couldn't be read: ${s.last_error}</p>`)}
${
  skipped.length
    ? h`<p><strong>Rows skipped</strong> (fix them in the sheet):</p><ul>${skipped
        .slice(0, 50)
        .map((k) => h`<li>${k.tab ? `${k.tab}, ` : ""}row ${k.row}: ${k.reason}</li>`)}</ul>`
    : ""
}
</div>`;
}

async function addLine(c) {
  const v = readLine(await readForm(c));
  if (v.error) return mine(c, v.error);
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO invoice_lines (editor_email, type, title, posted_date, amount_cents, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`,
  )
    .bind(c.user.email, v.type, v.title, v.posted, v.cents, now, now)
    .run();
  return back(c, BASE, "line-added");
}

async function ownManualDraft(c, id) {
  return c.env.DB.prepare(
    `SELECT * FROM invoice_lines
      WHERE id = ? AND editor_email = ? AND invoice_id IS NULL AND source = 'manual'`,
  )
    .bind(id, c.user.email)
    .first();
}

async function editLinePage(c, id, error) {
  const l = await ownManualDraft(c, id);
  if (!l) return null;
  return page(c, {
    title: "Edit line",
    error,
    body: h`<h1>Edit line</h1>
${subnav(c, null)}
<form class="stack box" method="post" action="${BASE}lines/${id}">
  ${lineFields(l)}
  <button>Save</button>
</form>
<form method="post" action="${BASE}lines/${id}/delete"><button class="secondary">Delete this line</button></form>`,
  });
}

async function saveLine(c, id) {
  if (!(await ownManualDraft(c, id))) return null;
  const v = readLine(await readForm(c));
  if (v.error) return editLinePage(c, id, v.error);
  await c.env.DB.prepare(
    `UPDATE invoice_lines SET type = ?, title = ?, posted_date = ?, amount_cents = ?, updated_at = ?
      WHERE id = ? AND editor_email = ? AND invoice_id IS NULL AND source = 'manual'`,
  )
    .bind(v.type, v.title, v.posted, v.cents, nowIso(), id, c.user.email)
    .run();
  return back(c, BASE, "line-saved");
}

async function deleteLine(c, id) {
  await c.env.DB.prepare(
    "DELETE FROM invoice_lines WHERE id = ? AND editor_email = ? AND invoice_id IS NULL AND source = 'manual'",
  )
    .bind(id, c.user.email)
    .run();
  return back(c, BASE, "line-deleted");
}

async function submit(c) {
  const lineIds = ids(await readForm(c), "line");
  if (!lineIds.length) return mine(c, "Tick at least one line to submit.");
  const db = c.env.DB;
  const me = c.user.email;
  const { results: lines } = await db
    .prepare(
      `SELECT id, amount_cents FROM invoice_lines
        WHERE id IN (SELECT value FROM json_each(?)) AND editor_email = ? AND invoice_id IS NULL`,
    )
    .bind(json(lineIds), me)
    .all();
  if (lines.length !== lineIds.length) {
    return mine(c, "Some of those lines changed. Check the list and try again.");
  }
  const total = lines.reduce((s, l) => s + l.amount_cents, 0);
  const now = nowIso();
  const [ins, upd] = await db.batch([
    db
      .prepare(
        "INSERT INTO invoices (editor_email, total_cents, status, submitted_at) VALUES (?, ?, 'submitted', ?)",
      )
      .bind(me, total, now),
    db
      .prepare(
        `UPDATE invoice_lines SET invoice_id = last_insert_rowid(), updated_at = ?
          WHERE id IN (SELECT value FROM json_each(?)) AND editor_email = ? AND invoice_id IS NULL`,
      )
      .bind(now, json(lineIds), me),
  ]);
  const invoiceId = ins.meta.last_row_id;
  if (upd.meta.changes !== lineIds.length) {
    // Another tab submitted some of the same lines at the same moment: undo this one.
    await db.batch([
      db.prepare("UPDATE invoice_lines SET invoice_id = NULL WHERE invoice_id = ?").bind(invoiceId),
      db.prepare("DELETE FROM invoices WHERE id = ?").bind(invoiceId),
    ]);
    return mine(c, "Some of those lines changed. Check the list and try again.");
  }
  mailLater(c, {
    to: await approverEmails(c),
    subject: `Invoice submitted: #${invoiceId} from ${c.user.name}, ${fmtMoney(total)}`,
    text: `${c.user.name} submitted invoice #${invoiceId}: ${lineIds.length} line${lineIds.length === 1 ? "" : "s"}, ${fmtMoney(total)}.\n\nReview it: ${adminUrl(c, `${BASE}${invoiceId}`)}\n`,
  });
  return back(c, `${BASE}${invoiceId}`, "submitted");
}

async function sync(c) {
  const form = await readForm(c);
  const all = form.get("all") === "1" && isApprover(c.user);
  const to = all ? `${BASE}sheets` : BASE;
  if (c.env.ADMIN_LIMITER) {
    const { success } = await c.env.ADMIN_LIMITER.limit({ key: `sync:${c.user.email}` });
    if (!success) return back(c, to, "slow-down");
  }
  if (all) {
    await syncAll(c.env);
  } else {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM invoice_sheets WHERE editor_email = ?",
    )
      .bind(c.user.email)
      .all();
    await syncSheets(c.env, results);
  }
  return back(c, to, "synced");
}

// ---- One invoice --------------------------------------------------------------------------

async function loadInvoice(c, id) {
  const inv = await c.env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(id).first();
  if (!inv) return null;
  if (inv.editor_email !== c.user.email && !isApprover(c.user)) return null;
  return inv;
}

async function invoiceLines(c, inv) {
  if (inv.status === "rejected") return JSON.parse(inv.lines_json || "[]");
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY posted_date, id",
  )
    .bind(inv.id)
    .all();
  return results;
}

async function detail(c, id, error) {
  const inv = await loadInvoice(c, id);
  if (!inv) return null;
  const [lines, names] = await Promise.all([invoiceLines(c, inv), nameMap(c)]);
  const who = (email) => names.get(email) || email;
  const approver = isApprover(c.user);
  const own = inv.editor_email === c.user.email;
  const open = inv.status === "submitted" || inv.status === "approved";

  const history = [
    ["Submitted", inv.submitted_at, inv.editor_email],
    ["Approved", inv.approved_at, inv.approved_by],
    ["Rejected", inv.rejected_at, inv.rejected_by],
    ["Paid", inv.paid_at, inv.paid_by],
  ].filter(([, at]) => at);

  return page(c, {
    title: `Invoice #${inv.id}`,
    error,
    body: h`<h1>Invoice #${inv.id} ${status(inv.status)}</h1>
${subnav(c, null)}
<div class="box">
  <p><strong>${who(inv.editor_email)}</strong> <span class="muted">${inv.editor_email}</span></p>
  <ul>${history.map(([what, at, by]) => h`<li>${what} ${fmtTime(at)} by ${who(by)}</li>`)}</ul>
  ${inv.reject_reason ? h`<p><strong>Reason:</strong> ${inv.reject_reason}</p>` : ""}
  ${
    inv.status === "paid"
      ? h`<p>Paid on ${fmtDate(inv.paid_date)}${inv.transaction_id ? h`, transaction ID <strong>${inv.transaction_id}</strong>` : ""}${inv.paid_note ? h`. Note: ${inv.paid_note}` : ""}</p>`
      : ""
  }
  ${inv.status === "rejected" && own ? h`<p class="muted">These lines are back in your drafts. Fix them and submit again.</p>` : ""}
</div>
<div class="table-wrap"><table>
<thead><tr><th>Posted</th><th>Type</th><th>Title</th><th class="num">Amount</th></tr></thead>
<tbody>${lineRows(lines)}</tbody>
<tfoot><tr><td colspan="3">Total</td><td class="num">${fmtMoney(inv.total_cents)}</td></tr></tfoot>
</table></div>

${
  own && inv.status === "submitted"
    ? h`<form method="post" action="${BASE}${inv.id}/withdraw"><button class="secondary">Pull back to drafts</button></form>`
    : ""
}
${
  approver && open
    ? h`<div class="actions">
  ${
    inv.status === "submitted"
      ? h`<form method="post" action="${BASE}approve"><input type="hidden" name="invoice" value="${inv.id}"><input type="hidden" name="back" value="${inv.id}"><button>Approve</button></form>`
      : ""
  }
</div>
<h2>Mark paid</h2>
${payFields(c, [inv.id], String(inv.id))}
<h2>Reject</h2>
<form class="stack box" method="post" action="${BASE}${inv.id}/reject">
  <label>Reason (the editor sees this) <textarea name="reason" required maxlength="1000"></textarea></label>
  <button class="secondary">Reject</button>
</form>`
    : ""
}
${
  approver && (inv.status === "approved" || inv.status === "paid")
    ? h`<form method="post" action="${BASE}${inv.id}/undo"><button class="link">Undo: move back to ${inv.status === "paid" ? "Approved" : "Submitted"}</button></form>`
    : ""
}`,
  });
}

function payFields(c, invoiceIds, backTo, { inline = false } = {}) {
  const fields = h`<label>Transaction ID <input type="text" name="transaction_id" maxlength="100"></label>
  <label>Date paid <input type="date" name="paid_date" value="${todayEastern()}" required></label>
  <label>Note <input type="text" name="note" maxlength="500"></label>
  <input type="hidden" name="back" value="${backTo}">`;
  if (inline) return fields;
  return h`<form class="row box" method="post" action="${BASE}pay">
  ${invoiceIds.map((id) => h`<input type="hidden" name="invoice" value="${id}">`)}
  ${fields}
  <button>Mark paid</button>
</form>`;
}

const backPath = (form) => {
  const b = field(form, "back");
  return /^\d+$/.test(b) ? `${BASE}${b}` : `${BASE}review`;
};

async function withdraw(c, id) {
  const inv = await loadInvoice(c, id);
  if (!inv || inv.editor_email !== c.user.email) return null;
  if (inv.status !== "submitted")
    return detail(c, id, "Only a submitted invoice can be pulled back.");
  const db = c.env.DB;
  await db.batch([
    db
      .prepare(
        `UPDATE invoice_lines SET invoice_id = NULL, updated_at = ?
          WHERE invoice_id = ? AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'submitted')`,
      )
      .bind(nowIso(), id, id),
    db.prepare("DELETE FROM invoices WHERE id = ? AND status = 'submitted'").bind(id),
  ]);
  return back(c, BASE, "withdrawn");
}

async function approve(c) {
  const form = await readForm(c);
  const list = ids(form, "invoice");
  const to = backPath(form);
  if (!list.length) return back(c, to);
  const { results } = await c.env.DB.prepare(
    `UPDATE invoices SET status = 'approved', approved_by = ?, approved_at = ?
      WHERE id IN (SELECT value FROM json_each(?)) AND status = 'submitted'
      RETURNING id, editor_email, total_cents`,
  )
    .bind(c.user.email, nowIso(), json(list))
    .all();
  for (const inv of results) {
    mailLater(c, {
      to: inv.editor_email,
      subject: `Invoice approved: #${inv.id}, ${fmtMoney(inv.total_cents)}`,
      text: `Your invoice #${inv.id} (${fmtMoney(inv.total_cents)}) was approved by ${c.user.name}.\n\n${adminUrl(c, `${BASE}${inv.id}`)}\n`,
    });
  }
  return back(c, to, "approved");
}

async function reject(c, id) {
  const inv = await loadInvoice(c, id);
  if (!inv) return null;
  const reason = field(await readForm(c), "reason", 1000);
  if (!reason) return detail(c, id, "A reason is required to reject an invoice.");
  if (inv.status !== "submitted" && inv.status !== "approved") {
    return detail(c, id, "Only a submitted or approved invoice can be rejected.");
  }
  const lines = await invoiceLines(c, inv);
  const snapshot = lines.map(
    ({ id, type, title, posted_date, amount_cents, source, maybe_repeats_invoice }) => ({
      id,
      type,
      title,
      posted_date,
      amount_cents,
      source,
      maybe_repeats_invoice,
    }),
  );
  const db = c.env.DB;
  const now = nowIso();
  const [upd] = await db.batch([
    db
      .prepare(
        `UPDATE invoices SET status = 'rejected', rejected_by = ?, rejected_at = ?, reject_reason = ?,
                lines_json = ?, approved_by = NULL, approved_at = NULL
          WHERE id = ? AND status IN ('submitted', 'approved')`,
      )
      .bind(c.user.email, now, reason, json(snapshot), id),
    db
      .prepare(
        `UPDATE invoice_lines SET invoice_id = NULL, sheet_changed = 0, updated_at = ?
          WHERE invoice_id = ? AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'rejected')`,
      )
      .bind(now, id, id),
  ]);
  if (upd.meta.changes) {
    mailLater(c, {
      to: inv.editor_email,
      subject: `Invoice rejected: #${id}, ${fmtMoney(inv.total_cents)}`,
      text: `Your invoice #${id} (${fmtMoney(inv.total_cents)}) was rejected by ${c.user.name}.\n\nReason: ${reason}\n\nIts lines are back in your drafts. Fix them and submit again: ${adminUrl(c, BASE)}\n`,
    });
  }
  return back(c, `${BASE}${id}`, "rejected");
}

async function undo(c, id) {
  const inv = await loadInvoice(c, id);
  if (!inv) return null;
  const db = c.env.DB;
  if (inv.status === "paid") {
    await db
      .prepare(
        `UPDATE invoices SET status = 'approved', paid_by = NULL, paid_at = NULL, paid_date = NULL,
                transaction_id = NULL, paid_note = NULL WHERE id = ? AND status = 'paid'`,
      )
      .bind(id)
      .run();
  } else if (inv.status === "approved") {
    await db
      .prepare(
        "UPDATE invoices SET status = 'submitted', approved_by = NULL, approved_at = NULL WHERE id = ? AND status = 'approved'",
      )
      .bind(id)
      .run();
  } else {
    return detail(c, id, "Nothing to undo.");
  }
  return back(c, `${BASE}${id}`, "undone");
}

async function pay(c) {
  const form = await readForm(c);
  const list = ids(form, "invoice");
  const to = backPath(form);
  if (!list.length) return back(c, to);
  const paidDate = field(form, "paid_date");
  if (!isDate(paidDate)) return back(c, to);
  const txn = field(form, "transaction_id", 100) || null;
  const note = field(form, "note", 500) || null;
  const now = nowIso();
  const me = c.user.email;
  // Marking paid also approves anything not yet approved.
  const { results } = await c.env.DB.prepare(
    `UPDATE invoices SET status = 'paid',
            approved_by = COALESCE(approved_by, ?1), approved_at = COALESCE(approved_at, ?2),
            paid_by = ?1, paid_at = ?2, paid_date = ?3, transaction_id = ?4, paid_note = ?5
      WHERE id IN (SELECT value FROM json_each(?6)) AND status IN ('submitted', 'approved')
      RETURNING id, editor_email, total_cents`,
  )
    .bind(me, now, paidDate, txn, note, json(list))
    .all();

  // One email per editor, listing every invoice of theirs paid in this batch.
  const byEditor = new Map();
  for (const inv of results) {
    byEditor.set(inv.editor_email, [...(byEditor.get(inv.editor_email) || []), inv]);
  }
  for (const [email, invs] of byEditor) {
    const total = invs.reduce((s, i) => s + i.total_cents, 0);
    const listText = invs.map((i) => `  #${i.id}  ${fmtMoney(i.total_cents)}`).join("\n");
    mailLater(c, {
      to: email,
      subject: `Invoice paid: ${invs.map((i) => `#${i.id}`).join(", ")}, ${fmtMoney(total)}`,
      text: `${invs.length === 1 ? "This invoice was" : "These invoices were"} marked paid by ${c.user.name} on ${fmtDate(paidDate)}:\n\n${listText}\n\nTotal: ${fmtMoney(total)}${txn ? `\nTransaction ID: ${txn}` : ""}${note ? `\nNote: ${note}` : ""}\n\n${adminUrl(c, BASE)}\n`,
    });
  }
  return back(c, to, "paid");
}

// ---- Approver: review -------------------------------------------------------------------

const FILTERS = {
  open: ["submitted", "approved"],
  submitted: ["submitted"],
  approved: ["approved"],
  paid: ["paid"],
  rejected: ["rejected"],
  all: ["submitted", "approved", "paid", "rejected"],
};

async function review(c) {
  const db = c.env.DB;
  const q = c.url.searchParams;
  const filter = FILTERS[q.get("status")] ? q.get("status") : "open";
  const editorId = parseInt(q.get("editor") || "", 10) || null;

  const [invoices, totals, editors] = await db.batch([
    db
      .prepare(
        `SELECT i.*, p.name, (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id) AS n,
                (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id AND l.sheet_changed = 1) AS changed,
                (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id AND l.maybe_repeats_invoice IS NOT NULL) AS repeats
           FROM invoices i JOIN people p ON p.email = i.editor_email
          WHERE i.status IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR p.rowid = ?2)
          ORDER BY i.submitted_at DESC LIMIT 500`,
      )
      .bind(json(FILTERS[filter]), editorId),
    db.prepare(
      `SELECT p.name, sum(i.total_cents) AS total, count(*) AS n
         FROM invoices i JOIN people p ON p.email = i.editor_email
        WHERE i.status IN ('submitted', 'approved') GROUP BY i.editor_email ORDER BY p.name`,
    ),
    db.prepare(
      `SELECT DISTINCT p.rowid AS id, p.name FROM people p JOIN invoices i ON i.editor_email = p.email
        ORDER BY p.name`,
    ),
  ]);
  const rows = invoices.results;
  const shownTotal = rows.reduce((s, i) => s + i.total_cents, 0);
  const anyOpen = rows.some((i) => i.status === "submitted" || i.status === "approved");

  return page(c, {
    title: "Review invoices",
    body: h`<h1>Review invoices</h1>
${subnav(c, "review")}
${
  totals.results.length
    ? h`<div class="box"><strong>Not paid yet:</strong> ${totals.results.map(
        (t, i) => h`${i ? " · " : ""}${t.name} ${fmtMoney(t.total)} (${t.n})`,
      )}</div>`
    : ""
}
<form class="row" method="get" action="${BASE}review">
  <label>Status <select name="status">${Object.keys(FILTERS).map(
    (k) =>
      h`<option value="${k}"${k === filter ? h` selected` : ""}>${k === "open" ? "Not paid (submitted + approved)" : k[0].toUpperCase() + k.slice(1)}</option>`,
  )}</select></label>
  <label>Editor <select name="editor"><option value="">Everyone</option>${editors.results.map(
    (e) => h`<option value="${e.id}"${e.id === editorId ? h` selected` : ""}>${e.name}</option>`,
  )}</select></label>
  <button class="secondary">Show</button>
</form>

${
  rows.length
    ? h`<form method="post" action="${BASE}pay">
<div class="table-wrap"><table>
<thead><tr><th></th><th>Invoice</th><th>Editor</th><th>Submitted</th><th>Lines</th><th class="num">Total</th><th>Status</th></tr></thead>
<tbody>${rows.map(
        (i) => h`<tr>
<td>${i.status === "submitted" || i.status === "approved" ? h`<input type="checkbox" name="invoice" value="${i.id}" aria-label="Select invoice ${i.id}">` : ""}</td>
<td><a href="${BASE}${i.id}">#${i.id}</a></td><td>${i.name}</td><td>${fmtTime(i.submitted_at)}</td>
<td>${i.status === "rejected" ? JSON.parse(i.lines_json || "[]").length : i.n}${i.changed ? h` <span class="flag">changed in sheet</span>` : ""}${i.repeats ? h` <span class="flag">may repeat an earlier invoice</span>` : ""}</td>
<td class="num">${fmtMoney(i.total_cents)}</td><td>${status(i.status)}</td></tr>`,
      )}</tbody>
<tfoot><tr><td colspan="5">Shown</td><td class="num">${fmtMoney(shownTotal)}</td><td></td></tr></tfoot>
</table></div>
${
  anyOpen
    ? h`<div class="actions"><button formaction="${BASE}approve" class="secondary">Approve ticked</button></div>
<div class="row box">${payFields(c, [], "review", { inline: true })}<button>Mark ticked paid</button></div>`
    : ""
}
</form>`
    : h`<p class="muted">No invoices here.</p>`
}`,
  });
}

// ---- Approver: CSV ----------------------------------------------------------------------

function csvCell(v) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // keep spreadsheets from running it as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCsv(c) {
  const { results } = await c.env.DB.prepare(
    `SELECT i.id, p.name, i.editor_email, i.status, i.submitted_at, i.approved_at, i.paid_at,
            i.paid_date, i.transaction_id, l.type, l.title, l.posted_date, l.amount_cents
       FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
       JOIN people p ON p.email = i.editor_email
      ORDER BY i.id, l.posted_date, l.id`,
  ).all();
  const header = [
    "Invoice",
    "Editor",
    "Editor email",
    "Status",
    "Submitted (UTC)",
    "Approved (UTC)",
    "Paid (UTC)",
    "Date paid",
    "Transaction ID",
    "Type",
    "Title",
    "Date posted",
    "Amount",
  ];
  const lines = results.map((r) =>
    [
      r.id,
      r.name,
      r.editor_email,
      r.status,
      r.submitted_at,
      r.approved_at,
      r.paid_at,
      r.paid_date,
      r.transaction_id,
      TYPES[r.type] || r.type,
      r.title,
      r.posted_date,
      (r.amount_cents / 100).toFixed(2),
    ]
      .map(csvCell)
      .join(","),
  );
  return new Response([header.join(","), ...lines].join("\r\n") + "\r\n", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="hr-invoices-${todayEastern()}.csv"`,
    },
  });
}

// ---- Approver: sheets -------------------------------------------------------------------

async function sheetsPage(c, error) {
  const db = c.env.DB;
  const [sheets, editors] = await db.batch([
    db.prepare(
      `SELECT s.*, p.name FROM invoice_sheets s JOIN people p ON p.email = s.editor_email
        ORDER BY p.name, s.id`,
    ),
    db.prepare(
      `SELECT p.email, p.name FROM people p JOIN roles r ON r.email = p.email
        WHERE r.role = 'invoice-submitter' AND p.active = 1 ORDER BY p.name`,
    ),
  ]);
  const editorSelect = (selected) =>
    h`<label>Editor <select name="editor" required>${editors.results.map(
      (e) =>
        h`<option value="${e.email}"${e.email === selected ? h` selected` : ""}>${e.name}</option>`,
    )}</select></label>`;
  const sheetFields = (s = {}) => h`
  <label>Sheet link or ID <input type="text" name="spreadsheet" value="${s.spreadsheet_id || ""}" required maxlength="300"></label>
  <label>Tab (blank = first tab) <input type="text" name="tab" value="${s.tab || ""}" maxlength="100"></label>
  <label>Type column <input type="text" name="col_type" value="${s.col_type || "Type"}" required maxlength="100"></label>
  <label>Title column <input type="text" name="col_title" value="${s.col_title || "Title"}" required maxlength="100"></label>
  <label>Date column <input type="text" name="col_date" value="${s.col_date || "Date"}" required maxlength="100"></label>
  <label>Amount column <input type="text" name="col_amount" value="${s.col_amount || "Amount"}" required maxlength="100"></label>`;

  return page(c, {
    title: "Editors' sheets",
    error,
    body: h`<h1>Editors' sheets</h1>
${subnav(c, "sheets")}
<p class="muted">Each sheet is read every 12 hours. Share it with the service account${
      c.env.GOOGLE_SERVICE_ACCOUNT ? h` (<strong>${serviceAccountEmail(c.env)}</strong>)` : ""
    } as a Viewer. Column names are the headings in the sheet's header row.</p>
<form method="post" action="${BASE}sync"><input type="hidden" name="all" value="1"><button class="secondary">Sync all now</button></form>

${sheets.results.map(
  (s) => h`<div class="box">
<form class="row" method="post" action="${BASE}sheets/${s.id}">
  ${editorSelect(s.editor_email)}
  ${sheetFields(s)}
  <button class="secondary">Save</button>
</form>
<p class="muted"><a href="${sheetUrl(s.spreadsheet_id)}" rel="noreferrer">Open the sheet</a> · ${
    s.last_synced_at ? h`Last synced ${fmtTime(s.last_synced_at)}` : "Not synced yet"
  } · ${JSON.parse(s.skipped_json || "[]").length} rows skipped</p>
${s.last_error ? h`<p class="error">${s.last_error}</p>` : ""}
<form method="post" action="${BASE}sheets/${s.id}/delete"><button class="link">Remove this sheet</button></form>
</div>`,
)}

<h2>Link a sheet</h2>
${
  editors.results.length
    ? h`<form class="row box" method="post" action="${BASE}sheets/add">
  ${editorSelect(null)}
  ${sheetFields()}
  <button>Add</button>
</form>`
    : h`<p class="muted">Add an editor (People, role "Invoices: submit their own work") first.</p>`
}`,
  });
}

function serviceAccountEmail(env) {
  try {
    return JSON.parse(env.GOOGLE_SERVICE_ACCOUNT).client_email || "";
  } catch {
    return "";
  }
}

async function saveSheet(c, id) {
  const form = await readForm(c);
  const editor = normEmail(field(form, "editor"));
  const spreadsheetId = parseSpreadsheetId(field(form, "spreadsheet", 300));
  const cols = ["col_type", "col_title", "col_date", "col_amount"].map((k) => field(form, k, 100));
  const tab = field(form, "tab", 100);
  if (!editor || !spreadsheetId || cols.some((v) => !v)) {
    return sheetsPage(
      c,
      "Choose an editor, paste the sheet link, and fill in all four column names.",
    );
  }
  const db = c.env.DB;
  if (
    !(await db
      .prepare(
        "SELECT 1 FROM people p JOIN roles r ON r.email = p.email WHERE p.email = ? AND r.role = 'invoice-submitter'",
      )
      .bind(editor)
      .first())
  ) {
    return sheetsPage(c, "That person isn't an editor.");
  }
  if (id) {
    // The editor, sheet or columns may have changed: drop this sheet's drafts and read it again.
    // Lines already on an invoice are kept.
    await db.batch([
      db
        .prepare(
          `UPDATE invoice_sheets SET editor_email = ?, spreadsheet_id = ?, tab = ?, col_type = ?,
                  col_title = ?, col_date = ?, col_amount = ? WHERE id = ?`,
        )
        .bind(editor, spreadsheetId, tab, ...cols, id),
      db.prepare("DELETE FROM invoice_lines WHERE sheet_id = ? AND invoice_id IS NULL").bind(id),
    ]);
  } else {
    id = (
      await db
        .prepare(
          `INSERT INTO invoice_sheets (editor_email, spreadsheet_id, tab, col_type, col_title, col_date, col_amount)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(editor, spreadsheetId, tab, ...cols)
        .run()
    ).meta.last_row_id;
  }
  const sheet = await db.prepare("SELECT * FROM invoice_sheets WHERE id = ?").bind(id).first();
  if (sheet) await syncSheets(c.env, [sheet]);
  return back(c, `${BASE}sheets`, "sheet-saved");
}

async function deleteSheet(c, id) {
  const db = c.env.DB;
  // Drafts that came only from this sheet go with it; submitted lines stay (sheet_id -> NULL).
  await db.batch([
    db.prepare("DELETE FROM invoice_lines WHERE sheet_id = ? AND invoice_id IS NULL").bind(id),
    db.prepare("DELETE FROM invoice_sheets WHERE id = ?").bind(id),
  ]);
  return back(c, `${BASE}sheets`, "sheet-deleted");
}
