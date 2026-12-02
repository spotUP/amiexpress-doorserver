/**
 * Sysop 2026-12-02: a Partyline menu row whose command needs an argument opens a dialog (the prompt modal or a pick
 * list) instead of printing the command's usage line; the picture row is gone (pictures show in the log).
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import * as store from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import { SIDE_USER, newSide } from '../src/partyline/ui/model';
import { MODAL_MESSAGE, MODAL_NONE, MODAL_PROMPT } from '../src/partyline/ui/overlays';
import { MENU_COMMAND, MENU_ITEMS, HIT_VOICE } from '../src/partyline/ui/draw';
import { menuWidth } from '../src/partyline/ui/cells';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

type Inner = { menuAction(l: string): void; runLine(l: string): void; sideMenu(r: number, c: number): void; popupPick(i: number): void };

describe('hub screen: menu rows that need an argument open a dialog', () => {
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
  const row = (cmd: string): string => [...MENU_COMMAND].find(([, c]) => c === cmd)![0];
  const over = (): { modal: number; prompt: string } => (screen as unknown as { over: { modal: number; prompt: string } }).over;

  it.each(['topic', 'mode', 'me', 'customemoji'])('the %s row opens the prompt dialog, not a usage line', (cmd) => {
    const run = jest.spyOn(inner(), 'runLine');
    const lines = screen.model.lines.length;
    inner().menuAction(row(cmd));
    expect(over().modal).toBe(MODAL_PROMPT);
    expect(run).not.toHaveBeenCalled();
    expect(screen.model.lines.length).toBe(lines);
    send('\x1b'); expect(over().modal).toBe(MODAL_NONE); // Esc cancels, nothing runs
    expect(run).not.toHaveBeenCalled();
  });

  it('a prompt submit runs the command with the typed text', () => {
    const run = jest.spyOn(inner(), 'runLine');
    inner().menuAction(row('topic'));
    send('\r'); expect(over().modal).toBe(MODAL_PROMPT); // empty: stays open
    send('Retro night'); send('\r');
    expect(over().modal).toBe(MODAL_NONE);
    expect(run).toHaveBeenCalledWith('/topic Retro night');
  });

  it('the status row opens a pick list that runs /status', () => {
    const run = jest.spyOn(inner(), 'runLine');
    inner().menuAction(row('status'));
    expect(screen.model.popup?.items).toEqual(['online', 'away', 'busy', 'dnd']);
    send('\x1b[B'); send('\r');
    expect(run).toHaveBeenCalledWith('/status away');
  });

  it('the draw row picks an art channel; with none it says how to make one', () => {
    inner().menuAction(row('draw'));
    expect(screen.model.popup).toBeNull();
    expect(screen.model.lines[screen.model.lines.length - 1].text).toMatch(/No art channels yet/);
    screen.tryRun(true, (db, ctx) => store.createRoom(db, ctx, { name: 'easel', kind: 'art' }));
    const run = jest.spyOn(inner(), 'runLine');
    inner().menuAction(row('draw'));
    expect(screen.model.popup?.items).toEqual(['easel']);
    send('\r');
    expect(run).toHaveBeenCalledWith('/draw #easel');
  });

  it('the voice row picks a voice channel to join, plus Leave in a call', () => {
    const v = screen.tryRun(true, (db, ctx) => store.createRoom(db, ctx, { name: 'lounge', kind: 'voice' })) as unknown as { id?: string; room?: { id: string } };
    const run = jest.spyOn(inner(), 'runLine').mockImplementation(() => undefined);
    inner().menuAction(row('voice'));
    expect(screen.model.popup?.items).toContain('#lounge');
    expect(screen.model.popup?.items).not.toContain('Leave');
    inner().popupPick(screen.model.popup!.items.indexOf('#lounge'));
    expect(run).toHaveBeenCalledWith('/voice join #lounge');
    (screen as unknown as { av: { call: string } }).av.call = v.id ?? v.room?.id ?? '';
    inner().menuAction(row('voice'));
    expect(screen.model.popup?.items).not.toContain('#lounge'); // the call's own channel is not offered
    inner().popupPick(screen.model.popup!.items.indexOf('Leave'));
    expect(run).toHaveBeenLastCalledWith('/voice leave');
    (screen as unknown as { av: { call: string } }).av.call = '';
  });

  it('the microphone row opens radio rows, the one in use selected; a pick switches by number', () => {
    const av = (screen as unknown as { av: { mics: { deviceId: string; label: string }[]; mic: string } }).av;
    const run = jest.spyOn(inner(), 'runLine');
    inner().menuAction(row('mic'));
    expect(screen.model.popup).toBeNull(); // none reported yet: /mic says so
    expect(run).toHaveBeenLastCalledWith('/mic');
    av.mics = [{ deviceId: 'a', label: 'Built-in Microphone' }, { deviceId: 'b', label: 'USB Headset' }];
    av.mic = 'b';
    inner().menuAction(row('mic'));
    expect(screen.model.popup?.title).toBe(' Microphone ');
    expect(screen.model.popup?.items).toEqual(['( ) Built-in Microphone', '(*) USB Headset']);
    expect(screen.model.popup?.sel).toBe(1);
    send('\x1b[A'); send('\r');
    expect(run).toHaveBeenLastCalledWith('/mic 1');
    expect(av.mic).toBe('a');
  });

  it('the Voice menu has Discord call controls: Mute, Camera and Leave Call run /voice', () => {
    const av = (screen as unknown as { av: { muted: boolean; video: boolean } }).av;
    const run = jest.spyOn(inner(), 'runLine').mockImplementation(() => undefined);
    inner().menuAction('Mute Microphone'); expect(run).toHaveBeenLastCalledWith('/voice mute');
    av.muted = true; inner().menuAction('Mute Microphone'); expect(run).toHaveBeenLastCalledWith('/voice unmute');
    inner().menuAction('Camera (Web Browser Only)'); expect(run).toHaveBeenLastCalledWith('/voice video on');
    av.video = true; inner().menuAction('Camera (Web Browser Only)'); expect(run).toHaveBeenLastCalledWith('/voice video off');
    inner().menuAction('Leave Call'); expect(run).toHaveBeenLastCalledWith('/voice leave');
    const checked = (l: string): boolean | undefined => (screen as unknown as { menuChecked(l: string): boolean | undefined }).menuChecked(l);
    expect([checked('Mute Microphone'), checked('Camera (Web Browser Only)')]).toEqual([true, true]);
  });

  it('a menu choice dialog opens centred, not in the lower left (sysop 2026-12-02)', () => {
    const av = (screen as unknown as { av: { mics: { deviceId: string; label: string }[]; mic: string } }).av;
    av.mics = [{ deviceId: 'a', label: 'Built-in Microphone' }];
    inner().menuAction(row('mic'));
    const pu = screen.model.popup!;
    expect(pu.row).toBe((25 - (pu.items.length + 2)) >> 1);
    expect(pu.col).toBe((80 - menuWidth(pu.items, pu.title ?? null)) >> 1);
  });

  describe('in a call', () => {
    let voiceId = '';
    const av = (): { call: string; muted: boolean; deaf: boolean; video: boolean } => (screen as unknown as { av: { call: string; muted: boolean; deaf: boolean; video: boolean } }).av;
    beforeEach(() => {
      const r = screen.tryRun(true, (db, ctx) => store.createRoom(db, ctx, { name: 'voice', kind: 'voice' })) as unknown as { id: string };
      voiceId = r.id;
      av().call = voiceId;
      (screen as unknown as { fillSidebar(): void }).fillSidebar();
      screen.render(true);
    });
    afterEach(() => { av().call = ''; });

    it('the left sidebar shows a voice panel whose rows run the Voice menu rows (sysop 2026-12-02)', () => {
      expect(screen.model.voicePanel).toMatchObject({ room: expect.stringContaining('voice'), muted: false, web: false });
      const d = (screen as unknown as { drawState: { hits: { at(r: number, c: number): { id: number; dr: number } } } }).drawState;
      const at: number[] = [];
      for (let r = 0; r < 25; r++) if (d.hits.at(r, 2).id === HIT_VOICE) at.push(r);
      expect(at.length).toBe(4);
      const run = jest.spyOn(inner(), 'runLine').mockImplementation(() => undefined);
      const click = (r: number): void => send(`\x1b[<0;3;${r + 1}M\x1b[<0;3;${r + 1}m`);
      click(at[0]!); expect(run).toHaveBeenLastCalledWith('/voice mute');
      click(at[1]!); expect(run).toHaveBeenLastCalledWith('/deafen');
      click(at[2]!); expect(run).toHaveBeenLastCalledWith('/voice video on');
      click(at[3]!); expect(run).toHaveBeenLastCalledWith('/voice leave');
      av().muted = true; screen.render(true);
      expect(screen.model.voicePanel?.muted).toBe(true);
      click(at[0]!); expect(run).toHaveBeenLastCalledWith('/voice unmute');
    });

    it('sidebar Leave on the call channel ends the call instead of saying not in it (sysop 2026-12-02)', () => {
      const run = jest.spyOn(inner(), 'runLine').mockImplementation(() => undefined);
      screen.model.popup = { items: ['Leave'], row: 1, col: 1, sel: 0 };
      (screen as unknown as { popupCtx: { roomId?: string; user?: string } }).popupCtx = { roomId: voiceId, user: 'voice' };
      inner().popupPick(0);
      expect(run).toHaveBeenCalledWith('/voice leave');
      expect(run).not.toHaveBeenCalledWith('/leave'); // the viewed room is lobby, which stays
      expect(screen.model.lines.some((l) => /You are not in/.test(l.text))).toBe(false);
    });
  });

  it('the picture row is gone from every menu; the typed /view stays', () => {
    expect([...MENU_COMMAND.values()]).not.toContain('view');
    expect(MENU_ITEMS.flat().some((r) => /preview/i.test(r))).toBe(false); // upload ("Share a picture") stays
  });

  it('Add Note on a user opens the prompt and submits /note', () => {
    screen.model.side = [newSide(SIDE_USER, false, 'alice')];
    screen.model.side[0].id = 'alice@UPROUGH';
    screen.model.sideSel = 0;
    inner().sideMenu(3, 3);
    const run = jest.spyOn(inner(), 'runLine');
    inner().popupPick(screen.model.popup!.items.indexOf('Add Note'));
    expect(over().modal).toBe(MODAL_PROMPT);
    send('likes demos'); send('\r');
    expect(run).toHaveBeenCalledWith('/note alice@UPROUGH likes demos');
  });
  // Sysop 2026-12-02: About is a dialog, Theme and Threads are not dead rows.
  it('About opens the message dialog with the LIVECHAT about text and Esc closes it', () => {
    const lines = screen.model.lines.length;
    inner().menuAction('About');
    const o = screen as unknown as { over: { modal: number; modalTitle: string; modalText: string } };
    expect(o.over.modal).toBe(MODAL_MESSAGE);
    expect(o.over.modalTitle).toBe('About Partyline');
    expect(o.over.modalText).toMatch(/^Partyline \u2014 AmiExpress multi-user chat/);
    expect(screen.model.lines.length).toBe(lines);
    send('\x1b'); expect(over().modal).toBe(MODAL_NONE);
  });

  it('Theme opens the theme picker and Threads prints the thread hint, never Unknown command', () => {
    const text = (): string => JSON.stringify(screen.model.lines);
    inner().menuAction('Theme');
    expect((screen as unknown as { over: { theme: boolean } }).over.theme).toBe(true);
    send('\x1b');
    inner().menuAction('Threads');
    expect(text()).toMatch(/\/thread <number>/);
    expect(text()).not.toMatch(/Unknown command/i);
  });
});
