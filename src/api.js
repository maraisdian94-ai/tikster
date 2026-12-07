// TikSTER API (Cloudflare Worker + D1).
// Bindings / variables (Worker > Settings > Variables and Secrets):
//   DB             D1 database binding
//   ADMIN_USERS    secret, e.g.  "sam:long-password-1,mamma:long-password-2"
//   SESSION_SECRET secret, any long random string
const STATUSES = ["todo", "typing", "done", "collected"];
const IDLE = 15 * 60; // seconds: admins are signed out after 15 minutes without activity

// A session cookie (no Max-Age) is dropped when the browser closes; the signed expiry
// inside it ends the session after IDLE seconds unless activity renews it.
async function sessionCookie(env, name) {
  const exp = Math.floor(Date.now() / 1000) + IDLE;
  const val = `${name}.${exp}.${await hmac(env.SESSION_SECRET, `${name}.${exp}`)}`;
  return `tik=${encodeURIComponent(val)}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({ "+": "-", "/": "_", "=": "" }[c]));
}
function same(a, b) { // constant-time string compare
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function admins(env) {
  return String(env.ADMIN_USERS || "").split(",").map(p => p.trim()).filter(Boolean).map(p => {
    const i = p.indexOf(":"); return { name: p.slice(0, i).trim().toLowerCase(), pass: p.slice(i + 1) };
  }).filter(a => a.name && a.pass);
}
async function who(request, env) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)tik=([^;]+)/);
  if (!m || !env.SESSION_SECRET) return null;
  const parts = decodeURIComponent(m[1]).split(".");
  const sig = parts.pop(), exp = parts.pop(), name = parts.join("."); // name may be an email with dots
  if (!name || !exp || !sig || Number(exp) < Date.now() / 1000) return null;
  if (!same(sig, await hmac(env.SESSION_SECRET, `${name}.${exp}`))) return null;
  return admins(env).some(a => a.name === name) ? name : null;
}
let ready = false;
async function init(db) {
  if (ready) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS papers (
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, teacher TEXT NOT NULL, grade TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo', note TEXT NOT NULL DEFAULT '', updatedAt INTEGER NOT NULL,
    startDate TEXT NOT NULL DEFAULT '', deadline TEXT NOT NULL DEFAULT '', doneDate TEXT NOT NULL DEFAULT '')`).run();
  // Older databases: add the date columns if they're missing.
  const { results } = await db.prepare("PRAGMA table_info(papers)").all();
  const have = new Set(results.map(c => c.name));
  for (const c of ["startDate", "deadline", "doneDate"])
    if (!have.has(c)) await db.prepare(`ALTER TABLE papers ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`).run();
  ready = true;
}
const clip = (v, n) => String(v ?? "").trim().slice(0, n);
function clean(p, partial) {
  const o = {};
  for (const [k, n] of [["subject", 80], ["teacher", 80], ["grade", 10], ["note", 140]])
    if (!partial || k in p) o[k] = clip(p[k], n);
  for (const k of ["startDate", "deadline", "doneDate"]) // "YYYY-MM-DD" or empty
    if (!partial || k in p) o[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(p[k] ?? "")) ? p[k] : "";
  if (!partial || "status" in p) o.status = STATUSES.includes(p.status) ? p.status : "todo";
  if (!partial && (!o.subject || !o.teacher || !o.grade)) return null;
  return o;
}

export async function onRequest({ request, env, params }) {
  const path = (params.path || []).join("/");
  const method = request.method;
  if (!env.DB) return json({ error: "Database not connected (add the DB binding)." }, 500);
  await init(env.DB);

  if (path === "papers" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM papers").all();
    return json(results);
  }
  if (path === "me") { // also renews the 15-minute window
    const name = await who(request, env);
    return json({ admin: name, idle: IDLE }, 200, name ? { "set-cookie": await sessionCookie(env, name) } : {});
  }

  if (path === "login" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const name = clip(body.name, 120).toLowerCase(), pass = String(body.password || "");
    const ok = admins(env).find(a => a.name === name && same(a.pass, pass));
    if (!ok || !env.SESSION_SECRET) { await new Promise(r => setTimeout(r, 600)); return json({ error: "bad login" }, 401); }
    return json({ admin: name, idle: IDLE }, 200, { "set-cookie": await sessionCookie(env, name) });
  }
  if (path === "logout" && method === "POST")
    return json({ admin: null }, 200, { "set-cookie": "tik=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" });

  // Everything below changes data: admins only.
  const admin = await who(request, env);
  if (!admin) return json({ error: "not signed in" }, 401);
  const res = await change(request, env, path, method);
  res.headers.append("set-cookie", await sessionCookie(env, admin)); // a change counts as activity
  return res;
}

async function change(request, env, path, method) {
  const now = Date.now();

  if (path === "papers" && method === "POST") {
    const body = await request.json().catch(() => null);
    const list = (Array.isArray(body) ? body : [body]).slice(0, 300).map(p => clean(p || {}, false));
    if (!list.length || list.some(p => !p)) return json({ error: "subject, teacher and grade are required" }, 400);
    const stmt = env.DB.prepare("INSERT INTO papers (id,subject,teacher,grade,status,note,startDate,deadline,doneDate,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)");
    await env.DB.batch(list.map(p => stmt.bind(crypto.randomUUID(), p.subject, p.teacher, p.grade, p.status, p.note, p.startDate, p.deadline, p.doneDate, now)));
    return json({ added: list.length });
  }
  const m = path.match(/^papers\/([\w-]{1,64})$/);
  if (m && method === "PATCH") {
    const p = clean(await request.json().catch(() => ({})), true);
    const keys = Object.keys(p);
    if (!keys.length) return json({ error: "nothing to change" }, 400);
    await env.DB.prepare(`UPDATE papers SET ${keys.map(k => `${k}=?`).join(",")}, updatedAt=? WHERE id=?`)
      .bind(...keys.map(k => p[k]), now, m[1]).run();
    return json({ ok: true });
  }
  if (m && method === "DELETE") {
    await env.DB.prepare("DELETE FROM papers WHERE id=?").bind(m[1]).run();
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}
