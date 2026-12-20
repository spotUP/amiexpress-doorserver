/** Roles: a sysop manages their board's roles; a plain user cannot. */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import Database from 'better-sqlite3';
import { createBoard } from '../src/achievements/boards';
import { _stopChatSweepersForTests } from '../src/chat/sessions';
// scrypt (~100 ms per hash) dominates; under machine load a test of several hashes passes 5 s.
jest.setTimeout(30_000);

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string, sysop: boolean): Promise<string> {
  return (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle, sysop })).body.sid as string;
}
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, sid: string) => request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);

describe('chat roles', () => {
  it('refuses a plain user', async () => {
    const u = await login('bob', false);
    expect((await call('post', '/roles', u).send({ name: 'Mod', colorHex: '#ff0000', colorAnsi: 9 })).status).toBe(403);
  });

  it('sysop creates, lists, assigns and deletes a role', async () => {
    const s = await login('sys', true);
    const made = await call('post', '/roles', s).send({ name: 'Mod', colorHex: '#ff0000', colorAnsi: 9 });
    expect(made.status).toBe(201);
    const list = await call('get', '/roles', s);
    expect(JSON.stringify(list.body)).toContain('Mod');
    const asg = await call('put', '/roles/assignments/bob', s).send({ roleIds: [made.body.id] });
    expect(asg.status).toBe(200);
    expect((await call('delete', `/roles/${made.body.id}`, s)).status).toBe(200);
  });

  it('a role moderates only in channels of its own board (D6), whatever board the user is from', async () => {
    const db = new Database(fx.achievementsDbPath);
    let otherAuth: string;
    try { otherAuth = `Board ${createBoard(db, 'other', 'Other Board', null).key}`; } finally { db.close(); }

    const sys = await login('sys', true);
    const role = await call('post', '/roles', sys).send({ name: 'Mod', colorHex: '#ff0000', colorAnsi: 9, perms: { kick: true } });
    expect(role.status).toBe(201);
    expect((await call('put', '/roles/assignments/bob', sys).send({ roleIds: [role.body.id] })).status).toBe(200);
    const room = await call('post', '/rooms', sys).send({ name: 'lobby' });
    expect(room.status).toBe(201);

    const bob = await login('bob', false);
    const carol = await login('carol', false);
    const alice = (await request(fx.app).post('/chat/v1/sessions').set('Authorization', otherAuth).send({ handle: 'alice' })).body.sid as string;
    for (const sid of [bob, carol]) expect((await call('post', `/rooms/${room.body.id}/join`, sid)).status).toBe(200);
    expect((await request(fx.app).post('/chat/v1/servers/uprough/join').set('Authorization', otherAuth).set('X-Chat-Session', alice)).status).toBe(200);
    expect((await request(fx.app).post(`/chat/v1/rooms/${room.body.id}/join`).set('Authorization', otherAuth).set('X-Chat-Session', alice)).status).toBe(200);

    expect((await call('post', `/rooms/${room.body.id}/kick`, bob).send({ user: 'alice@OTHER' })).status).toBe(200);

    // The role stops at the board line: in the other board's channel bob is nobody.
    const theirs = (await request(fx.app).post('/chat/v1/rooms').set('Authorization', otherAuth).set('X-Chat-Session', alice).send({ name: 'theirs' })).body.id as string;
    for (const sid of [bob, carol]) {
      expect((await call('post', '/servers/other/join', sid)).status).toBe(200);
      expect((await call('post', `/rooms/${theirs}/join`, sid)).status).toBe(200);
    }
    expect((await call('post', `/rooms/${theirs}/kick`, bob).send({ user: 'carol@UPROUGH' })).status).toBe(403);
  });
});
