/**
 * Offline push, hub side (sysop 2026-12-14: "Hub callback"): a DM or an @mention
 * for a user with no chat session is POSTed, signed, to the user's board notify
 * URL; a user with a live session gets nothing (their client shows it).
 */
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, resolveSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import type { ChatCtx } from '../src/chat/sessions';
import { createRoom, joinRoom, postDm, postMessage } from '../src/chat/store';
import { setBoardNotifyUrl, setPushFetchForTests, signPushBody } from '../src/chat/push-callback';
import { makeAchievementsFixture } from './achievements/helpers';
import type Database from 'better-sqlite3';

const fx = makeAchievementsFixture();
const chat = loadChatConfig();
const calls: { url: string; body: string; sig: string }[] = [];
const peek = <T>(sid: string, fn: (db: Database.Database, ctx: ChatCtx) => T): T =>
  withAchievementsDb(fx.ach, (db) => fn(db, resolveSession(db, chat, sid, fx.boardId)));
const open = (handle: string) => withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle, sysop: false, client: 'test' }));
const endSession = (sid: string) => withAchievementsDb(fx.ach, (db) => db.prepare('DELETE FROM chat_sessions WHERE sid = ?').run(sid));

beforeAll(() => {
  withAchievementsDb(fx.ach, (db) => {
    setBoardNotifyUrl(db, fx.boardId, 'http://board.test/api/chat/hub-push');
    db.prepare("UPDATE boards SET plp_key = 'k' WHERE id = ?").run(fx.boardId);
  });
  setPushFetchForTests(async (url, init) => { calls.push({ url, body: init.body, sig: init.headers['X-Hub-Signature'] }); });
});
beforeEach(() => { calls.length = 0; });
afterAll(() => { setPushFetchForTests(null); _stopChatSweepersForTests(); fx.cleanup?.(); });

test('a DM to an offline user calls the board back, signed with plp_key; online gets none', () => {
  const spot = open('spot').sid;
  const reg = open('regress');
  const room = peek(spot, (db, ctx) => createRoom(db, ctx, { name: 'pushroom' }).id);
  peek(reg.sid, (db, ctx) => joinRoom(db, ctx, room));
  const regressUser = peek(reg.sid, (_db, ctx) => ctx.user);

  peek(spot, (db, ctx) => postDm(db, ctx, regressUser, { content: 'online hi', clientId: 'c1' }));
  expect(calls).toHaveLength(0);

  endSession(reg.sid);
  peek(spot, (db, ctx) => postDm(db, ctx, regressUser, { content: 'offline hi', clientId: 'c2' }));
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('http://board.test/api/chat/hub-push');
  expect(JSON.parse(calls[0].body)).toMatchObject({ kind: 'dm', user: 'regress', text: 'offline hi', room: null });
  expect(calls[0].sig).toBe(signPushBody('k', calls[0].body));
});

test('an @mention of an offline room member calls back; an online member does not', () => {
  const spot = open('spot3').sid;
  const on = open('online1');
  const off = open('offline1');
  const room = peek(spot, (db, ctx) => createRoom(db, ctx, { name: 'mentions' }).id);
  peek(spot, (db, ctx) => joinRoom(db, ctx, room));
  peek(on.sid, (db, ctx) => joinRoom(db, ctx, room));
  peek(off.sid, (db, ctx) => joinRoom(db, ctx, room));
  endSession(off.sid);
  peek(spot, (db, ctx) => postMessage(db, ctx, room, { content: 'hey @online1 and @offline1', clientId: 'm1' }));
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0].body)).toMatchObject({ kind: 'mention', user: 'offline1', room: 'mentions' });
});
