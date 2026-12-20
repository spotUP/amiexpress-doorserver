/** Room names are unique per owner board; a global admin creates and deletes on any board (sysop 2026-12-01). */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { createBoard } from '../src/achievements/boards';
import { _stopChatSweepersForTests } from '../src/chat/sessions';
jest.setTimeout(30_000);

let fx: AchievementsFixture;
let other: string;
beforeEach(() => {
  process.env.CHAT_GLOBAL_ADMINS = 'Root';
  fx = makeAchievementsFixture();
  const db = fx.openAchievements();
  try { other = `Board ${createBoard(db, 'other', 'Other', null).key}`; } finally { db.close(); }
});
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); delete process.env.CHAT_GLOBAL_ADMINS; });

const login = async (auth: string, handle: string): Promise<string> =>
  (await request(fx.app).post('/chat/v1/sessions').set('Authorization', auth).send({ handle, sysop: true })).body.sid as string;
const api = (method: 'get' | 'post' | 'delete', path: string, sid: string, auth: string) =>
  request(fx.app)[method](`/chat/v1${path}`).set('Authorization', auth).set('X-Chat-Session', sid);

describe('per-board room names', () => {
  it('two boards may each own a room of the same name; join by name prefers the own board, board/name picks either', async () => {
    const a = await login(fx.auth, 'sys');
    const b = await login(other, 'osys');
    const ra = await api('post', '/rooms', a, fx.auth).send({ name: 'games' });
    const rb = await api('post', '/rooms', b, other).send({ name: 'games' });
    expect(ra.status).toBe(201);
    expect(rb.status).toBe(201);
    expect(ra.body.id).not.toBe(rb.body.id);
    expect(rb.body.board).toBe('other');
    expect((await api('post', '/rooms', a, fx.auth).send({ name: 'Games' })).status).toBe(409);
    expect((await api('post', '/rooms/games/join', a, fx.auth)).body.id).toBe(ra.body.id);
    expect((await api('post', '/rooms/games/join', b, other)).body.id).toBe(rb.body.id);
    // A board's rooms are closed to outsiders until they join that board.
    expect((await api('post', `/rooms/${rb.body.id}/join`, a, fx.auth)).body.error).toBe('not_member');
    expect((await api('post', '/servers/other/join', a, fx.auth)).status).toBe(200);
    expect((await api('post', `/rooms/${encodeURIComponent('other/games')}/join`, a, fx.auth)).body.id).toBe(rb.body.id);
  });

  it('a non-admin sysop may not create a room on a foreign board', async () => {
    const a = await login(fx.auth, 'sys');
    const r = await api('post', '/rooms', a, fx.auth).send({ name: 'raid', board: 'other' });
    expect(r.status).toBe(403);
  });

  it('a global admin creates and deletes a room on another board', async () => {
    const tok = (await request(fx.app).post('/chat/v1/accounts/register').send({ handle: 'Root', password: 'correct horse' })).body.token as string;
    const acct = `Account ${tok}`;
    const sid = (await request(fx.app).post('/chat/v1/sessions').set('Authorization', acct).send({})).body.sid as string;
    const made = await api('post', '/rooms', sid, acct).send({ name: 'news', board: 'other' });
    expect(made.status).toBe(201);
    expect(made.body.board).toBe('other');
    expect((await api('delete', `/rooms/${made.body.id}`, sid, acct)).status).toBe(200);
  });
});
