/** Board profiles: read by any session, edited by the board's sysop chat account or a global admin (sysop 2026-12-01). */
import request from 'supertest';
import { PNG } from 'pngjs';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { createBoard } from '../src/achievements/boards';
import { accountByHandle, linkAccount } from '../src/chat/accounts';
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

const accountSid = async (handle: string): Promise<{ sid: string; auth: string }> => {
  const tok = (await request(fx.app).post('/chat/v1/accounts/register').send({ handle, password: 'correct horse' })).body.token as string;
  const auth = `Account ${tok}`;
  return { sid: (await request(fx.app).post('/chat/v1/sessions').set('Authorization', auth).send({})).body.sid as string, auth };
};
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, s: { sid: string; auth: string }) =>
  request(fx.app)[method](`/chat/v1${path}`).set('Authorization', s.auth).set('X-Chat-Session', s.sid);

const png = (w: number, h: number): Buffer => {
  const p = new PNG({ width: w, height: h });
  p.data.fill(200);
  return PNG.sync.write(p);
};

describe('board profiles', () => {
  it('the board sysop account edits name, description and icon; every session reads the profile', async () => {
    const sys = await accountSid('Sysop');
    const db = fx.openAchievements();
    try { linkAccount(db, fx.boardId, 'Johan', accountByHandle(db, 'Sysop')!); } finally { db.close(); }
    // The board names its sysop (user slot 1) when it opens a session.
    const reader = (await request(fx.app).post('/chat/v1/sessions').set('Authorization', other).send({ handle: 'guest' })).body.sid as string;
    await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ bbs_user: 'Johan', board_sysop: 'Johan' });

    const put = await call('put', `/board-profiles/${fx.boardId}`, sys).send({ name: 'Up Rough HQ', description: 'Amiga scene board' });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ name: 'Up Rough HQ', description: 'Amiga scene board', canEdit: true });
    const icon = await call('put', `/board-profiles/${fx.boardId}/icon`, sys).set('Content-Type', 'image/png').send(png(300, 200));
    expect(icon.status).toBe(200);
    expect(icon.body.hasIcon).toBe(true);

    const list = await call('get', '/board-profiles', { sid: reader, auth: other });
    const mine = (list.body as { board: string; name: string; hasIcon: boolean; canEdit: boolean }[]).find((p) => p.board === fx.boardId);
    expect(mine).toMatchObject({ name: 'Up Rough HQ', hasIcon: true, canEdit: false });
    const img = await call('get', `/board-profiles/${fx.boardId}/icon.png`, { sid: reader, auth: other }).buffer(true);
    expect(img.status).toBe(200);
    const out = PNG.sync.read(img.body as Buffer);
    expect([out.width, out.height]).toEqual([128, 128]);
  });

  it('the board sysop account reads as sysop in members.txt and who.txt from a board-less /chat login', async () => {
    // sysop 2026-12-02: spot logged into /chat with his account (board '') and was listed under USERS.
    const sys = await accountSid('Sysop');
    const db = fx.openAchievements();
    try { linkAccount(db, fx.boardId, 'Johan', accountByHandle(db, 'Sysop')!); } finally { db.close(); }
    await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ bbs_user: 'Johan', board_sysop: 'Johan' });
    const plain = await accountSid('Plain');
    const room = (await call('post', '/rooms', sys).send({ name: 'lobby' })).body.id as string;
    await call('post', `/rooms/${room}/join`, sys);
    await call('post', `/rooms/${room}/join`, plain);
    const rows = (t: string): string[][] => t.split('\r\n').filter((l) => l !== '').slice(1).map((l) => l.split('|'));
    const members = rows((await call('get', `/rooms/${room}/members.txt`, plain)).text);
    expect(members.find((r) => r[0] === 'Sysop')?.[1]).toBe('1');
    expect(members.find((r) => r[0] === 'Plain')?.[1]).toBe('0');
    const who = rows((await call('get', '/who.txt', plain)).text);
    expect(who.find((r) => r[0] === 'Sysop')?.[2]).toBe('1');
  });

  it('a global admin edits any board, the hub board included', async () => {
    const root = await accountSid('Root');
    expect((await call('put', '/board-profiles/other', root).send({ name: 'Other Place' })).status).toBe(200);
    expect((await call('put', '/board-profiles/doorserver', root).send({ description: 'The hub' })).status).toBe(200);
  });

  it('anyone else gets 403', async () => {
    const nobody = await accountSid('Nobody');
    expect((await call('put', `/board-profiles/${fx.boardId}`, nobody).send({ name: 'Mine now' })).status).toBe(403);
    const guest = (await request(fx.app).post('/chat/v1/sessions').set('Authorization', other).send({ handle: 'guest' })).body.sid as string;
    expect((await call('put', `/board-profiles/${fx.boardId}/banner`, { sid: guest, auth: other }).set('Content-Type', 'image/png').send(png(32, 32))).status).toBe(403);
  });

  it('a non-picture or an overlong name is refused', async () => {
    const root = await accountSid('Root');
    const bad = await call('put', '/board-profiles/other/banner', root).set('Content-Type', 'image/png').send(Buffer.from('not a picture at all'));
    expect(bad.status).toBe(400);
    expect((await call('put', '/board-profiles/other', root).send({ name: 'x'.repeat(40) })).status).toBe(400);
  });
});
