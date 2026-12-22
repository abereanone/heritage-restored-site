# HR Admin back end

Built and tested locally 2026-12-22. **Not deployed:** the remote D1 database doesn't exist yet
(see "Going live").

## 1. Structure

- Lives on heritagerestored.org under `/admin/`, run by the existing Worker (`worker/index.js`).
- Pages are rendered by the Worker, not Astro. They are noindex, `Cache-Control: no-store`, have a
  strict CSP, and need no JavaScript. Nothing on the public site changes.
- `wrangler.jsonc`: `run_worker_first` includes `/admin` and `/admin/*`.

| Path                         | What                                                  |
| ---------------------------- | ----------------------------------------------------- |
| `/admin/login/`              | Email-code login for everyone                         |
| `/admin/`                    | Home: only the functions this person can use          |
| `/admin/people/`             | Owner only: add people, set roles, make inactive      |
| `/admin/invoices/`           | Editor: drafts, add a line, submit, my invoices       |
| `/admin/invoices/review`     | Approver: all invoices, approve / pay several at once |
| `/admin/invoices/sheets`     | Approver: link each editor's Google Sheet, sync now   |
| `/admin/invoices/export.csv` | Approver: one row per invoiced line                   |

Code, in `worker/admin/`:

- `index.js`: router, home page, cron entry. To add a function, write `<name>.js` and list it in
  `FUNCTIONS`.
- `lib.js`: HTML templating (escapes by default), layout and CSS, crypto, money and dates.
- `auth.js`: login codes and sessions. `email.js`: Resend.
- `people.js`, `invoices.js`, `sheets.js` (Google Sheet sync).
- `migrations/0001_admin.sql`: the schema. `scripts/admin-add-person.mjs`: add the first owner.

## 2. Data (D1 database `hr-admin`)

Shared: `people` (never deleted, only made inactive), `roles`, `login_codes`, `sessions`.
Codes and session tokens are stored only as SHA-256 hashes.

Invoices: `invoice_lines` (one piece of work; `invoice_id` empty while a draft), `invoices`
(a batch submitted together), `invoice_sheets` (which sheet/tab belongs to which editor, and its
column names).

## 3. Roles

| Role                | Can                                                              |
| ------------------- | ---------------------------------------------------------------- |
| `owner`             | Everything, including People. Can't remove their own owner role. |
| `invoice-submitter` | Enter and track their own work                                   |
| `invoice-approver`  | Approve, reject, mark paid, undo, export, link sheets            |

## 4. Login

1. The person enters their email. If it's active in `people`, they get a 6-digit code, good for
   10 minutes, 5 tries.
2. Everyone sees the same "check your email" page, so nobody can tell which addresses are listed.
3. Limits: 5 requests a minute per IP; one code a minute and 5 an hour per email.
4. Session cookie `__Host-hr_admin`: HttpOnly, Secure, SameSite=Lax, 30 days. Every POST must
   come from the site's own pages (Origin check).
5. Making someone inactive signs them out everywhere.

## 5. Invoices

Line: **Draft → on an invoice**. Invoice: **Submitted → Approved → Paid**, or
**Submitted/Approved → Rejected**.

Editor:

- Drafts arrive from their Google Sheet (5a), or they add one by hand. Hand-added drafts can be
  edited or deleted; sheet drafts are changed in the sheet.
- **Submit:** tick any drafts; they become one invoice.
- They can pull back a Submitted invoice; its lines go back to drafts.
- A Rejected invoice shows the reason; its lines go back to drafts. The rejected invoice keeps a
  copy of its lines for the record.

Approver:

- Review list filtered by status and editor, with unpaid totals per editor.
- **Approve** (one or several), **Reject** (reason required), **Mark paid** (transaction ID, date
  paid, note; several at once share one transaction ID; also approves).
- **Undo:** Paid → Approved, Approved → Submitted. No email. A rejection can't be undone; the
  editor resubmits.

## 5a. Google Sheet sync

- Cron `0 5,17 * * *` (about midnight and noon Eastern), plus **Sync now** buttons. Saving a sheet
  link reads it right away.
- Read-only through a Google service account shared on each sheet as Viewer (secret
  `GOOGLE_SERVICE_ACCOUNT`). Columns are found by their header names, in the first 10 rows.
- Each row is fingerprinted by its type, title, date and amount:
  - new row → new draft; edited or deleted row → its draft is replaced or removed;
  - a row already on an invoice that is later edited → the invoice line is kept and flagged
    "changed in sheet", and the edited row comes in as a new draft flagged
    **"may repeat a line on invoice #N"**, so it isn't paid twice by accident.
- Bad rows (unknown type, no title, unreadable date, no amount) are listed for the editor.
- Type words accepted: short(s), long / longform / long form, meme(s). Dates: real sheet dates,
  `2026-12-05`, `12/5/2026`, `Dec 5, 2026`.
- Locally, the sheet ID `demo` reads built-in sample rows.

## 6. Email (Resend)

- HR's own Resend account (admin@heritagerestored.org), domain `mail.heritagerestored.org`. Its DNS
  records were in Cloudflare and resolving on 2026-12-22.
- Sent from `admin@mail.heritagerestored.org`, replies to admin@heritagerestored.org. Secret
  `RESEND_API_KEY`.
- Why not Cloudflare: this account's Email Sending is `verified_only` (no Workers Paid). The
  speaker form stays on Cloudflare, since it only emails the HR inbox.

| Email                                   | To                     |
| --------------------------------------- | ---------------------- |
| Login code                              | Person signing in      |
| Invoice submitted                       | Invoice approvers      |
| Invoice approved                        | Editor                 |
| Invoice rejected (with reason)          | Editor                 |
| Invoice(s) paid (amounts, txn ID, note) | Editor (one per batch) |

## 7. Local development

```sh
npx wrangler d1 migrations apply hr-admin --local
node scripts/admin-add-person.mjs --local you@example.com "Your Name" owner invoice-approver
npx wrangler dev
```

`.dev.vars` (gitignored) holds `DEV=1`. With no `RESEND_API_KEY` there, emails (including login
codes) print to the wrangler console instead of sending.

## 8. Going live

Until steps 1–2 are done, `wrangler.jsonc` has a placeholder database ID, so **any push to `main`
will fail to deploy** (the site would stay on its last version).

1. `npx wrangler d1 create hr-admin`, and put its ID in `wrangler.jsonc`.
2. `npx wrangler d1 migrations apply hr-admin --remote`
3. `npx wrangler secret put RESEND_API_KEY` (paste the key there, not in chat).
4. `node scripts/admin-add-person.mjs --remote <you> "<name>" owner invoice-approver`
5. Push. Workers Builds deploys it.
6. Later, once the sheet exists: a Google Cloud project under the HR Google account, a service
   account, `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT` (its JSON key), and share each sheet
   with the service account as Viewer.

## Open

- Name and email of the second approver.
- The editors' sheet layout (the column names can be set per sheet).
