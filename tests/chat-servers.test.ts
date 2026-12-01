/** Web chat servers: users see only the boards they are in (Hub and own boards implicit, others joined). */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { createBoard } from '../src/achievements/boards';
import { _stopChatSweepersForTests } from '../src/chat/sessions';
jest.setTimeout(30_000);

let fx: AchievementsFixture;
let otherRoom: string;
beforeEach(() => {
  process.env.CHAT_GLOBAL_ADMINS = 'Root';
  fx = makeAchievementsFixture();
  const db = fx.openAchievements();
  try {
    createBoard(db, 'other', 'Other', null);
    otherRoom = 'room_other_test';
    db.prepare('INSERT INTO chat_rooms (id, name, name_key, owner_board, owner_user, topic, visibility, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(otherRoom, 'amiga', 'amiga', 'other', 'system@OTHER', '', 'public', 'text', 1);
  } finally { db.close(); }
});
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); delete process.env.CHAT_GLOBAL_ADMINS; });

type S = { sid: string; auth: string };
const accountSid = async (handle: string): Promise<S> => {
  const tok = (await request(fx.app).post('/chat/v1/accounts/register').send({ handle, password: 'correct horse', email: `${handle.toLowerCase()}@example.com` })).body.token as string;
  const auth = `Account ${tok}`;
  return { sid: (await request(fx.app).post('/chat/v1/sessions').set('Authorization', auth).send({})).body.sid as string, auth };
};
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, s: S) =>
  request(fx.app)[method](`/chat/v1${path}`).set('Authorization', s.auth).set('X-Chat-Session', s.sid);
const boards = (body: { board: string }[]): string[] => body.map((b) => b.board);
const roomIds = async (s: S): Promise<string[]> => ((await call('get', '/rooms', s)).body as { id: string }[]).map((r) => r.id);

describe('chat servers', () => {
  it('defaults, public join, leave drops room memberships, rooms of other boards hidden', async () => {
    const alice = await accountSid('Alice');
    const mine = await call('get', '/servers', alice);
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual([expect.objectContaining({ board: 'doorserver', home: true, joinPolicy: 'public' })]);
    expect(boards((await call('get', '/servers/discover', alice)).body)).toEqual(expect.arrayContaining(['other', fx.boardId]));

    // A board session is in its own board by default.
    const guest = { sid: (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle: 'guest' })).body.sid as string, auth: fx.auth };
    expect(boards((await call('get', '/servers', guest)).body)).toEqual(['doorserver', fx.boardId]);
    expect(await roomIds(guest)).not.toContain(otherRoom);

    expect(await roomIds(alice)).not.toContain(otherRoom);
    const refused = await call('post', `/rooms/${otherRoom}/join`, alice);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('not_member');

    const joined = await call('post', '/servers/other/join', alice).send({});
    expect(joined.status).toBe(200);
    expect(joined.body).toMatchObject({ board: 'other', home: false });
    expect(await roomIds(alice)).toContain(otherRoom);
    expect((await call('post', `/rooms/${otherRoom}/join`, alice)).status).toBe(200);

    const left = await call('post', '/servers/other/leave', alice);
    expect(left.body).toEqual({ ok: true, leftRooms: [otherRoom] });
    expect(await roomIds(alice)).not.toContain(otherRoom);
    expect((await call('get', '/memberships.txt', alice)).text).not.toContain('amiga');
    expect((await call('post', '/servers/doorserver/leave', alice)).status).toBe(409);
  });

  it('an invite-only board refuses a join until the caller brings a code', async () => {
    const root = await accountSid('Root');
    const alice = await accountSid('Alice');
    expect((await call('put', '/servers/other/policy', alice).send({ joinPolicy: 'invite' })).status).toBe(403);
    expect((await call('put', '/servers/other/policy', root).send({ joinPolicy: 'invite' })).body.joinPolicy).toBe('invite');
    expect(boards((await call('get', '/servers/discover', alice)).body)).not.toContain('other');

    const refused = await call('post', '/servers/other/join', alice).send({});
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('invite_required');
    expect((await call('post', '/servers/other/invites', alice).send({})).status).toBe(403);
    const inv = await call('post', '/servers/other/invites', root).send({ maxUses: 1 });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ board: 'other', maxUses: 1, uses: 0, expiresAt: null });

    expect((await call('post', '/servers/other/join', alice).send({ invite: 'wrong' })).status).toBe(403);
    expect((await call('post', '/servers/other/join', alice).send({ invite: inv.body.code })).status).toBe(200);
    expect(boards((await call('get', '/servers', alice)).body)).toContain('other');
    expect((await call('get', '/servers/other/invites', root)).body[0]).toMatchObject({ code: inv.body.code, uses: 1 });
    expect((await call('delete', `/servers/other/invites/${inv.body.code}`, root)).status).toBe(200);
  });
});
