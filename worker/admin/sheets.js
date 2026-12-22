// Google Sheet sync. Each editor's sheet is read (never written) through a Google service
// account shared on it as Viewer. Every row becomes a fingerprint of its content:
//   new fingerprint                       -> new draft line
//   draft whose fingerprint is gone       -> removed (the row was edited or deleted)
//   line on an invoice, fingerprint gone  -> kept, flagged "changed in sheet"
// An edited row is a new fingerprint, so its draft is replaced. Each sheet costs one read
// and one D1 batch, however many rows it has.

import { sha256, nowIso, parseMoney, isDate } from "./lib.js";

const MAX_ROWS = 5000;
const HEADER_SEARCH_ROWS = 10;

export function parseSpreadsheetId(input) {
  const s = String(input || "").trim();
  const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/.exec(s);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(s) || s === "demo" ? s : null;
}

export const sheetUrl = (id) =>
  id === "demo" ? "#" : `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit`;

// ---- Reading the sheet ----------------------------------------------------------------------

let cachedToken = null; // { token, expires, email }

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const b64urlText = (text) => b64url(new TextEncoder().encode(text));

async function accessToken(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) {
    throw new Error("The Google service account isn't set up yet (GOOGLE_SERVICE_ACCOUNT).");
  }
  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT);
  if (cachedToken && cachedToken.email === sa.client_email && cachedToken.expires > Date.now()) {
    return cachedToken.token;
  }
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64urlText(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  )}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(sig)}`,
    }),
  });
  if (!res.ok) throw new Error(`Google sign-in failed (${res.status}).`);
  const data = await res.json();
  cachedToken = {
    token: data.access_token,
    expires: Date.now() + (data.expires_in - 300) * 1000,
    email: sa.client_email,
  };
  return cachedToken.token;
}

// Locally (DEV=1) the spreadsheet ID "demo" reads these rows instead of Google.
const DEMO_ROWS = [
  ["Editor tracking"],
  [],
  ["Date", "Type", "Title", "Amount", "Notes"],
  [46371, "Short", "Street preaching clip, part 1", 25],
  [46372, "short", "Street preaching clip, part 2", "$25.00"],
  ["12/12/2026", "Long form", "Abortion debate, full video", "150"],
  ["2026-12-14", "Meme", "Christmas meme", 10],
  ["2026-12-15", "Podcast", "Unknown type row", 10],
  ["2026-12-16", "Short", "", 25],
  ["2026-12-17", "Short", "No amount yet", ""],
];

async function readValues(env, sheet) {
  if (sheet.spreadsheet_id === "demo" && env.DEV) return DEMO_ROWS;
  const range = sheet.tab
    ? `'${sheet.tab.replace(/'/g, "''")}'!A1:Z${MAX_ROWS}`
    : `A1:Z${MAX_ROWS}`;
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheet.spreadsheet_id)}` +
    `/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken(env)}` } });
  if (res.status === 403 || res.status === 404) {
    throw new Error(
      "The sheet couldn't be opened. Check the link, and that it's shared with the service account.",
    );
  }
  if (res.status === 400) throw new Error("The sheet opened, but that tab name wasn't found.");
  if (!res.ok) throw new Error(`Google Sheets error (${res.status}). It will be tried again.`);
  return (await res.json()).values || [];
}

// ---- Turning rows into lines ------------------------------------------------------------------

const TYPE_WORDS = {
  short: "short",
  shorts: "short",
  long: "longform",
  longform: "longform",
  longforms: "longform",
  longvideo: "longform",
  meme: "meme",
  memes: "meme",
};

export function parseType(v) {
  return (
    TYPE_WORDS[
      String(v ?? "")
        .toLowerCase()
        .replace(/[^a-z]/g, "")
    ] || null
  );
}

const ymd = (y, m, d) => {
  const s = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return isDate(s) ? s : null;
};

export function parseDate(v) {
  if (typeof v === "number" && v > 20000 && v < 80000) {
    // Sheets serial date: days since 1899-12-30.
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000).toISOString().slice(0, 10);
  }
  const s = String(v ?? "").trim();
  let m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) return ymd(m[1], m[2], m[3]);
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s))) {
    return ymd(m[3].length === 2 ? `20${m[3]}` : m[3], m[1], m[2]);
  }
  // Written-out dates like "Dec 5, 2026" (a month name is required, so bare numbers don't pass).
  const t = /[a-z]{3}/i.test(s) && /\d{4}/.test(s) ? Date.parse(`${s} 12:00 UTC`) : NaN;
  if (!isNaN(t)) return new Date(t).toISOString().slice(0, 10);
  return null;
}

const norm = (s) =>
  String(s ?? "")
    .trim()
    .toLowerCase();

// Returns { lines: [{type, title, posted_date, amount_cents, fingerprint}], skipped: [{row, reason}] }
export async function parseRows(values, sheet) {
  const want = {
    type: norm(sheet.col_type),
    title: norm(sheet.col_title),
    date: norm(sheet.col_date),
    amount: norm(sheet.col_amount),
  };
  let headerAt = -1;
  let cols = null;
  for (let i = 0; i < Math.min(values.length, HEADER_SEARCH_ROWS); i++) {
    const row = (values[i] || []).map(norm);
    const found = Object.fromEntries(
      Object.entries(want).map(([k, name]) => [k, row.indexOf(name)]),
    );
    if (Object.values(found).every((n) => n >= 0)) {
      headerAt = i;
      cols = found;
      break;
    }
  }
  if (!cols) {
    const missing = [sheet.col_type, sheet.col_title, sheet.col_date, sheet.col_amount]
      .map((n) => `"${n}"`)
      .join(", ");
    throw new Error(
      `No header row with the columns ${missing} was found in the first ${HEADER_SEARCH_ROWS} rows.`,
    );
  }

  const lines = [];
  const skipped = [];
  const seen = new Map();
  for (let i = headerAt + 1; i < values.length && i < MAX_ROWS; i++) {
    const row = values[i] || [];
    const cell = (k) => row[cols[k]];
    if (["type", "title", "date", "amount"].every((k) => String(cell(k) ?? "").trim() === "")) {
      continue; // blank row
    }
    const rowNo = i + 1;
    const type = parseType(cell("type"));
    const title = String(cell("title") ?? "")
      .trim()
      .slice(0, 300);
    const posted = parseDate(cell("date"));
    const cents = parseMoney(cell("amount"));
    const reason = !type
      ? `type "${cell("type") ?? ""}" isn't short, longform or meme`
      : !title
        ? "no title"
        : !posted
          ? "no readable date"
          : !cents
            ? "no amount"
            : null;
    if (reason) {
      skipped.push({ row: rowNo, reason });
      continue;
    }
    const base = JSON.stringify([type, title, posted, cents]);
    const n = (seen.get(base) || 0) + 1; // identical rows each count
    seen.set(base, n);
    lines.push({
      type,
      title,
      posted_date: posted,
      amount_cents: cents,
      fingerprint: await sha256(`${base}#${n}`),
    });
  }
  return { lines, skipped };
}

