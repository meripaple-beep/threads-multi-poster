// 계정 그룹: 그룹 CRUD + 멤버 추가/제거 (계정은 삭제하지 않는다)
import { Router } from 'express';
import { db, now, audit, getAccount } from '../db.js';

export const groupsRouter = Router();

function groupWithMembers(g) {
  const members = db.prepare(`
    SELECT a.id, a.username, a.name, a.status, a.daily_cap
    FROM account_group_members m JOIN accounts a ON a.id = m.account_id
    WHERE m.group_id = ? ORDER BY a.sort_order, a.id`).all(g.id);
  return { ...g, member_ids: members.map((m) => m.id), members };
}

function validName(req, res) {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 50) {
    res.status(400).json({ error: '그룹 이름은 1~50자로 입력하세요' });
    return null;
  }
  return name;
}

groupsRouter.get('/account-groups', (_req, res) => {
  const rows = db.prepare('SELECT * FROM account_groups ORDER BY sort_order, id').all();
  res.json(rows.map(groupWithMembers));
});

groupsRouter.post('/account-groups', (req, res) => {
  const name = validName(req, res);
  if (name === null) return;
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM account_groups').get().m;
  const id = db.prepare('INSERT INTO account_groups (name, sort_order, created_at) VALUES (?, ?, ?)')
    .run(name, max + 1, now()).lastInsertRowid;
  audit('group.create', { id: Number(id), name });
  res.json(groupWithMembers(db.prepare('SELECT * FROM account_groups WHERE id = ?').get(id)));
});

groupsRouter.post('/account-groups/reorder', (req, res) => {
  const ids = (req.body?.ids || []).map(Number);
  const up = db.prepare('UPDATE account_groups SET sort_order = ? WHERE id = ?');
  db.transaction(() => ids.forEach((id, i) => up.run(i + 1, id)))();
  audit('group.reorder', ids);
  res.json({ ok: true });
});

groupsRouter.patch('/account-groups/:id', (req, res) => {
  const name = validName(req, res);
  if (name === null) return;
  const g = db.prepare('SELECT * FROM account_groups WHERE id = ?').get(Number(req.params.id));
  if (!g) return res.status(404).json({ error: '그룹 없음' });
  db.prepare('UPDATE account_groups SET name = ? WHERE id = ?').run(name, g.id);
  audit('group.rename', { id: g.id, name });
  res.json(groupWithMembers(db.prepare('SELECT * FROM account_groups WHERE id = ?').get(g.id)));
});

groupsRouter.delete('/account-groups/:id', (req, res) => {
  const g = db.prepare('SELECT * FROM account_groups WHERE id = ?').get(Number(req.params.id));
  if (!g) return res.status(404).json({ error: '그룹 없음' });
  db.prepare('DELETE FROM account_groups WHERE id = ?').run(g.id);
  audit('group.delete', { id: g.id, name: g.name });
  res.json({ ok: true });
});

groupsRouter.post('/account-groups/:id/members', (req, res) => {
  const g = db.prepare('SELECT * FROM account_groups WHERE id = ?').get(Number(req.params.id));
  if (!g) return res.status(404).json({ error: '그룹 없음' });
  const account = getAccount(Number(req.body?.accountId));
  if (!account) return res.status(404).json({ error: '계정 없음' });
  db.prepare('INSERT OR IGNORE INTO account_group_members (group_id, account_id) VALUES (?, ?)')
    .run(g.id, account.id);
  audit('group.member.add', { groupId: g.id, accountId: account.id });
  res.json(groupWithMembers(g));
});

groupsRouter.delete('/account-groups/:id/members/:accountId', (req, res) => {
  const g = db.prepare('SELECT * FROM account_groups WHERE id = ?').get(Number(req.params.id));
  if (!g) return res.status(404).json({ error: '그룹 없음' });
  db.prepare('DELETE FROM account_group_members WHERE group_id = ? AND account_id = ?')
    .run(g.id, Number(req.params.accountId));
  audit('group.member.remove', { groupId: g.id, accountId: Number(req.params.accountId) });
  res.json(groupWithMembers(g));
});
