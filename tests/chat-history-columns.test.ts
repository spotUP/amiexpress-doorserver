/**
 * HISTORY rows end with appended columns old readers ignore: `edited` (epoch
 * second of the last edit, 0 = never) and `reactions` (`emoji:count:mine`
 * items joined by `,`). Driven through the real HTTP routes.
 */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';
import { CHAT_TEXT_FORMATS } from '../contract/chat-types';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string): Promise<string> {
  return (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle, sysop: false })).body.sid as string;
}
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, sid: string) =>
  request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);
const rows = (text: string): string[][] => text.split('\r\n').filter((l) => l !== '').slice(1).map((l) => l.split('|'));

describe('history appended columns', () => {
  it('carries edited and reactions per row, per caller, and old positions stay put', async () => {
    const a = await login('alice');
    const b = await login('bob');
    const id = (await call('post', '/rooms', a).send({ name: 'lobby' })).body.id as string;
    await call('post', `/rooms/${id}/join`, a);
    await call('post', `/rooms/${id}/join`, b);
    const m1 = (await call('post', `/rooms/${id}/messages`, a).send({ content: 'one', clientId: 'c1' })).body.id as string;
    await call('post', `/rooms/${id}/messages`, a).send({ content: 'two', clientId: 'c2' });
    await call('put', `/messages/${m1}`, a).send({ content: 'one!' });
    await call('post', `/messages/${m1}/react`, a).send({ emoji: 'x' });
    await call('post', `/messages/${m1}/react`, b).send({ emoji: 'x' });
    await call('post', `/messages/${m1}/react`, b).send({ emoji: 'y' });

    const width = CHAT_TEXT_FORMATS.HISTORY.length;
    const forA = rows((await call('get', `/rooms/${id}/history.txt`, a)).text);
    expect(forA[0]).toHaveLength(width);
    expect(forA[0][7]).toBe('one!');
    expect(Number(forA[0][9])).toBeGreaterThan(0);
    expect(forA[0][10]).toBe('x:2:1,y:1:0');
    expect(forA[1].slice(9)).toEqual(['0', '']);
    const forB = rows((await call('get', `/rooms/${id}/history.txt`, b)).text);
    expect(forB[0][10]).toBe('x:2:1,y:1:1');
  });

  it('DM rows keep the width with empty extras', async () => {
    const a = await login('alice');
    const b = await login('bob');
    await call('post', '/dm/bob@' + fx.boardId, a).send({ content: 'hi', clientId: 'd1' });
    const tid = ((await call('get', '/dm.txt', b)).text.split('\r\n')[1] ?? '').split('|')[0];
    const h = rows((await call('get', `/dm/${tid}/history.txt`, b)).text);
    expect(h[0]).toHaveLength(CHAT_TEXT_FORMATS.HISTORY.length);
    expect(h[0].slice(9)).toEqual(['0', '']);
  });
});