// ---- Syncing ----------------------------------------------------------------------------

async function syncOne(env, sheet) {
  const db = env.DB;
  const now = nowIso();
  let parsed;
  try {
    parsed = await parseRows(await readValues(env, sheet), sheet);
  } catch (e) {
    await db
      .prepare("UPDATE invoice_sheets SET last_error = ? WHERE id = ?")
      .bind(String(e.message || e).slice(0, 300), sheet.id)
      .run();
    return;
  }
  const { results: existing } = await db
    .prepare(
      "SELECT id, fingerprint, invoice_id, type, title, posted_date FROM invoice_lines WHERE sheet_id = ?",
    )
    .bind(sheet.id)
    .all();
  const inSheet = new Set(parsed.lines.map((l) => l.fingerprint));
  const known = new Set(existing.map((l) => l.fingerprint));

  const add = parsed.lines.filter((l) => !known.has(l.fingerprint));
  const drop = existing.filter((l) => l.invoice_id === null && !inSheet.has(l.fingerprint));
  const changed = existing.filter((l) => l.invoice_id !== null && !inSheet.has(l.fingerprint));

  // A submitted row that was edited comes back as a new draft. Point at the invoice it may
  // repeat: same title, or same date and type.
  const lower = (s) => s.trim().toLowerCase();
  for (const l of add) {
    const twin = changed.find(
      (f) =>
        lower(f.title) === lower(l.title) || (f.posted_date === l.posted_date && f.type === l.type),
    );
    l.maybe_repeats_invoice = twin ? twin.invoice_id : null;
  }

  await db.batch([
    db
      .prepare("DELETE FROM invoice_lines WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(drop.map((l) => l.id))),
    db
      .prepare(
        `INSERT INTO invoice_lines (editor_email, type, title, posted_date, amount_cents, source,
                                    sheet_id, fingerprint, maybe_repeats_invoice, created_at, updated_at)
         SELECT ?1, json_extract(value, '$.type'), json_extract(value, '$.title'),
                json_extract(value, '$.posted_date'), json_extract(value, '$.amount_cents'),
                'sheet', ?2, json_extract(value, '$.fingerprint'),
                json_extract(value, '$.maybe_repeats_invoice'), ?3, ?3
           FROM json_each(?4)`,
      )
      .bind(sheet.editor_email, sheet.id, now, JSON.stringify(add)),
    db
      .prepare(
        `UPDATE invoice_lines
            SET sheet_changed = CASE WHEN id IN (SELECT value FROM json_each(?1)) THEN 1 ELSE 0 END
          WHERE sheet_id = ?2 AND invoice_id IS NOT NULL`,
      )
      .bind(JSON.stringify(changed.map((l) => l.id)), sheet.id),
    db
      .prepare(
        "UPDATE invoice_sheets SET last_synced_at = ?, last_error = NULL, skipped_json = ? WHERE id = ?",
      )
      .bind(now, JSON.stringify(parsed.skipped.slice(0, 200)), sheet.id),
  ]);
}

export async function syncSheets(env, sheets) {
  for (const sheet of sheets) {
    try {
      await syncOne(env, sheet);
    } catch (e) {
      console.error("sheet sync failed", sheet.id, e?.stack || e);
    }
  }
}

export async function syncAll(env) {
  const { results } = await env.DB.prepare(
    `SELECT s.* FROM invoice_sheets s JOIN people p ON p.email = s.editor_email WHERE p.active = 1`,
  ).all();
  await syncSheets(env, results);
}
