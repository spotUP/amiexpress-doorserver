/**
 * POST /rooms/:id/command: the hub's one slash-command parser (partyline/commands.ts)
 * for web and native, so every client means the same thing by the same line.
 */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string, sysop = false): Promise<string> {
  const r = await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle, sysop });
  expect(r.status).toBe(201);
  return r.body.sid as string;
}
const post = (path: string, sid: string, body: object) => request(fx.app).post(`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid).send(body);
const cmd = async (sid: string, room: string, line: string, refs: object[] = []) => (await post(`/rooms/${room || '-'}/command`, sid, { line, refs })).body as { lines: string[]; actions: string[]; room: string };

describe('hub slash command route', () => {
  it('runs the hub meaning of a line and reports the client actions', async () => {
    const sid = await login('sysop', true);
    const made = await cmd(sid, '-', '/create #ideas');
    expect(made.actions).toEqual([`room ${made.room}`]);
    expect(made.lines.join('\n')).toMatch(/ideas/);
    const room = made.room;
    expect((await cmd(sid, room, '/topic Hello all')).lines).toEqual([]);
    const rooms = await request(fx.app).get('/chat/v1/rooms').set('Authorization', fx.auth).set('X-Chat-Session', sid);
    expect(JSON.stringify(rooms.body)).toMatch(/Hello all/);
    expect((await cmd(sid, room, '/bogus')).lines).toEqual(['Unknown command. Type /help for help.']);
    expect((await cmd(sid, room, '/quit')).actions).toEqual(['quit']);
    expect((await cmd(sid, room, '/clear')).actions).toEqual(['clear']);
    expect((await cmd(sid, room, '/settings')).actions).toEqual(['settings']);
    expect((await cmd(sid, room, '/help')).lines.length).toBeGreaterThan(40);
    // /delete removes the channel in the hub (the hub meaning wins over web's old message delete)
    const del = await cmd(sid, room, '/delete #ideas');
    expect(del.actions).toEqual(['clear', 'room']);
    expect(del.room).toBe('');
  });

  it('numbers the client refs so /edit and /deletemsg default to my last line', async () => {
    const sid = await login('alice');
    const lobby = (await cmd(sid, '-', '/create #talk')).room;
    const sent = await post(`/rooms/${lobby}/messages`, sid, { content: 'first', clientId: 'c1' });
    const id = sent.body.id as string;
    expect(id).toBeTruthy();
    const before = await request(fx.app).get(`/chat/v1/rooms/${lobby}/history.txt`).set('Authorization', fx.auth).set('X-Chat-Session', sid);
    const user = /\|(alice[^|]*)\|/i.exec(before.text)?.[1];
    expect(user).toBeTruthy();
    expect((await cmd(sid, lobby, '/edit second', [{ id, user }])).lines).toEqual([]);
    const hist = await request(fx.app).get(`/chat/v1/rooms/${lobby}/history.txt`).set('Authorization', fx.auth).set('X-Chat-Session', sid);
    expect(hist.text).toMatch(/second/);
    expect((await cmd(sid, lobby, '/edit second')).lines.join()).not.toBe('');
    expect((await cmd(sid, lobby, '/edit 7 third', [{ id, user, n: 7 }])).lines).toEqual([]);
    const hist2 = await request(fx.app).get(`/chat/v1/rooms/${lobby}/history.txt`).set('Authorization', fx.auth).set('X-Chat-Session', sid);
    expect(hist2.text).toMatch(/third/);
    const joined = await post(`/rooms/${lobby}/join`, sid, {});
    expect(joined.body.invite).toBe('Join our Discord server (bridged to Partyline): https://discord.gg/7VGHTkbCGW');
    const txt = await post(`/rooms/${lobby}/command.txt`, sid, { line: '/quit' });
    expect(txt.text.split('\r\n')[1]).toBe('A|quit');
  });
});
