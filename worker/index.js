// Everything is a static file from dist/ except the speaker request form's POST,
// which is emailed to the HR inbox. The form works without JavaScript: the reply
// is a 303 to a thank-you page, or to a page with the email address if sending failed.
// /admin (login, people, invoices) lives in worker/admin/.

import { handleAdmin, scheduledAdmin } from "./admin/index.js";

const TO = "heritagerestoredabolition@gmail.com";
const FROM = { email: "speakers@notify.heritagerestored.org", name: "Heritage Restored website" };

// Form field name -> label in the email, in order.
const FIELDS = [
  ["speaker", "Speaker"],
  ["name", "Name"],
  ["email", "Email"],
  ["phone", "Phone"],
  ["org", "Church or organization"],
  ["when", "When"],
  ["where", "Where"],
  ["about", "About the event"],
];
const MAX_LEN = 4000;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/speaker-request") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      return speakerRequest(request, env, url);
    }
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdmin(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduledAdmin(env));
  },
};

async function speakerRequest(request, env, url) {
  const go = (path) => Response.redirect(new URL(path, url), 303);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const { success } = await env.LIMITER.limit({ key: ip });
  if (!success) return go("/speakers/not-sent/");

  let form;
  try {
    form = await request.formData();
  } catch {
    return go("/speakers/not-sent/");
  }
  const get = (key) => (form.get(key) ?? "").toString().trim().slice(0, MAX_LEN);

  // Hidden field people never see; bots that fill every box get a quiet "thanks".
  if (get("website")) return go("/speakers/sent/");

  const name = get("name");
  const email = get("email");
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return go("/speakers/not-sent/");

  const speaker = get("speaker") || "Any available speaker";
  const lines = FIELDS.map(([key, label]) => [label, get(key)])
    .filter(([, value]) => value)
    .map(([label, value]) => (value.includes("\n") ? `${label}:\n${value}` : `${label}: ${value}`));

  try {
    await env.EMAIL.send({
      from: FROM,
      to: TO,
      replyTo: { email, name },
      subject: `Speaker request: ${speaker} (from ${name})`.slice(0, 200),
      text: `${lines.join("\n\n")}\n\nReply to this email to answer ${name} directly.\n`,
    });
  } catch (error) {
    console.error("speaker request email failed", error?.code, error?.message);
    return go("/speakers/not-sent/");
  }
  return go("/speakers/sent/");
}
