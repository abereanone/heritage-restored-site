-- /admin back end: shared tables (people, roles, login, sessions) and the invoices function.
-- Times are ISO 8601 UTC text. Money is integer cents. Emails are stored lower-case.

CREATE TABLE people (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- A person can hold several roles: owner, invoice-submitter, invoice-approver, ...
CREATE TABLE roles (
  email TEXT NOT NULL REFERENCES people(email) ON DELETE CASCADE,
  role TEXT NOT NULL,
  PRIMARY KEY (email, role)
);

-- Only the SHA-256 of a code is kept. One live code per email.
CREATE TABLE login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT NOT NULL,
  sends_this_hour INTEGER NOT NULL DEFAULT 1,
  hour_started_at TEXT NOT NULL
);

-- Only the SHA-256 of a session token is kept.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL REFERENCES people(email) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX sessions_email ON sessions(email);

-- Which Google Sheet tab belongs to which editor, and how its columns are named.
CREATE TABLE invoice_sheets (
  id INTEGER PRIMARY KEY,
  editor_email TEXT NOT NULL REFERENCES people(email) ON DELETE CASCADE,
  spreadsheet_id TEXT NOT NULL,
  tab TEXT NOT NULL DEFAULT '',
  col_type TEXT NOT NULL DEFAULT 'Type',
  col_title TEXT NOT NULL DEFAULT 'Title',
  col_date TEXT NOT NULL DEFAULT 'Date',
  col_amount TEXT NOT NULL DEFAULT 'Amount',
  last_synced_at TEXT,
  last_error TEXT,
  skipped_json TEXT NOT NULL DEFAULT '[]'
);

-- A batch of lines an editor submitted together.
-- status: submitted | approved | rejected | paid
CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  editor_email TEXT NOT NULL REFERENCES people(email),
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'submitted',
  submitted_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  rejected_by TEXT,
  rejected_at TEXT,
  reject_reason TEXT,
  paid_by TEXT,
  paid_at TEXT,
  paid_date TEXT,
  transaction_id TEXT,
  paid_note TEXT,
  -- Lines as they were when rejected; the lines themselves go back to drafts.
  lines_json TEXT
);
CREATE INDEX invoices_status ON invoices(status, submitted_at);
CREATE INDEX invoices_editor ON invoices(editor_email, submitted_at);

-- One piece of work. invoice_id is NULL while it is a draft.
-- type: short | longform | meme; source: sheet | manual
CREATE TABLE invoice_lines (
  id INTEGER PRIMARY KEY,
  editor_email TEXT NOT NULL REFERENCES people(email),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  posted_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  sheet_id INTEGER REFERENCES invoice_sheets(id) ON DELETE SET NULL,
  fingerprint TEXT,
  sheet_changed INTEGER NOT NULL DEFAULT 0,
  -- Set on a new sheet draft that looks like an edited copy of a line already on this invoice,
  -- so it isn't paid twice by accident.
  maybe_repeats_invoice INTEGER,
  invoice_id INTEGER REFERENCES invoices(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX invoice_lines_editor ON invoice_lines(editor_email, invoice_id);
CREATE INDEX invoice_lines_invoice ON invoice_lines(invoice_id);
CREATE UNIQUE INDEX invoice_lines_sheet_fp ON invoice_lines(sheet_id, fingerprint);
