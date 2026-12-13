// Partyline /topic, /invite refusal text and /search <query>: LIVECHAT parity (lane A, 2026-12-13).
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { ensureDefaultRoom, postMessage } from '../src/chat/store';
import { Cells, cellCh } from '../src/partyline/ui/cells';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('Partyline lane A: topic/invite refusals and /search <query>', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello: { cols: 80, rows: 25 } as ScreenInfo['hello'], markDirty: () => {}, quit: () => {} }) as HubScreen;
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });
  const type = (line: string): void => { screen.input(Buffer.from(`${line}\r`, 'latin1')); screen.take(); };
  const has = (t: string): boolean => screen.model.lines.some((l) => l.text === t);

  it('a board sysop refused /topic and /invite in the hub lobby sees LIVECHAT\'s refusal, not "Not allowed."', () => {
    const lobby = screen.run(true, (db) => ensureDefaultRoom(db));
    type('/join lobby');
    expect(screen.roomId).toBe(lobby); // owned by the hub board, so the D6 rule refuses this board's sysop
    type('/topic new lobby topic');
    expect(has('Only a room operator or the sysop can set the topic')).toBe(true);
    type('/invite @alice@UPROUGH');
    expect(has('Only moderators can invite')).toBe(true);
    expect(has('Not allowed.')).toBe(false);
  });

  it('/search <query> runs the query, and a message with a newline stays on one row', () => {
    const room = screen.roomId;
    screen.run(true, (db, ctx) => { postMessage(db, ctx, room, { content: 'Here it is:\nHELLO.TXT (5 B)', clientId: 'a' }); });
    type('/search hello');
    expect(screen.over.search).toBe(true);
    expect(screen.over.searchQ).toBe('hello');
    expect(screen.over.searchRows.length).toBeGreaterThanOrEqual(1);
    const row = screen.over.searchRows.find((r) => r.includes('HELLO.TXT')) ?? '';
    const c = new Cells(80, 3);
    c.text(1, 0, row, 78);
    expect(Array.from({ length: 78 }, (_, k) => cellCh(c.back[80 + k]))).not.toContain(0x0a);
  });

  it('a control code written to a cell shows as a space, so no raw LF reaches the wire', () => {
    const c = new Cells(20, 2);
    c.text(0, 0, 'a\nb', 3);
    const codes = Array.from({ length: 3 }, (_, k) => cellCh(c.back[k]));
    expect(codes).toEqual([0x61, 0x20, 0x62]);
  });
});
