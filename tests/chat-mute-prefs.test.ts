/**
 * Web chat mutes (sysop 2026-12-01): stored on the chat account, validated at the hub,
 * and merged into the prefs blob so the door's own keys survive.
 */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string): Promise<string> {
  const r = await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle });
  expect(r.status).toBe(201);
  return r.body.sid as string;
}
const api = (method: 'get' | 'put', path: string, sid: string) => request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);

describe('mute prefs', () => {
  it('round-trips per account and refuses bad input', async () => {
    const a = await login('alice');
    const b = await login('bob');
    expect((await api('get', '/prefs/mutes', a)).body).toEqual({ mutedBoards: [], mutedRooms: [], hideMuted: false });
    const put = await api('put', '/prefs/mutes', a).send({ mutedBoards: ['FRIEND', 'FRIEND'], mutedRooms: ['room1'], hideMuted: true });
    expect(put.status).toBe(200);
    expect((await api('get', '/prefs/mutes', a)).body).toEqual({ mutedBoards: ['FRIEND'], mutedRooms: ['room1'], hideMuted: true });
    expect((await api('get', '/prefs/mutes', b)).body.mutedBoards).toEqual([]);
    for (const bad of [
      { mutedBoards: 'FRIEND', mutedRooms: [], hideMuted: false },
      { mutedBoards: [1], mutedRooms: [], hideMuted: false },
      { mutedBoards: [], mutedRooms: Array.from({ length: 151 }, (_, i) => `r${i}`), hideMuted: false },
      { mutedBoards: ['x'.repeat(41)], mutedRooms: [], hideMuted: false },
      { mutedBoards: [], mutedRooms: [], hideMuted: 'yes' },
    ]) expect((await api('put', '/prefs/mutes', a).send(bad)).status).toBe(400);
    expect((await api('get', '/prefs/mutes', a)).body.mutedRooms).toEqual(['room1']);
  });
});
