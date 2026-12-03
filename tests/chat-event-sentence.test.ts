/** Parity row 31: events.txt carries the hub's one sentence per room event as its last column. */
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
const call = (method: 'get' | 'post' | 'put', path: string, sid: string) => request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);

it('joined, topic, kicked and left come with the sentence every client prints', async () => {
  const owner = await login('sys', true);
  const id = (await call('post', '/rooms', owner).send({ name: 'lobby' })).body.id as string;
  await call('post', `/rooms/${id}/join`, owner);
  const bob = await login('bob', false);
  await call('post', `/rooms/${id}/join`, bob);
  await call('put', `/rooms/${id}/topic`, owner).send({ topic: 'amiga' });
  expect((await call('post', `/rooms/${id}/kick`, owner).send({ user: 'bob@uprough', reason: 'spam' })).status).toBe(200);
  const rows = (await call('get', '/events.txt?since=0&wait=0', owner)).text.split('\r\n').map((l) => l.split('|'));
  const said = (type: string) => rows.filter((c) => c[1] === type).map((c) => c[11]);
  expect(said('joined')).toContain('bob joined the room');
  expect(said('topic')).toEqual(['sys set the topic: amiga']);
  expect(said('kicked')).toEqual(['bob was kicked by sys: spam']);
  expect(rows.filter((c) => c[1] === 'message').every((c) => c[11] === '')).toBe(true);
});
