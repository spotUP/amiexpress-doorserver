/**
 * The hub's own chat screen (the default Partyline engine) tells the board's other callers when the
 * sysop switches the Discord mirror, in the words livechat-host.ts and the board bridge use. Before
 * this only the PARTYLINE_ENGINE=livechat engine announced it; the switcher alone saw the /discord reply.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { createRoom, joinRoom } from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('hub screen /discord on|off announcement', () => {
  let fx: AchievementsFixture;
  let sysop: HubScreen;
  let caller: HubScreen;
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const chat = loadChatConfig();
    const hello = { cols: 80, rows: 25, mouse: true } as ScreenInfo['hello'];
    const open = (handle: string, isSysop: boolean): HubScreen => {
      const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle, sysop: isSysop, client: 'test' }).sid);
      return chatScreen(fx.ach, chat)({ sid, user: handle, boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined, sound: () => undefined }) as HubScreen;
    };
    sysop = open('sysop', true);
    caller = open('bob', false);
    const r = sysop.tryRun(true, (db, ctx) => createRoom(db, ctx, { name: 'lobby' })) as unknown as { id?: string; room?: { id: string } };
    const id = r.id ?? r.room?.id ?? '';
    sysop.joinRoom(id);
    caller.tryRun(true, (db, ctx) => joinRoom(db, ctx, id));
    caller.joinRoom(id);
    sysop.take(); caller.take();
  });
  afterEach(() => { sysop.close(); caller.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const typed = (s: HubScreen, text: string): void => { s.model.input = text; s.model.inputCur = text.length; s.input(Buffer.from('\r', 'latin1')); };
  const lines = (s: HubScreen): string[] => s.model.lines.map((l) => l.head + l.text);
  const board = (): string => fx.boardId.toUpperCase();

  it('a room caller is told OFF then ON; the sysop sees only the /discord reply', () => {
    typed(sysop, '/discord off');
    caller.take(); sysop.take();
    expect(lines(caller)).toContain(`Discord mirror switched OFF for ${board()}.`);
    expect(lines(sysop)).toContain('Discord mirror is OFF for this board.');
    expect(lines(sysop).some((l) => l.startsWith('Discord mirror switched'))).toBe(false);

    typed(sysop, '/discord on');
    caller.take();
    expect(lines(caller)).toContain(`Discord mirror switched ON for ${board()}.`);
  });

  it('a /discord that changes nothing announces nothing', () => {
    typed(sysop, '/discord off');
    caller.take();
    const before = lines(caller).length;
    typed(sysop, '/discord off');
    caller.take();
    expect(lines(caller).length).toBe(before);
  });
});
