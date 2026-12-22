// Email-code login and sessions. Only active people get a code, but everyone sees the same
// "check your email" page, so the list can't be probed. Codes and session tokens are stored
// only as SHA-256 hashes.

import {
  h,
  page,
  redirect,
  readForm,
  field,
  normEmail,
  sha256,
  randomToken,
  randomCode,
  getCookie,
  cookie,
  nowIso,
} from "./lib.js";
import { mailLater } from "./email.js";

const SESSION_COOKIE = "__Host-hr_admin";
const LOGIN_COOKIE = "hr_admin_login";
const SESSION_DAYS = 30;
const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const MAX_SENDS_PER_HOUR = 5;
const RESEND_AFTER_SECONDS = 60;

const later = (ms) => new Date(Date.now() + ms).toISOString();

// Only same-site paths under /admin/ are allowed as a post-login destination.
function safeNext(value) {
  return typeof value === "string" && /^\/admin\/[^/\\]/.test(value) && !value.includes("//")
    ? value
    : "/admin/";
}

export async function currentUser(c) {
  const token = getCookie(c.request, SESSION_COOKIE);
  if (!token) return null;
  const row = await c.env.DB.prepare(
    `SELECT p.email, p.name, s.expires_at,
            (SELECT group_concat(role) FROM roles r WHERE r.email = p.email) AS roles
       FROM sessions s JOIN people p ON p.email = s.email
      WHERE s.token_hash = ? AND p.active = 1`,
  )
    .bind(await sha256(token))
    .first();
  if (!row || row.expires_at < nowIso()) return null;
  return { email: row.email, name: row.name, roles: new Set((row.roles || "").split(",")) };
}

async function limited(c) {
  if (!c.env.ADMIN_LIMITER) return false;
  const ip = c.request.headers.get("cf-connecting-ip") || "local";
  const { success } = await c.env.ADMIN_LIMITER.limit({ key: `login:${ip}` });
  return !success;
}

export async function handleAuth(c, path) {
  const method = c.request.method;
  if (path === "/admin/login/" && method === "GET") return emailPage(c);
  if (path === "/admin/login/" && method === "POST") return requestCode(c);
  if (path === "/admin/login/code/" && method === "GET") return codePage(c);
  if (path === "/admin/login/code/" && method === "POST") return checkCode(c);
  if (path === "/admin/logout/" && method === "POST") return logout(c);
  return null;
}

function emailPage(c, error) {
  const next = safeNext(c.url.searchParams.get("next"));
  return page(c, {
    title: "Sign in",
    nav: false,
    error,
    body: h`<h1>Sign in</h1>
<form class="stack box" method="post" action="/admin/login/">
  <input type="hidden" name="next" value="${next}">
  <label>Email <input type="email" name="email" required autocomplete="email" autofocus></label>
  <button>Email me a code</button>
</form>`,
  });
}

async function requestCode(c) {
  const form = await readForm(c);
  const next = safeNext(field(form, "next"));
  const email = normEmail(field(form, "email"));
  if (!email) return emailPage(c, "Enter a valid email address.");
  if (await limited(c)) return emailPage(c, "Too many tries. Wait a minute and try again.");

  const db = c.env.DB;
  const person = await db
    .prepare("SELECT name FROM people WHERE email = ? AND active = 1")
    .bind(email)
    .first();
  if (person) {
    const now = Date.now();
    const prior = await db.prepare("SELECT * FROM login_codes WHERE email = ?").bind(email).first();
    let sends = 1;
    let hourStarted = nowIso();
    let allowed = true;
    if (prior) {
      if (now - Date.parse(prior.sent_at) < RESEND_AFTER_SECONDS * 1000) allowed = false;
      if (now - Date.parse(prior.hour_started_at) < 3600 * 1000) {
        sends = prior.sends_this_hour + 1;
        hourStarted = prior.hour_started_at;
        if (sends > MAX_SENDS_PER_HOUR) allowed = false;
      }
    }
    if (allowed) {
      const code = randomCode();
      await db
        .prepare(
          `INSERT INTO login_codes (email, code_hash, expires_at, attempts, sent_at, sends_this_hour, hour_started_at)
           VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)
           ON CONFLICT(email) DO UPDATE SET code_hash = ?2, expires_at = ?3, attempts = 0,
             sent_at = ?4, sends_this_hour = ?5, hour_started_at = ?6`,
        )
        .bind(
          email,
          await sha256(`${email}:${code}`),
          later(CODE_MINUTES * 60000),
          nowIso(),
          sends,
          hourStarted,
        )
        .run();
      mailLater(c, {
        to: email,
        subject: `Your Heritage Restored sign-in code: ${code}`,
        text: `Hi ${person.name},\n\nYour sign-in code is ${code}\n\nIt works for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.\n`,
      });
    }
  }
  const nextQuery = next === "/admin/" ? "" : `&next=${encodeURIComponent(next)}`;
  return redirect(c, `/admin/login/code/?msg=code-sent${nextQuery}`, {
    "Set-Cookie": cookie(LOGIN_COOKIE, email, { maxAge: CODE_MINUTES * 60, path: "/admin/login/" }),
  });
}

