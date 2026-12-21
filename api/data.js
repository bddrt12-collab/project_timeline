// Shared storage for the team timeline, backed by Neon Postgres.
// GET  /api/data                       -> { users, projects, tasks } (users without password hashes)
// POST /api/data { login:{email,pw} }  -> { user } or 401
// POST /api/data { actor, upsert:{users,projects,tasks}, del:{users,projects,tasks} } -> { ok:true }
// POST /api/data { logout:{actor} } -> { ok:true }
// GET  /api/data?log=1                 -> { log:[{id,at,text}] } latest activity, newest first
import { neon } from '@neondatabase/serverless';
import { describe, record, recent } from './activity.js';

const sql = neon(process.env.DATABASE_URL);
const TABLES = ['users', 'projects', 'tasks'];
const strip = ({ pw, ...u }) => u;

async function readAll() {
  const [users, projects, tasks] = await Promise.all([
    sql`SELECT data FROM users ORDER BY updated_at`,
    sql`SELECT data FROM projects ORDER BY updated_at`,
    sql`SELECT data FROM tasks ORDER BY updated_at`,
  ]);
  return { users: users.map(r => strip(r.data)), projects: projects.map(r => r.data), tasks: tasks.map(r => r.data) };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET' && req.query?.log) return res.status(200).json({ log: await recent(sql) });
    if (req.method === 'GET') return res.status(200).json(await readAll());
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    if (body.login) {
      const email = String(body.login.email || '').trim().toLowerCase();
      const rows = await sql`SELECT data FROM users WHERE lower(data->>'email') = ${email}`;
      const u = rows[0]?.data;
      if (!u || u.pw !== body.login.pw) return res.status(401).json({ error: 'bad-login' });
      await record(sql, u.id, [{ action: 'login' }]);
      return res.status(200).json({ user: strip(u) });
    }

    if (body.logout) {
      await record(sql, typeof body.logout.actor === 'string' ? body.logout.actor : null, [{ action: 'logout' }]);
      return res.status(200).json({ ok: true });
    }

    // Read the stored rows first so each change can be described in the activity log.
    const before = {};
    await Promise.all(TABLES.map(async t => {
      const ids = [...(body.upsert?.[t] || []).map(x => x?.id), ...(body.del?.[t] || [])].filter(x => typeof x === 'string');
      before[t] = {};
      if (!ids.length) return;
      const rows = t === 'users' ? await sql`SELECT id, data FROM users WHERE id = ANY(${ids})`
        : t === 'projects' ? await sql`SELECT id, data FROM projects WHERE id = ANY(${ids})`
        : await sql`SELECT id, data FROM tasks WHERE id = ANY(${ids})`;
      for (const r of rows) before[t][r.id] = r.data;
    }));
    const events = [];
    const label = x => x?.title || x?.name || x?.email || null;

    const q = [];
    for (const t of TABLES) {
      for (const item of body.upsert?.[t] || []) {
        if (!item || typeof item.id !== 'string') continue;
        const data = JSON.stringify(item);
        const ev = describe(t, before[t][item.id], item);
        if (ev) events.push({ ...ev, kind: t, item_id: item.id, title: label(item) });
        // `||` merges jsonb, so a user saved without `pw` keeps the stored hash.
        if (t === 'users') q.push(sql`INSERT INTO users (id, data) VALUES (${item.id}, ${data}::jsonb) ON CONFLICT (id) DO UPDATE SET data = users.data || EXCLUDED.data, updated_at = now()`);
        if (t === 'projects') q.push(sql`INSERT INTO projects (id, data) VALUES (${item.id}, ${data}::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`);
        if (t === 'tasks') q.push(sql`INSERT INTO tasks (id, data) VALUES (${item.id}, ${data}::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`);
      }
      const ids = (body.del?.[t] || []).filter(x => typeof x === 'string');
      if (!ids.length) continue;
      for (const id of ids) events.push({ action: 'purge', kind: t, item_id: id, title: label(before[t][id]) });
      if (t === 'users') q.push(sql`DELETE FROM users WHERE id = ANY(${ids})`);
      if (t === 'projects') q.push(sql`DELETE FROM projects WHERE id = ANY(${ids})`);
      if (t === 'tasks') q.push(sql`DELETE FROM tasks WHERE id = ANY(${ids})`);
    }
    if (q.length) await sql.transaction(q);
    await record(sql, typeof body.actor === 'string' ? body.actor : null, events);
    return res.status(200).json({ ok: true });
  } catch (e) {
    if (e?.code === '23505') return res.status(409).json({ error: 'duplicate' });
    console.error(e);
    return res.status(500).json({ error: 'server' });
  }
}
