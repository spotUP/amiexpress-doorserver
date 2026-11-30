/**
 * DELETE /chat/v1/rooms/:id is the room delete route the web uses: only the room owner,
 * the sysop of the owning board or the hub admin may delete; anyone else gets 403
 * `forbidden` and the room stays. A delete hands `room_deleted` (room id, deleter, room
 * name as text) to the members' event feed.
 */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string, sysop: boolean): Promise<string> {
  return (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle, sysop })).body.sid as string;
}
const call = (method: 'get' | 'post' | 'delete', path: string, sid: string) =>
  request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);

async function deletedRows(sid: string): Promise<string[][]> {
  const r = await call('get', '/events.txt?since=0&wait=0', sid);
  expect(r.status).toBe(200);
  return r.text.split('\r\n').filter((l) => l !== '').slice(1).map((l) => l.split('|')).filter((c) => c[1] === 'room_deleted');
}

describe('room delete route', () => {
  it('refuses a plain member, lets the owner delete and tells the members', async () => {
    const alice = await login('alice', false);
    const bob = await login('bob', false);
    const room = await call('post', '/rooms', alice).send({ name: 'doomed' });
    expect(room.status).toBe(201);
    const id = room.body.id as string;
    expect((await call('post', `/rooms/${id}/join`, bob)).status).toBe(200);

    const refused = await call('delete', `/rooms/${id}`, bob);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('forbidden');
    expect(await deletedRows(bob)).toHaveLength(0);

    expect((await call('delete', `/rooms/${id}`, alice)).status).toBe(200);
    const rows = await deletedRows(bob);
    expect(rows).toHaveLength(1);
    // seq|type|room|user|ref|at|roleColor|text|replyTo
    expect(rows[0][2]).toBe(id);
    expect(rows[0][3]).toBe('alice@UPROUGH');
    expect(rows[0][7]).toBe('doomed');
  });

  it('lets the sysop of the owning board delete a room someone else owns', async () => {
    const alice = await login('alice', false);
    const sys = await login('sys', true);
    const id = (await call('post', '/rooms', alice).send({ name: 'boardroom' })).body.id as string;
    expect((await call('delete', `/rooms/${id}`, sys)).status).toBe(200);
  });
});