function codePage(c, error, nextValue) {
  const email = getCookie(c.request, LOGIN_COOKIE);
  if (!email) return redirect(c, "/admin/login/");
  const next = safeNext(nextValue ?? c.url.searchParams.get("next"));
  return page(c, {
    title: "Enter your code",
    nav: false,
    error,
    body: h`<h1>Enter your code</h1>
<p class="muted">Sent to ${email}, if it's on the list. <a href="/admin/login/">Use a different address</a></p>
<form class="stack box" method="post" action="/admin/login/code/">
  <input type="hidden" name="next" value="${next}">
  <label>6-digit code <input class="code" type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="one-time-code" autofocus></label>
  <button>Sign in</button>
</form>`,
  });
}

async function checkCode(c) {
  const email = getCookie(c.request, LOGIN_COOKIE);
  if (!email) return redirect(c, "/admin/login/");
  const form = await readForm(c);
  const code = field(form, "code").replace(/\D/g, "");
  const next = safeNext(field(form, "next"));
  const db = c.env.DB;

  const row = await db.prepare("SELECT * FROM login_codes WHERE email = ?").bind(email).first();
  if (!row || row.expires_at < nowIso()) {
    return codePage(c, "That code has expired. Go back and ask for a new one.", next);
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    return codePage(c, "Too many wrong codes. Go back and ask for a new one.", next);
  }
  if ((await sha256(`${email}:${code}`)) !== row.code_hash) {
    await db
      .prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?")
      .bind(email)
      .run();
    return codePage(c, "That code isn't right.", next);
  }

  const person = await db
    .prepare("SELECT email FROM people WHERE email = ? AND active = 1")
    .bind(email)
    .first();
  if (!person) return codePage(c, "This address can't sign in.", next);

  const token = randomToken();
  await db.batch([
    db.prepare("DELETE FROM login_codes WHERE email = ?").bind(email),
    db
      .prepare(
        "INSERT INTO sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(await sha256(token), email, later(SESSION_DAYS * 86400000), nowIso()),
  ]);
  return redirect(c, next, {
    "Set-Cookie": [
      cookie(SESSION_COOKIE, token, { maxAge: SESSION_DAYS * 86400 }),
      cookie(LOGIN_COOKIE, "", { maxAge: 0, path: "/admin/login/" }),
    ],
  });
}

async function logout(c) {
  const token = getCookie(c.request, SESSION_COOKIE);
  if (token) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await sha256(token))
      .run();
  }
  return redirect(c, "/admin/login/?msg=signed-out", {
    "Set-Cookie": cookie(SESSION_COOKIE, "", { maxAge: 0 }),
  });
}

// Run by the cron job: drop expired sessions and codes.
export async function cleanUp(env) {
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM login_codes WHERE expires_at < ? AND hour_started_at < ?").bind(
      now,
      new Date(Date.now() - 3600 * 1000).toISOString(),
    ),
  ]);
}
