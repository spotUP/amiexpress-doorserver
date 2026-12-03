/** Parity rows 29 and 31-tail: the hub applies the ignore list to events.txt and words BBS activity lines once. */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';
import { bbsSentence, eventSentence } from '../src/chat/event-text';

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });

async function login(handle: string): Promise<string> {
  return (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle })).body.sid as string;
}
const call = (method: 'get' | 'post' | 'delete', path: string, sid: string) => request(fx.app)[method](`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);

it('row 29: an ignored user\'s room lines leave events.txt for the caller only, and come back on unignore', async () => {
  const ann = await login('ann');
  const id = (await call('post', '/rooms', ann).send({ name: 'mutes' })).body.id as string;
  await call('post', `/rooms/${id}/join`, ann);
  const bob = await login('bob');
  await call('post', `/rooms/${id}/join`, bob);
  expect((await call('post', '/ignores', ann).send({ user: 'bob@uprough' })).status).toBe(201);
  await call('post', `/rooms/${id}/messages`, bob).send({ content: 'hidden line', clientId: 'c1' });
  const said = async (sid: string) => (await call('get', '/events.txt?since=0&wait=0', sid)).text.split('\r\n').filter((l) => l.split('|')[1] === 'message').map((l) => l.split('|')[7]);
  expect(await said(ann)).toEqual([]);
  expect(await said(bob)).toEqual(['hidden line']);
  await call('delete', `/ignores/${encodeURIComponent('bob@uprough')}`, ann);
  expect(await said(ann)).toEqual(['hidden line']);
});

it('row 31-tail: BBS lines read as native pl_bbs_line prints them (tests/test_parse.c, without SGR)', () => {
  const b = (user: string, node: string, type: string, data: string) => eventSentence({ type: 'bbs', ref: type, user, label: node, text: data }, user, '');
  expect(b('ann', '1', 'user_login', 'location=Leeds%2C+UK')).toBe('* ann logged in from Leeds, UK (Node 1)');
  expect(b('ann', '1', 'user_login', '')).toBe('* ann logged in from Unknown (Node 1)');
  expect(b('ann', '2', 'user_logout', 'duration=125')).toBe('* ann logged out after 2m 5s (Node 2)');
  expect(b('bob', '3', 'upload', 'fileName=demo.lha&fileSize=2048&conferenceName=Amiga')).toBe('* bob uploaded demo.lha (2.0KB) to Amiga');
  expect(b('bob', '3', 'download', 'fileName=x.txt')).toBe('* bob downloaded x.txt');
  expect(b('bob', '3', 'door_activity', 'action=entered&doorName=Tetris')).toBe('* bob entered door Tetris');
  expect(b('bob', '3', 'custom_door_event', 'doorName=Tet&eventType=score&message=9000&isPersonalBest=true')).toBe('[Tet] bob: 9000 [NEW PB!]');
  expect(b('bob', '3', 'custom_door_event', 'doorName=Chess&eventType=match_result&message=won')).toBe('[Chess] bob won');
  expect(b('bob', '3', 'custom_door_event', 'doorName=Chess&eventType=remove_piece')).toBe('[Chess] bob: No message');
  expect(b('sys', '0', 'system_notice', 'message=Update+in+5+minutes')).toBe('*** Update in 5 minutes ***');
  expect(b('bob', '3', 'weird', '')).toBe('* Unknown event: weird');
  expect([b('sys', '0', 'system_notice', ''), b('Guest', '1', 'user_login', ''), bbsSentence('command', 'bob', '3', 'command=J')]).toEqual(['', '', '']);
});
