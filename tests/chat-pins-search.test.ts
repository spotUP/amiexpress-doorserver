/**
 * Pins carry when the pinned message was posted (messageAt), and search takes a
 * user filter (a bare handle matches on every board, handle@BOARD matches one).
 * The 68K LiveChat pins overlay prints "Sent: <date>" and its search overlay has
 * a username field, both 1:1 with the TS door. Driven through the real routes.
 */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string): Promise<string> {
  return (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle, sysop: true })).body.sid as string;
}
const call = (method: 'get' | 'post', path: string, sid: string) => request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);

describe('pins and search filters', () => {
  it('pins report the message time and search filters by user', async () => {
    const a = await login('alice');
    const b = await login('bob');
    const room = (await call('post', '/rooms', a).send({ name: 'lobby' })).body.id as string;
    expect((await call('post', `/rooms/${room}/join`, a).send({})).status).toBe(200);
    expect((await call('post', `/rooms/${room}/join`, b).send({})).status).toBe(200);
    const posted = await call('post', `/rooms/${room}/messages`, a).send({ content: 'hello amiga world', clientId: 'p1' });
    expect(posted.status).toBe(201);
    await call('post', `/rooms/${room}/messages`, b).send({ content: 'amiga forever', clientId: 'p2' });
    const mid = posted.body.id as string;

    expect((await call('post', `/rooms/${room}/pins`, a).send({ messageId: mid })).status).toBe(201);
    const pins = (await call('get', `/rooms/${room}/pins`, a)).body as { messageId: string; messageAt: number; at: number }[];
    expect(pins).toHaveLength(1);
    expect(pins[0].messageId).toBe(mid);
    expect(pins[0].messageAt).toBe(posted.body.at);

    const all = (await call('get', '/search?q=amiga', a)).body as { user: string }[];
    expect(all).toHaveLength(2);
    const bobs = (await call('get', '/search?q=amiga&user=BOB', a)).body as { user: string; content: string }[];
    expect(bobs.map((h) => h.content)).toEqual(['amiga forever']);
    const full = (await call('get', `/search?q=amiga&user=${encodeURIComponent(bobs[0].user)}`, a)).body as unknown[];
    expect(full).toHaveLength(1);
    expect((await call('get', '/search?q=amiga&user=carol', a)).body).toEqual([]);
    // The native client's text form runs the same parse: one row per hit, room|user|at|content.
    const txt = await call('get', `/search.txt?q=${encodeURIComponent('amiga from:bob')}`, a);
    const lines = String(txt.text).trim().split('\r\n');
    expect(lines[0]).toMatch(/^SEARCH\|\d+\|\d+\|1$/);
    expect(lines[1]).toMatch(/^#lobby\|bob@[^|]+\|\d{4}-\d\d-\d\d \d\d:\d\d\|amiga forever$/);
  });

  it('applies the typed from: in: has: before: after: filters for every client (parity row 32)', async () => {
    const a = await login('alice');
    const b = await login('bob');
    const lobby = (await call('post', '/rooms', a).send({ name: 'lobby' })).body.id as string;
    const demo = (await call('post', '/rooms', a).send({ name: 'demos' })).body.id as string;
    for (const r of [lobby, demo]) for (const s of [a, b]) await call('post', `/rooms/${r}/join`, s).send({});
    await call('post', `/rooms/${lobby}/messages`, a).send({ content: 'amiga link https://aminet.net', clientId: 'f1' });
    await call('post', `/rooms/${lobby}/messages`, b).send({ content: 'amiga pic.png', clientId: 'f2' });
    await call('post', `/rooms/${demo}/messages`, b).send({ content: 'amiga demo', clientId: 'f3' });
    const q = async (text: string): Promise<string[]> =>
      ((await call('get', `/search?q=${encodeURIComponent(text)}`, a)).body as { content: string }[]).map((h) => h.content).sort();
    expect(await q('amiga from:bob')).toEqual(['amiga demo', 'amiga pic.png']);
    expect(await q('amiga in:#demos')).toEqual(['amiga demo']);
    expect(await q('amiga has:link')).toEqual(['amiga link https://aminet.net']);
    expect(await q('amiga has:image from:@bob in:lobby')).toEqual(['amiga pic.png']);
    expect(await q('amiga before:2000-01-01')).toEqual([]);
    expect(await q('amiga after:2000-01-01')).toHaveLength(3);
    expect((await call('get', '/search?q=amiga%20in:nowhere', a)).status).toBe(404);
    expect((await call('get', '/search?q=from:bob', a)).status).toBe(400);
  });
});
