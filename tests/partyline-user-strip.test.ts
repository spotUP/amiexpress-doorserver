/**
 * Sysop 2026-12-02: "the user list in the sidebar should have inline actions too".
 * Hover (or the keyboard pick) on a sidebar user row shows an action strip at that row's right end; buttons the caller
 * may not use are hidden, More opens the rest of the user menu, and the Users menu drops the per-user rows it covers.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, resolveSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { createRoom } from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import { cellCh } from '../src/partyline/ui/cells';
import { newSide, SIDE_USER, PANE_SIDEBAR, FOCUS_SIDEBAR } from '../src/partyline/ui/model';
import { HIT_USTRIP, MENU_ITEMS } from '../src/partyline/ui/draw';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

type Inner = { userStripNow(): void; userActions(u: string): { strip: string[]; rest: string[]; all: string[] }; runLine(l: string): void; sideKey(k: number): boolean };

describe('Partyline sidebar user strip', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  const chat = loadChatConfig();
  const open = (sysop: boolean, cols: number): void => {
    fx = makeAchievementsFixture();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop, client: 'test' }).sid);
    const ctx = (): ReturnType<typeof resolveSession> => withAchievementsDb(fx.ach, (db) => resolveSession(db, chat, sid, fx.boardId));
    withAchievementsDb(fx.ach, (db) => createRoom(db, ctx(), { name: 'Lobby' }));
    const hello = { cols, rows: 25, mouse: true, charset: 'latin1' } as unknown as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: ctx().user, boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    screen.render(true);
    const a = newSide(SIDE_USER, false, 'alice'); a.id = 'alice@UPROUGH';
    screen.model.side = [a]; screen.model.sideSel = 0;
  };
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); jest.restoreAllMocks(); });
  const inner = (): Inner => screen as unknown as Inner;
  const hit = (): { top: number; left: number } | undefined => screen.drawState.hits.r.find((h) => h.id === HIT_USTRIP);
  const rowText = (row: number, cols: number): string => Array.from(screen.cells.back.slice(row * cols, row * cols + cols), (w) => String.fromCharCode(cellCh(w) || 32)).join('');
  const click = (row: number, col: number): void => {
    for (const e of ['M', 'm']) screen.input(Buffer.from(`\x1b[<0;${col + 1};${row + 1}${e}`, 'latin1'));
    screen.render(false);
  };
  const hover = (): void => { screen.model.sideHover = 0; screen.render(true); };

  it('the Users menu holds no per-user rows the strip covers; typed commands stay', () => {
    expect(MENU_ITEMS[1].join('\n')).not.toMatch(/whois|ignore|mute|kick|ban a user/i);
  });

  it('at 80 columns the strip is just More, and More lists every action', () => {
    open(true, 80);
    hover();
    const h = hit();
    expect(h).toBeDefined();
    expect(rowText(h!.top, 80)).toContain(' More ');
    click(h!.top, h!.left + 1);
    expect(screen.model.popup?.items).toEqual(expect.arrayContaining(['Send Message', 'Mute User', 'Ignore', 'Block', 'Kick User', 'Ban User']));
  });

  it('a wide sidebar shows Msg, Mute, Ignore buttons; a click runs the typed command', () => {
    open(true, 120);
    screen.model.maxPane = PANE_SIDEBAR;
    hover();
    const h = hit()!;
    const text = rowText(h.top, 120);
    expect(text).toContain(' Msg  Mute  Ignore ');
    const run = jest.spyOn(inner(), 'runLine').mockImplementation(() => undefined);
    click(h.top, h.left + text.slice(h.left).indexOf('Ignore'));
    expect(run).toHaveBeenCalledWith('/ignore alice@UPROUGH');
  });

  it('a plain user gets no Mute, Kick or Ban anywhere', () => {
    open(false, 120);
    const { all } = inner().userActions('alice@UPROUGH');
    expect(all).not.toEqual(expect.arrayContaining(['Mute User']));
    expect(all.filter((x) => /Kick|Ban|Mute/.test(x))).toEqual([]);
    expect(all).toEqual(expect.arrayContaining(['Send Message', 'Ignore', 'View Profile']));
  });

  it('keyboard: the picked row shows the strip, Enter opens the full list', () => {
    open(true, 80);
    screen.model.focus = FOCUS_SIDEBAR;
    screen.render(true);
    expect(hit()).toBeDefined();
    inner().sideKey(13);
    expect(screen.model.popup?.items).toEqual(expect.arrayContaining(['View Profile', 'Send Message', 'Whois', 'Kick User']));
  });
});
