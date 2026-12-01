/**
 * Board id rename (sysop 2026-12-01: uprough -> uptown, name and channel uPt0wN).
 * Findings: amiexpress-web thoughts/shared/plgaps/2026-12-01-board-id-rename.md.
 */
import request from 'supertest';
import Database from 'better-sqlite3';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { BOARD_COLUMNS, createBoard } from '../src/achievements/boards';
import { _stopChatSweepersForTests } from '../src/chat/sessions';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture({ admin: true }); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

function withDb<T>(f: (db: Database.Database) => T): T {
  const db = new Database(fx.achievementsDbPath);
  try { return f(db); } finally { db.close(); }
}
const admin = (url: string) => `/achievements/v1/admin${url}`;
const rename = async (body: object, id = 'uprough') =>
  request(fx.app).post(admin(`/boards/${id}/rename`)).set('Authorization', `Bearer ${await fx.adminToken()}`).send(body);

function seed(): void {
  withDb((db) => {
    db.prepare("INSERT INTO events (board_id, ref, player_id, type, at, received_at) VALUES ('uprough', 'uprough:1', 7, 'login', 1, 1)").run();
    db.prepare("INSERT INTO counter_dims (player_id, type, dim, grp, dim_value, first_at) VALUES (7, 'login', 'board', '', 'uprough', 1), (7, 'door', 'key', 'uprough', 'x', 1)").run();
    db.prepare("INSERT INTO unlocks (player_id, achievement_id, board_id, season_id, at) VALUES (7, 'first', 'uprough', 's1', 1)").run();
    db.prepare("INSERT INTO board_audit (board_id, action, count, at) VALUES ('uprough', 'x', 1, 1)").run();
    db.prepare("INSERT INTO board_members (user, board_id, joined_at) VALUES ('alice@uprough', 'uprough', 1)").run();
    db.prepare("INSERT INTO board_invites (code, board_id, created_by, created_at) VALUES ('c1', 'uprough', 'alice@uprough', 1)").run();
  });
}

const leftUnder = (id: string): string[] => withDb((db) => {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
  const hits: string[] = [];
  for (const c of [...BOARD_COLUMNS, { table: 'chat_sessions', col: 'board_id' }]) {
    if (!tables.has(c.table)) continue;
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${c.table} WHERE lower(${c.col}) = ?`).get(id) as { n: number }).n;
    if (n > 0) hits.push(`${c.table}.${c.col}=${n}`);
  }
  const dims = (db.prepare("SELECT COUNT(*) AS n FROM counter_dims WHERE (dim = 'board' AND dim_value = ?) OR grp = ?").get(id, id) as { n: number }).n;
  if (dims > 0) hits.push(`counter_dims=${dims}`);
  const users = (db.prepare('SELECT COUNT(*) AS n FROM board_members WHERE lower(user) LIKE ?').get(`%@${id}`) as { n: number }).n;
  if (users > 0) hits.push(`board_members.user=${users}`);
  if (db.prepare('SELECT 1 FROM boards WHERE id = ?').get(id)) hits.push('boards');
  return hits;
});

describe('POST /boards/:id/rename', () => {
  it('moves every row to the new id, keeps the secret, renames rooms and handles', async () => {
    seed();
    const status = await request(fx.app).post('/chat/v1/bbs-events').set('Authorization', fx.auth)
      .send({ type: 'user_login', username: 'alice', nodeId: 3, data: {} });
    expect(status.status).toBeLessThan(300);
    const warm = await request(fx.app).get('/achievements/v1/catalog').set('Authorization', fx.auth);
    expect(warm.status).not.toBe(401);
    const before = leftUnder('uprough');
    expect(before.length).toBeGreaterThan(5);

    const res = await rename({ newId: 'uptown', name: 'uPt0wN', channel: 'uPt0wN' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'uptown', name: 'uPt0wN', from: 'uprough' });

    expect(leftUnder('uprough')).toEqual([]);
    expect(leftUnder('uptown')).toEqual(expect.arrayContaining(['boards', 'events.board_id=1', 'unlocks.board_id=1', 'board_members.board_id=1', 'board_invites.board_id=1', 'counter_dims=2']));
    withDb((db) => {
      expect(db.prepare("SELECT name FROM chat_rooms WHERE owner_board = 'uptown' AND name LIKE '#%' ORDER BY name").all()).toEqual([{ name: '#uPt0wN' }, { name: '#uPt0wN/status' }]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM chat_rooms WHERE name_key LIKE '#uprough%'").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT user FROM board_members").all()).toEqual([{ user: 'alice@UPTOWN' }]);
      expect(db.prepare("SELECT created_by FROM board_invites").all()).toEqual([{ created_by: 'alice@UPTOWN' }]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE lower(user) LIKE '%@uprough'").get()).toEqual({ n: 0 });
      expect((db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE user = 'status@UPTOWN'").get() as { n: number }).n).toBeGreaterThan(0);
      expect(db.prepare("SELECT chat_channel FROM boards WHERE id = 'uptown'").get()).toEqual({ chat_channel: 'uPt0wN' });
    });

    // key_hash is scrypt of the secret only: the same secret works under the new id, the old key does not.
    const secret = fx.boardKey.slice('uprough.'.length);
    const fresh = await request(fx.app).get('/achievements/v1/catalog').set('Authorization', `Board uptown.${secret}`);
    expect(fresh.status).not.toBe(401);
    const stale = await request(fx.app).get('/achievements/v1/catalog').set('Authorization', fx.auth);
    expect(stale.status).toBe(401);
    const chat = await request(fx.app).post('/chat/v1/bbs-events').set('Authorization', `Board uptown.${secret}`)
      .send({ type: 'user_login', username: 'bob', nodeId: 3, data: {} });
    expect(chat.status).toBeLessThan(300);
  });

  it('refuses a taken id, a bad id and an unknown board, changing nothing', async () => {
    withDb((db) => createBoard(db, 'uptown', 'Other', null));
    expect((await rename({ newId: 'uptown' })).status).toBe(409);
    expect((await rename({ newId: 'UPTOWN' })).status).toBe(400);
    expect((await rename({ newId: 'x' })).status).toBe(400);
    expect((await rename({})).status).toBe(400);
    expect((await rename({ newId: 'fresh' }, 'nosuch')).status).toBe(404);
    withDb((db) => expect(db.prepare("SELECT id FROM boards WHERE id IN ('uprough', 'uptown') ORDER BY id").all()).toEqual([{ id: 'uprough' }, { id: 'uptown' }]));
  });

  it('BOARD_COLUMNS covers every board-id column in the schema', () => {
    const missing = withDb((db) => {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
      const known = new Set([...BOARD_COLUMNS.map((c) => `${c.table}.${c.col}`), 'chat_sessions.board_id']);
      const out: string[] = [];
      for (const t of tables) {
        for (const c of db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]) {
          if (/(^|_)board(_id)?$|board_id$/.test(c.name) && !known.has(`${t}.${c.name}`)) out.push(`${t}.${c.name}`);
        }
      }
      return out;
    });
    expect(missing).toEqual([]);
  });
});
