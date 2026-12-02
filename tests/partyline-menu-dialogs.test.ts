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
import { MODAL_NONE, MODAL_PROMPT } from '../src/partyline/ui/overlays';
import { MENU_COMMAND, MENU_ITEMS } from '../src/partyline/ui/draw';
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
});
