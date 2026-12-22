// People and roles (owner only). People are never deleted, only made inactive, so their
// invoices keep a name. Making someone inactive signs them out everywhere.

import { h, page, back, readForm, field, normEmail, nowIso } from "./lib.js";

export default {
  id: "people",
  title: "People",
  blurb: "Who can sign in, and what they can do.",
  path: "/admin/people/",
  canUse: (user) => user.roles.has("owner"),
  async handle(c, rest) {
    const method = c.request.method;
    if (rest === "" && method === "GET") return list(c);
    if (rest === "add" && method === "POST") return add(c);
    if (rest === "save" && method === "POST") return save(c);
    return null;
  },
};

async function list(c, error) {
  const rows = await c.env.DB.prepare(
    `SELECT p.email, p.name, p.active,
            (SELECT group_concat(role) FROM roles r WHERE r.email = p.email) AS roles
       FROM people p ORDER BY p.active DESC, p.name COLLATE NOCASE`,
  ).all();
  const roleBoxes = (held, email) =>
    c.roles.map(
      (r) =>
        h`<label class="check"><input type="checkbox" name="role" value="${r.id}"${held.has(r.id) ? h` checked` : ""}${
          email === c.user.email && r.id === "owner" ? h` disabled` : ""
        }> ${r.label}</label>`,
    );

  return page(c, {
    title: "People",
    error,
    body: h`<h1>People</h1>
${rows.results.map((p) => {
  const held = new Set((p.roles || "").split(","));
  const self = p.email === c.user.email;
  return h`<form class="row box" method="post" action="/admin/people/save">
  <input type="hidden" name="email" value="${p.email}">
  <label>Name <input type="text" name="name" value="${p.name}" required maxlength="100"></label>
  <span class="muted">${p.email}${p.active ? "" : " (inactive)"}</span>
  <div>${roleBoxes(held, p.email)}</div>
  <label class="check"><input type="checkbox" name="active" value="1"${p.active ? h` checked` : ""}${self ? h` disabled` : ""}> Active</label>
  <button class="secondary">Save</button>
</form>`;
})}

<h2>Add someone</h2>
<form class="stack box" method="post" action="/admin/people/add">
  <label>Name <input type="text" name="name" required maxlength="100"></label>
  <label>Email <input type="email" name="email" required></label>
  <div>${roleBoxes(new Set(["invoice-submitter"]), null)}</div>
  <button>Add</button>
</form>`,
  });
}

function chosenRoles(c, form) {
  const valid = new Set(c.roles.map((r) => r.id));
  return [...new Set(form.getAll("role").map(String))].filter((r) => valid.has(r));
}

async function add(c) {
  const form = await readForm(c);
  const email = normEmail(field(form, "email"));
  const name = field(form, "name", 100);
  if (!email || !name) return list(c, "Enter a name and a valid email address.");
  const db = c.env.DB;
  if (await db.prepare("SELECT 1 FROM people WHERE email = ?").bind(email).first()) {
    return list(c, "That email is already on the list.");
  }
  await db.batch([
    db
      .prepare("INSERT INTO people (email, name, active, created_at) VALUES (?, ?, 1, ?)")
      .bind(email, name, nowIso()),
    ...chosenRoles(c, form).map((r) =>
      db.prepare("INSERT INTO roles (email, role) VALUES (?, ?)").bind(email, r),
    ),
  ]);
  return back(c, "/admin/people/", "person-added");
}

async function save(c) {
  const form = await readForm(c);
  const email = normEmail(field(form, "email"));
  const name = field(form, "name", 100);
  if (!email || !name) return list(c, "Enter a name.");
  const db = c.env.DB;
  if (!(await db.prepare("SELECT 1 FROM people WHERE email = ?").bind(email).first())) {
    return list(c, "No such person.");
  }
  const self = email === c.user.email;
  const roles = chosenRoles(c, form);
  // You can't lock yourself out: your own owner role and active box are fixed.
  if (self && !roles.includes("owner")) roles.push("owner");
  const active = self || form.get("active") === "1" ? 1 : 0;

  await db.batch([
    db.prepare("UPDATE people SET name = ?, active = ? WHERE email = ?").bind(name, active, email),
    db.prepare("DELETE FROM roles WHERE email = ?").bind(email),
    ...roles.map((r) => db.prepare("INSERT INTO roles (email, role) VALUES (?, ?)").bind(email, r)),
    ...(active ? [] : [db.prepare("DELETE FROM sessions WHERE email = ?").bind(email)]),
  ]);
  return back(c, "/admin/people/", "person-saved");
}
