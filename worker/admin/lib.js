// Shared helpers for /admin: HTML templating, the page layout, responses, crypto, formatting.

// ---- HTML -------------------------------------------------------------------------------

class Raw {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}

export const raw = (s) => new Raw(s);

export function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function render(v) {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(render).join("");
  return esc(v);
}

// Tagged template: every ${value} is escaped unless it is raw() or another h`` result.
export function h(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Raw(out);
}

// ---- Responses --------------------------------------------------------------------------

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

export function withSecurityHeaders(response) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!(k === "Cache-Control" && r.headers.has(k))) r.headers.set(k, v);
  }
  return r;
}

export function htmlResponse(body, status = 200, headers = {}) {
  return new Response(`<!doctype html>${body}`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });
}

export function redirect(c, path, headers = {}) {
  const r = new Response(null, { status: 303, headers: { Location: path } });
  for (const [k, v] of Object.entries(headers)) {
    for (const value of [].concat(v)) r.headers.append(k, value);
  }
  return r;
}

export function textResponse(text, status) {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

// Short status messages passed through a redirect as ?msg=key (never personal data).
export const MESSAGES = {
  "code-sent": "If that address is on the list, a code is on its way. It's good for 10 minutes.",
  "signed-out": "Signed out.",
  "person-added": "Person added.",
  "person-saved": "Saved.",
  "line-added": "Line added.",
  "line-saved": "Line saved.",
  "line-deleted": "Line deleted.",
  submitted: "Invoice submitted.",
  withdrawn: "Invoice pulled back. Its lines are drafts again.",
  approved: "Invoice approved.",
  rejected: "Invoice rejected. Its lines went back to the editor's drafts.",
  paid: "Marked paid.",
  undone: "Moved back one step.",
  synced: "Sheet sync finished.",
  "sheet-saved": "Sheet saved and read.",
  "sheet-deleted": "Sheet removed, with its drafts. Lines already on an invoice were kept.",
  "slow-down": "Too many tries. Wait a minute and try again.",
};

export function back(c, path, msg) {
  return redirect(c, msg ? `${path}${path.includes("?") ? "&" : "?"}msg=${msg}` : path);
}

// ---- Page layout ------------------------------------------------------------------------

export function page(c, { title, body, nav = true, error }) {
  const msg = MESSAGES[c.url.searchParams.get("msg")];
  const functions = c.user ? c.functions.filter((f) => f.canUse(c.user)) : [];
  return htmlResponse(
    h`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title} · HR admin</title>
<link rel="stylesheet" href="/admin/admin.css">
</head>
<body>
<header class="top">
  <a class="brand" href="/admin/">Heritage Restored admin</a>
  ${
    nav && c.user
      ? h`<nav>${functions.map((f) => h`<a href="${f.path}">${f.title}</a>`)}
      <form method="post" action="/admin/logout/"><button class="link">Sign out</button></form></nav>`
      : ""
  }
</header>
<main>
${msg ? h`<p class="notice">${msg}</p>` : ""}
${error ? h`<p class="error">${error}</p>` : ""}
${body}
</main>
</body>
</html>`.s,
    error ? 400 : 200,
  );
}

export const CSS = `
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1d1d1f;background:#f6f5f2}
a{color:#7a2318}
.top{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;align-items:center;justify-content:space-between;padding:.75rem 1.25rem;background:#1d1d1f;color:#fff}
.top a{color:#fff;text-decoration:none}
.brand{font-weight:700}
.top nav{display:flex;flex-wrap:wrap;gap:1rem;align-items:center}
.top form{margin:0}
main{max-width:1100px;margin:0 auto;padding:1.25rem}
h1{font-size:1.6rem;margin:.25rem 0 1rem}
h2{font-size:1.2rem;margin:2rem 0 .75rem}
.notice,.error{padding:.6rem .9rem;border-radius:6px}
.notice{background:#e6f2e6;border:1px solid #9cc79c}
.error{background:#fbe9e7;border:1px solid #e0a39a}
.sub{display:flex;flex-wrap:wrap;gap:.25rem 1rem;margin:0 0 1rem;padding:0;list-style:none}
.sub a[aria-current]{font-weight:700;text-decoration:none;color:#1d1d1f}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:1rem;padding:0;list-style:none}
.cards a{display:block;padding:1rem;background:#fff;border:1px solid #ddd;border-radius:8px;text-decoration:none;color:inherit}
.cards strong{display:block;color:#7a2318}
.box{background:#fff;border:1px solid #ddd;border-radius:8px;padding:1rem;margin:0 0 1rem}
.table-wrap{overflow-x:auto;background:#fff;border:1px solid #ddd;border-radius:8px;margin:0 0 1rem}
table{border-collapse:collapse;width:100%}
th,td{padding:.5rem .65rem;border-bottom:1px solid #eee;text-align:left;vertical-align:top}
th{font-size:.85rem;color:#555;background:#faf9f7}
td.num,th.num{text-align:right;white-space:nowrap}
tfoot td{font-weight:700;border-bottom:0}
.muted{color:#666;font-size:.9rem}
.flag{color:#a14a00;font-size:.85rem;font-weight:600}
.status{display:inline-block;padding:.05rem .5rem;border-radius:999px;font-size:.8rem;font-weight:600;background:#eee}
.status-submitted{background:#fff3cd}
.status-approved{background:#dbeafe}
.status-paid{background:#dcfce7}
.status-rejected{background:#fde2e1}
form.stack{display:grid;gap:.75rem;max-width:32rem}
.row{display:flex;flex-wrap:wrap;gap:.75rem;align-items:end}
label{display:grid;gap:.2rem;font-size:.9rem;font-weight:600}
label.check{display:flex;gap:.4rem;align-items:center;font-weight:400}
input,select,textarea,button{font:inherit}
input[type=text],input[type=email],input[type=date],input[type=number],select,textarea{padding:.45rem .55rem;border:1px solid #bbb;border-radius:6px;background:#fff;min-width:0}
textarea{min-height:5rem}
button{padding:.45rem .9rem;border:1px solid #7a2318;border-radius:6px;background:#7a2318;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#7a2318}
button.link{padding:0;border:0;background:none;color:inherit;text-decoration:underline}
.top button.link{color:#fff}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;align-items:end;margin:1rem 0}
.actions form{margin:0}
.code{font-size:1.6rem;letter-spacing:.3em;width:10ch}
`;

// ---- Crypto -----------------------------------------------------------------------------

export async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(bytes = 32) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function randomCode() {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return String(n % 1000000).padStart(6, "0");
}

// ---- Cookies ----------------------------------------------------------------------------

export function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name)
      return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function cookie(name, value, { maxAge, path = "/" } = {}) {
  let s = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; Secure; SameSite=Lax`;
  if (maxAge !== undefined) s += `; Max-Age=${maxAge}`;
  return s;
}

// ---- Forms and values -------------------------------------------------------------------

export async function readForm(c) {
  try {
    return await c.request.formData();
  } catch {
    return new FormData();
  }
}

export function field(form, key, max = 500) {
  return (form.get(key) ?? "").toString().trim().slice(0, max);
}

export function normEmail(s) {
  const e = String(s || "")
    .trim()
    .toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254 ? e : null;
}

export const nowIso = () => new Date().toISOString();

export function todayEastern() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

const TIME_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  dateStyle: "medium",
  timeStyle: "short",
});
const DATE_FMT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", dateStyle: "medium" });

export const fmtTime = (iso) => (iso ? `${TIME_FMT.format(new Date(iso))} ET` : "");
export const fmtDate = (ymd) => (ymd ? DATE_FMT.format(new Date(`${ymd}T00:00:00Z`)) : "");

export function isDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !isNaN(d) && d.toISOString().slice(0, 10) === ymd;
}

// "$1,234.5" -> 123450 cents; null if it isn't a positive amount.
export function parseMoney(value) {
  if (typeof value === "number") {
    if (!isFinite(value) || value <= 0) return null;
    return Math.round(value * 100);
  }
  const s = String(value ?? "").replace(/[$,\s]/g, "");
  const m = /^(\d{1,7})(?:\.(\d{0,2}))?$/.exec(s);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0"));
  return cents > 0 ? cents : null;
}

const MONEY_FMT = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const fmtMoney = (cents) => MONEY_FMT.format((cents || 0) / 100);
export const centsToInput = (cents) => (cents / 100).toFixed(2);

export const TYPES = { short: "Short", longform: "Longform", meme: "Meme" };

export const hasRole = (user, role) => user.roles.has(role) || user.roles.has("owner");
