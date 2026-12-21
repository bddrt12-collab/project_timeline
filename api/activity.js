// Activity log: records who did what on the site in the activity_log table.
// `notified_at` is set by the hourly chat summary once a row has been reported.
// Logging never fails a save: errors are only printed.

const ST = { todo: 'ยังไม่เริ่ม', in_progress: 'กำลังทำ', review: 'รอตรวจ', blocked: 'ติดปัญหา', done: 'เสร็จแล้ว' };
const FIELD = { title: 'ชื่องาน', desc: 'รายละเอียด', start: 'วันเริ่ม', deadline: 'เดดไลน์', status: 'สถานะ', progress: 'ความคืบหน้า', project: 'โปรเจกต์', dev: 'Dev', pm: 'PM', ba: 'BA', ext: 'คนนอก', name: 'ชื่อ', email: 'อีเมล', role: 'ตำแหน่ง' };
const IGNORE = new Set(['id', 'deletedAt', 'prevStatus', 'prevProgress', 'pw']);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Compare what the client sent with what was stored and describe each change.
export function describe(kind, before, after) {
  if (!before) return { action: 'create' };
  if (kind === 'tasks') {
    if (!before.deletedAt && after.deletedAt) return { action: after.status === 'done' ? 'done' : 'trash' };
    if (before.deletedAt && !after.deletedAt) return { action: 'restore' };
  }
  const changed = Object.keys({ ...before, ...after }).filter(k => !IGNORE.has(k) && !same(before[k], after[k]));
  if (!changed.length) return null;
  const detail = { fields: changed };
  if (changed.includes('status')) detail.status = [before.status, after.status];
  if (changed.includes('progress')) detail.progress = [before.progress, after.progress];
  return { action: 'edit', detail };
}

const VERB = {
  login: 'เข้าสู่ระบบ', logout: 'ออกจากระบบ',
  tasks: { create: 'สร้างงาน', edit: 'แก้ไขงาน', done: 'ทำงานเสร็จ (ย้ายไปงานที่ลบ)', trash: 'ลบงาน (ย้ายไปงานที่ลบ)', restore: 'กู้คืนงาน', purge: 'ลบงานถาวร' },
  projects: { create: 'สร้างโปรเจกต์', edit: 'แก้ไขโปรเจกต์', purge: 'ลบโปรเจกต์' },
  users: { create: 'เพิ่มบัญชี', edit: 'แก้ไขบัญชี', purge: 'ลบบัญชี' },
};

export function text(e) {
  const who = e.actor_name || 'ไม่ทราบชื่อ';
  if (!e.kind) return `${who} ${VERB[e.action] || e.action}`;
  if (e.kind === 'users' && e.action === 'create' && e.actor === e.item_id) return `${who} สมัครบัญชีใหม่`;
  let s = `${who} ${VERB[e.kind]?.[e.action] || e.action} “${e.title || e.item_id}”`;
  const d = e.detail || {};
  if (e.action === 'edit' && d.fields) {
    const parts = d.fields.filter(f => f !== 'status' && f !== 'progress').map(f => FIELD[f] || f);
    if (d.status) parts.unshift(`สถานะ ${ST[d.status[0]] || d.status[0]} → ${ST[d.status[1]] || d.status[1]}`);
    if (d.progress) parts.unshift(`ความคืบหน้า ${d.progress[0] ?? 0}% → ${d.progress[1] ?? 0}%`);
    if (parts.length) s += ` (${parts.join(', ')})`;
  }
  return s;
}

// events: [{ action, kind?, item_id?, title?, detail? }]
export async function record(sql, actor, events) {
  if (!events.length) return;
  try {
    let actorName = null;
    if (actor) actorName = (await sql`SELECT data->>'name' AS n FROM users WHERE id = ${actor}`)[0]?.n ?? null;
    const rows = events.map(e => ({ actor: actor || null, actor_name: actorName, ...e }));
    await sql.transaction(rows.map(r =>
      sql`INSERT INTO activity_log (actor, actor_name, action, kind, item_id, title, detail) VALUES (${r.actor}, ${r.actor_name}, ${r.action}, ${r.kind || null}, ${r.item_id || null}, ${r.title || null}, ${r.detail ? JSON.stringify(r.detail) : null}::jsonb)`));
  } catch (e) {
    console.error('activity log', e);
  }
}

export async function recent(sql, limit = 200) {
  const rows = await sql`SELECT id, at, actor, actor_name, action, kind, item_id, title, detail FROM activity_log ORDER BY id DESC LIMIT ${limit}`;
  return rows.map(r => ({ id: r.id, at: r.at, text: text(r) }));
}
