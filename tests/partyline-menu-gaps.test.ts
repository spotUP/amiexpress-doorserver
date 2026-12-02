/**
 * LIVECHAT menu-bar.ts / context-menus.ts / voice-channel-ux.ts on the Partyline hub screen: the five menus with
 * their command rows, the `r` render-mode key, the View rows, the stream menu, and the user menu's Un- labels.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import * as store from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import { FOCUS_SIDEBAR, SIDE_USER, newSide } from '../src/partyline/ui/model';
import { MENU_COMMAND, MENU_ITEMS, MENU_LABELS, checkRow, commandLabel, menuItems } from '../src/partyline/ui/draw';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

type Inner = { menuAction(l: string): void; runLine(l: string): void; sideMenu(r: number, c: number): void; av: { call: string } };

describe('hub screen: LIVECHAT menus, render mode and context menus', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: true } as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    const r = screen.tryRun(true, (db, ctx) => store.createRoom(db, ctx, { name: 'lobby' })) as unknown as { id?: string; room?: { id: string } };
    screen.joinRoom(r.id ?? r.room?.id ?? '');
    screen.render(true);
  });
  afterEach(() => { jest.restoreAllMocks(); screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const inner = (): Inner => screen as unknown as Inner;
  const send = (s: string): void => { screen.input(Buffer.from(s, 'latin1')); screen.render(false); };
  const last = (): string => screen.model.lines[screen.model.lines.length - 1].text;

  it('has LIVECHAT five menus plus Voice; Users holds /who, Voice holds every call setting', () => {
    expect(MENU_LABELS).toEqual(['Chat', 'Users', 'Message', 'Media', 'View', 'Voice']);
    expect(MENU_ITEMS[1]).toContain(commandLabel('List users in channel'));
    expect(MENU_ITEMS[1]).not.toContain('---');
    const voice = ['Mute Microphone', 'Deafen', 'Camera (Web Browser Only)', 'Leave Call', 'Cycle Render Mode (r)', 'Video Focus / Grid', ...['mic', 'voice'].map((n) => [...MENU_COMMAND].find(([, c]) => c === n)![0])];
    expect([...MENU_COMMAND.values()]).not.toEqual(expect.arrayContaining(['deafen'])); // one Deafen row, not a deafen/undeafen pair
    expect([...MENU_COMMAND.values()]).not.toContain('undeafen');
    expect(MENU_ITEMS[5]).toEqual(expect.arrayContaining(voice));
    for (const r of voice) expect(MENU_ITEMS.filter((it) => it.includes(r))).toHaveLength(1); // each row lives once
    for (const m of [0, 2, 3, 4]) expect(MENU_ITEMS[m]).toContain('---');
  });

  it('View offers Modern / Retro Chat View on the web /chat page only, and the row sends chat-view to the board', () => {
    expect(screen.model.chatView).toBe(false); // the board's door list or telnet: no view to switch to
    expect(menuItems(4, false)).not.toContain('Modern Chat View');
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'amy', sysop: false, client: 'test' }).sid);
    const ctrl = jest.fn();
    const hello = { cols: 80, rows: 25, mouse: true, chatOnly: true, conn: 'web' } as ScreenInfo['hello'];
    const web = chatScreen(fx.ach, chat)({ sid, user: 'amy', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined, ctrl }) as HubScreen;
    try {
      expect(web.model.chatView).toBe(true);
      expect(menuItems(4, true)).toEqual(expect.arrayContaining(['Modern Chat View', 'Retro Chat View']));
      (web as unknown as Inner).menuAction('Retro Chat View');
      expect(ctrl).toHaveBeenCalledWith('chat-view retro');
    } finally { web.close(); }
  });

  it('a command row runs a no-argument command and Up/Down skip separators', () => {
    const run = jest.spyOn(inner(), 'runLine');
    inner().menuAction(commandLabel('List users in channel'));
    expect(MENU_COMMAND.get(commandLabel('List users in channel'))).toBe('who');
    expect(run).toHaveBeenCalledWith('/who');
    send('\t'); send('\t'); // menu focus from the input, as lane1 does
    for (let i = 0; i < 4; i++) send('\x1b[C');
    expect(screen.model.menu).toBe(4);
    for (let i = 0; i < 30; i++) { send('\x1b[B'); expect(MENU_ITEMS[screen.model.menu][screen.model.menuSel]).not.toBe('---'); }
  });

  it('r cycles the render mode only in voice and outside the input; the View rows print LIVECHAT messages', () => {
    screen.model.focus = FOCUS_SIDEBAR;
    inner().menuAction('Cycle Render Mode (r)');
    expect(last()).toBe('Render mode applies to the webcam stream — join a voice channel first.');
    inner().av.call = 'room1';
    send('r'); // from LIVECHAT's DEFAULT_RENDER_MODE, color
    expect(last()).toBe('Video render mode: halfblock');
    inner().menuAction('Cycle Render Mode (r)');
    expect(last()).toBe('Video render mode: braille');
    inner().menuAction('Video Focus / Grid');
    expect(last()).toBe('Video grid not active — join a voice channel and enable video.');
    inner().av.call = '';
  });

  it('the Voice menu shows only in a call: header, Right/Left, click; leaving voice closes it (sysop 2026-12-02)', () => {
    const menus = (): number => screen.drawState.hits.r.filter((h) => h.id === 1).length; // HIT_MENU labels on the bar
    expect(menus()).toBe(5);
    send('\t'); send('\t');
    for (let i = 0; i < 5; i++) send('\x1b[C');
    expect(screen.model.menu).toBe(0); // Right from View wraps to Chat: no hidden sixth menu
    send('\x1b');
    inner().av.call = 'room1'; screen.render(false); // joins voice
    expect(menus()).toBe(6);
    send('\t'); send('\t');
    for (let i = 0; i < 5; i++) send('\x1b[C');
    expect(screen.model.menu).toBe(5);
    send('\r'); expect(last()).toBe('Microphone muted'); // first Voice row: Mute Microphone (Discord order)
    send('\t'); send('\t'); send('\x1b[D'); expect(screen.model.menu).toBe(5); // Left from Chat reaches Voice
    inner().av.call = ''; screen.render(false); // leaves voice with the menu open
    expect(screen.model.menu).toBe(-1);
    expect(menus()).toBe(5);
  });

  it('on/off rows are one checkbox row showing live state; picking one flips it (sysop 2026-12-02)', () => {
    const checked = (r: string): boolean | undefined => (screen as unknown as { menuChecked(l: string): boolean | undefined }).menuChecked(r);
    const shown = (): string => { const o = screen.render(true); return Buffer.isBuffer(o) ? o.toString('latin1') : JSON.stringify(o); };
    expect(checkRow('Toggle Sidebar (F2)', true)).toBe('[X] Sidebar (F2)');
    expect(checkRow('Deafen', false)).toBe('[ ] Deafen');
    send('\t'); send('\t'); for (let i = 0; i < 4; i++) send('\x1b[C'); // View
    expect(shown()).toContain('[X] Sidebar (F2)');
    const ts = MENU_ITEMS[4].find((r) => MENU_COMMAND.get(r) === 'timestamps')!;
    const was = checked(ts)!;
    expect(shown()).toContain(checkRow(ts, was));
    inner().menuAction(ts);
    expect(checked(ts)).toBe(!was);
    expect(checked('Deafen')).toBe(false);
    inner().menuAction('Deafen'); expect(last()).toBe('Deafened - cannot hear others'); expect(checked('Deafen')).toBe(true);
    inner().menuAction('Deafen'); expect(last()).toBe('Undeafened - can hear others'); expect(checked('Deafen')).toBe(false);
  });

  it('the stream menu has LIVECHAT items and View Profile opens the profile of the tile user', () => {
    const prof = jest.spyOn(screen as unknown as { profileOverlay(u: string): void }, 'profileOverlay').mockImplementation(() => undefined);
    screen.streamMenu('alice@UPROUGH', 3, 3);
    expect(screen.model.popup?.items).toEqual(['Focus (Fullscreen)', 'Hide Stream', 'Mute Audio', '---', 'View Profile', 'Send Message']);
    (screen as unknown as { popupPick(i: number): void }).popupPick(4);
    expect(prof).toHaveBeenCalledWith('alice@UPROUGH');
  });

  it('the user menu reads Unmute User / Unignore / Unblock once the action is applied', () => {
    screen.model.side = [newSide(SIDE_USER, false, 'alice')];
    screen.model.side[0].id = 'alice@UPROUGH';
    screen.model.sideSel = 0;
    inner().sideMenu(3, 3);
    expect(screen.model.popup?.items).toEqual(expect.arrayContaining(['Mute User', 'Ignore', 'Block']));
    expect(screen.model.popup?.items).not.toContain('Unignore');
    (screen.model as { popup: unknown }).popup = null;
    jest.spyOn(store, 'listIgnores').mockReturnValue([{ user: 'Alice@UPROUGH', at: 0 }] as ReturnType<typeof store.listIgnores>);
    jest.spyOn(store, 'requireNotMuted').mockImplementation(() => { throw new Error('muted'); });
    inner().sideMenu(3, 3);
    expect(screen.model.popup?.items).toEqual(expect.arrayContaining(['Unmute User', 'Unignore', 'Unblock']));
    const run = jest.spyOn(inner(), 'runLine');
    const s = screen as unknown as { popupPick(i: number): void };
    s.popupPick(screen.model.popup!.items.indexOf('Unignore'));
    expect(run).toHaveBeenCalledWith('/unignore alice@UPROUGH');
  });
});
