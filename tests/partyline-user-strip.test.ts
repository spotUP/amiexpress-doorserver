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
import { K_ENTER } from '../src/partyline/ui/keys';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

type Inner = { userStripNow(): void; userActions(u: string): { strip: string[]; rest: string[]; all: string[] }; runLine(l: string): void; sideKey(k: number): boolean };

describe('Partyline sidebar user strip', () => {
  let fx: AchievementsFixture | undefined;
  let screen: HubScreen | undefined;
  const chat = loadChatConfig();
  const open = (sysop: boolean, cols: number): HubScreen => {
    const f = makeAchievementsFixture(); fx = f;
    const sid = withAchievementsDb(f.ach, (db) => createSession(db, chat, f.boardId, { handle: 'bob', sysop, client: 'test' }).sid);
    const ctx = (): ReturnType<typeof resolveSession> => withAchievementsDb(f.ach, (db) => resolveSession(db, chat, sid, f.boardId));
    // carol owns the room: its owner may moderate it, so bob would not be a plain user in a room he made
    const owner = withAchievementsDb(f.ach, (db) => createSession(db, chat, f.boardId, { handle: 'carol', sysop: false, client: 'test' }).sid);
    withAchievementsDb(f.ach, (db) => createRoom(db, resolveSession(db, chat, owner, f.boardId), { name: 'Lobby' }));
    const hello = { cols, rows: 25, mouse: true, charset: 'latin1' } as unknown as ScreenInfo['hello'];
    const s = chatScreen(f.ach, chat)({ sid, user: ctx().user, boardId: f.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    screen = s;
    s.render(true);
    const a = newSide(SIDE_USER, false, 'alice'); a.id = 'alice@UPROUGH';
    s.model.side = [a]; s.model.sideSel = 0;
    return s;
  };
  afterEach(() => { screen?.close(); screen = undefined; _stopChatSweepersForTests(); fx?.cleanup(); fx = undefined; jest.restoreAllMocks(); });
  const scr = (): HubScreen => screen!;
  const inner = (): Inner => scr() as unknown as Inner;
  const hit = (): { top: number; left: number } | undefined => scr().drawState.hits.r.find((h) => h.id === HIT_USTRIP);
  const rowText = (row: number, cols: number): string => Array.from(scr().cells.back.slice(row * cols, row * cols + cols), (w) => String.fromCharCode(cellCh(w) || 32)).join('');
  const click = (row: number, col: number): void => {
    for (const e of ['M', 'm']) scr().input(Buffer.from(`\x1b[<0;${col + 1};${row + 1}${e}`, 'latin1'));
    scr().render(false);
  };
  const hover = (): void => { scr().model.sideHover = 0; scr().render(true); };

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
    expect(scr().model.popup?.items).toEqual(expect.arrayContaining(['Send Message', 'Mute User', 'Ignore', 'Block', 'Kick User', 'Ban User']));
  });

  it('a wide sidebar shows Msg, Mute, Ignore buttons; a click runs the typed command', () => {
    open(true, 120);
    scr().model.maxPane = PANE_SIDEBAR;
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
    scr().model.focus = FOCUS_SIDEBAR;
    scr().render(true);
    expect(hit()).toBeDefined();
    inner().sideKey(K_ENTER);
    expect(scr().model.popup?.items).toEqual(expect.arrayContaining(['View Profile', 'Send Message', 'Whois', 'Kick User']));
  });
});
