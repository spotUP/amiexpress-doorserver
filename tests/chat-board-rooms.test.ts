/** A board's own rooms #<chan> and #<chan>/status, the channel setting and the status posts. */
import request from 'supertest';
import Database from 'better-sqlite3';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { createBoard } from '../src/achievements/boards';
import { ensureAllBoardRooms, ensureBoardRooms, statusLine } from '../src/chat/board-rooms';
import { postUpdates } from '../src/partyline/changelog';
import { _stopChatSweepersForTests } from '../src/chat/sessions';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

function withDb<T>(f: (db: Database.Database) => T): T {
  const db = new Database(fx.achievementsDbPath);
  try { return f(db); } finally { db.close(); }
}
const mint = (id: string): string => withDb((db) => `Board ${createBoard(db, id, id, null).key}`);
const rooms = (): { id: string; name: string }[] => withDb((db) => db.prepare("SELECT id, name FROM chat_rooms WHERE name LIKE '#%' ORDER BY name").all() as { id: string; name: string }[]);
const setChan = (auth: string, channel: unknown) => request(fx.app).put('/chat/v1/board-channel').set('Authorization', auth).send({ channel });
const post = (type: string, username: string, data: object = {}) =>
  request(fx.app).post('/chat/v1/bbs-events').set('Authorization', fx.auth).send({ type, username, nodeId: 3, data });
const statusMsgs = (): { user: string; content: string }[] => withDb((db) => db.prepare(
  "SELECT m.user, m.content FROM chat_messages m JOIN chat_rooms r ON r.id = m.room_id WHERE r.name_key = '#uprough/status' ORDER BY m.rowid").all() as { user: string; content: string }[]);

describe('board rooms', () => {
  it('creates both rooms when a board is minted, and again at start without duplicates', () => {
    expect(rooms().map((r) => r.name)).toEqual(['#uprough', '#uprough/status']);
    withDb((db) => { ensureAllBoardRooms(db); ensureAllBoardRooms(db); ensureBoardRooms(db, 'uprough'); });
    expect(rooms()).toHaveLength(2);
  });

  it('creates the rooms at start for a board that joined without them', () => {
    withDb((db) => { db.prepare("DELETE FROM chat_rooms WHERE name LIKE '#uprough%'").run(); });
    expect(rooms()).toHaveLength(0);
    withDb((db) => ensureAllBoardRooms(db));
    expect(rooms().map((r) => r.name)).toEqual(['#uprough', '#uprough/status']);
  });

  it('renames the rooms in place on a channel change, keeping ids and history', async () => {
    await post('user_login', 'bob');
    const before = rooms();
    const r = await setChan(fx.auth, 'Amarchy');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ channel: 'Amarchy' });
    const after = rooms();
    expect(after.map((x) => x.name)).toEqual(['#Amarchy', '#Amarchy/status']);
    expect(after.map((x) => x.id).sort()).toEqual(before.map((x) => x.id).sort());
    const n = withDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM chat_messages m JOIN chat_rooms r ON r.id = m.room_id WHERE r.name_key = '#amarchy/status'").get() as { n: number }).n);
    expect(n).toBe(1);
    expect((await setChan(fx.auth, null)).body).toEqual({ channel: 'uprough' });
    expect(rooms().map((x) => x.name)).toEqual(['#uprough', '#uprough/status']);
  });

  it('refuses a name another board uses, a board id, an existing room and a bad name', async () => {
    const other = mint('otherbbs');
    expect((await setChan(other, 'shared')).status).toBe(200);
    const dup = await setChan(fx.auth, 'SHARED');
    expect(dup.status).toBe(409);
    mint('thirdbbs');
    expect((await setChan(fx.auth, 'thirdbbs')).status).toBe(409);
    withDb((db) => postUpdates(db, ['x'], 'abc'));
    expect((await setChan(fx.auth, 'updates')).status).toBe(409);
    expect((await setChan(fx.auth, 'a/b')).status).toBe(400);
    expect((await setChan(fx.auth, 'x'.repeat(40))).status).toBe(400);
    expect(rooms().map((r) => r.name)).toContain('#uprough');
  });

  it('posts a status line per event type as status@<BOARDID>', async () => {
    await post('user_login', 'bob');
    await post('user_logout', 'bob');
    await post('upload', 'bob', { fileName: 'demo.lha', conferenceName: 'Amiga' });
    await post('download', 'bob', { fileName: 'x.lha' });
    await post('system_notice', '', { message: 'Going down' });
    await post('door_activity', 'bob', { doorName: 'D' });
    await post('command', 'Guest');
    await post('user_login', 'Guest');
    expect(statusMsgs()).toEqual([
      { user: 'status@UPROUGH', content: 'bob has logged in (Node 3)' },
      { user: 'status@UPROUGH', content: 'bob has logged off' },
      { user: 'status@UPROUGH', content: 'bob uploaded "demo.lha" to Amiga' },
      { user: 'status@UPROUGH', content: 'bob downloaded "x.lha"' },
      { user: 'status@UPROUGH', content: 'Going down' },
    ]);
  });

  it('statusLine words download with a conference', () => {
    expect(statusLine({ type: 'download', username: 'a', nodeId: 1, data: { fileName: 'f', conferenceName: 'C' } })).toBe('a downloaded "f" from C');
  });
});
