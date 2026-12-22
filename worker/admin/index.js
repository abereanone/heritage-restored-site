// /admin: one email-code login, then the functions a person's roles allow.
// Each function is a module exporting { id, title, path, roles, canUse, handle }.
// To add one: write worker/admin/<name>.js and list it in FUNCTIONS.

import { h, page, redirect, textResponse, withSecurityHeaders, CSS } from "./lib.js";
import { currentUser, handleAuth, cleanUp } from "./auth.js";
import people from "./people.js";
import invoices from "./invoices.js";
import { syncAll } from "./sheets.js";

const FUNCTIONS = [invoices, people];

// Every role any function defines, for the People page.
const ROLES = [
  { id: "owner", label: "Owner (everything, including People)" },
  ...FUNCTIONS.flatMap((f) => f.roles || []),
];

function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (origin) return origin === url.origin;
  const referer = request.headers.get("Referer");
  return !!referer && referer.startsWith(`${url.origin}/`);
}

export async function handleAdmin(request, env, exec) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/admin/admin.css") {
    return new Response(CSS, {
      headers: {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }
  if (!env.DB) return textResponse("The admin database isn't set up.", 503);

  let response;
  try {
    response = await route(request, env, exec, url, path);
  } catch (e) {
    console.error("admin error", path, e?.stack || e);
    response = textResponse("Something went wrong. Try again, or tell the site admin.", 500);
  }
  return withSecurityHeaders(response);
}

async function route(request, env, exec, url, path) {
  if (path === "/admin") return redirect(null, "/admin/");
  if (!["GET", "HEAD", "POST"].includes(request.method)) {
    return textResponse("Method not allowed", 405);
  }
  // Forms post only from these pages. (The session cookie is also SameSite=Lax.)
  if (request.method === "POST" && !sameOrigin(request, url)) {
    return textResponse("Forbidden", 403);
  }

  const c = { env, exec, request, url, user: null, functions: FUNCTIONS, roles: ROLES };

  if (path.startsWith("/admin/login/") || path === "/admin/logout/") {
    return (await handleAuth(c, path)) || textResponse("Not found", 404);
  }

  c.user = await currentUser(c);
  if (!c.user) {
    const next =
      request.method === "GET" && path !== "/admin/" ? `?next=${encodeURIComponent(path)}` : "";
    return redirect(c, `/admin/login/${next}`);
  }

  if (path === "/admin/") return home(c);

  for (const f of FUNCTIONS) {
    if (path === f.path.slice(0, -1)) return redirect(c, f.path);
    if (path.startsWith(f.path)) {
      if (!f.canUse(c.user)) return page(c, { title: "No access", body: noAccess });
      const res = await f.handle(c, path.slice(f.path.length));
      if (res) return res;
      break;
    }
  }
  return page(c, { title: "Not found", body: h`<h1>Not found</h1>` });
}

const noAccess = h`<h1>No access</h1><p>Your account can't use this page. <a href="/admin/">Back to admin home</a></p>`;

function home(c) {
  const mine = FUNCTIONS.filter((f) => f.canUse(c.user));
  return page(c, {
    title: "Admin",
    body: h`<h1>Hi, ${c.user.name}</h1>
${
  mine.length
    ? h`<ul class="cards">${mine.map(
        (f) =>
          h`<li><a href="${f.path}"><strong>${f.title}</strong><span class="muted">${f.blurb}</span></a></li>`,
      )}</ul>`
    : h`<p>Your account doesn't have access to anything yet. Ask the site owner.</p>`
}
<p class="muted">Signed in as ${c.user.email}</p>`,
  });
}

// Cron: sync the editors' Google Sheets, then clear out expired logins.
export async function scheduledAdmin(env) {
  if (!env.DB) return;
  await syncAll(env).catch((e) => console.error("sheet sync failed", e?.stack || e));
  await cleanUp(env).catch((e) => console.error("admin cleanup failed", e?.stack || e));
}
