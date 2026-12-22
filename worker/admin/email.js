// /admin mail goes through Resend's HTTP API. Cloudflare Email Sending on this account only
// reaches verified addresses, so it can't send login codes to editors.
// Locally (DEV=1 in .dev.vars, no RESEND_API_KEY) messages are printed to the console instead.

export async function sendMail(env, { to, subject, text }) {
  const recipients = [].concat(to).filter(Boolean);
  if (!recipients.length) return;
  if (!env.RESEND_API_KEY) {
    if (env.DEV) {
      console.log(`[dev email] to ${recipients.join(", ")}\nSubject: ${subject}\n\n${text}`);
      return;
    }
    throw new Error("RESEND_API_KEY is not set");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.ADMIN_FROM,
      to: recipients,
      reply_to: env.ADMIN_REPLY_TO,
      subject: subject.slice(0, 200),
      text,
    }),
  });
  if (!response.ok) {
    throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
}

// Send after the response; a failed send is logged, never shown to the person clicking.
export function mailLater(c, message) {
  c.exec.waitUntil(
    sendMail(c.env, message).catch((e) => console.error("admin email failed", e.message)),
  );
}

export const adminUrl = (c, path) => new URL(path, c.url).toString();
