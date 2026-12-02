/**
 * Sysop 2026-12-02: "reactions should be inline when i hover a message no need to have them in the menus".
 * Mouse motion over a chat message shows a reaction strip at that row's right end; a click reacts through
 * the typed /react (a second click on your own reaction removes it); the Media menu holds no reaction rows.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, resolveSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { createRoom, postMessage, reactionRows } from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import { cellCh } from '../src/partyline/ui/cells';
import { LIVE, newLine } from '../src/partyline/ui/model';
import { HIT_REACT, MENU_ITEMS, MENU_LABELS } from '../src/partyline/ui/draw';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('Partyline hover reactions', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  let sid: string;
  const chat = loadChatConfig();
  const ctx = (): ReturnType<typeof resolveSession> => withAchievementsDb(fx.ach, (db) => resolveSession(db, chat, sid, fx.boardId));
  beforeEach(() => {
    fx = makeAchievementsFixture();
    sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: false, client: 'test' }).sid);
    withAchievementsDb(fx.ach, (db) => createRoom(db, resolveSession(db, chat, sid, fx.boardId), { name: 'Lobby' }));
    const hello = { cols: 100, rows: 25, mouse: true, charset: 'latin1' } as unknown as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: ctx().user, boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    screen.render(true);
    const id = withAchievementsDb(fx.ach, (db) => postMessage(db, resolveSession(db, chat, sid, fx.boardId), screen.roomId, { content: 'hover me', clientId: 'h1' }).id);
    screen.model.lines.push({ ...newLine(LIVE, '12:00', 'bob', 'hover me'), number: 7, id });
    screen.model.linesChanged();
    screen.render(true);
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const d = (): HubScreen['drawState'] => screen.drawState;
  const rowOf = (): number => d().chatBody + d().chatRowLine.indexOf(screen.model.lines.length - 1);
  const sgr = (b: number, row: number, col: number, up = false): void => { screen.input(Buffer.from(`\x1b[<${b};${col + 1};${row + 1}${up ? 'm' : 'M'}`, 'latin1')); screen.render(false); };
  const rowText = (row: number): string => Array.from(screen.cells.back.slice(row * 100, row * 100 + 100), (w) => String.fromCharCode(cellCh(w) || 32)).join('');
  const mine = (): boolean => withAchievementsDb(fx.ach, (db) => reactionRows(db, resolveSession(db, chat, sid, fx.boardId), screen.model.lines[screen.model.lines.length - 1].id)).some((r) => r.emoji === '+1' && r.mine);

  it('the menus hold no one-message rows (react, reply, thread, edit, delete, pin); the typed commands are kept', () => {
    const all = MENU_ITEMS.flat().join('\n'); // Threads (LIVECHAT Message menu: the thread list) is no one-message action
    expect(all).not.toMatch(/reaction|thumbs|heart|reply|thread\b|edit one|delete a message|pin a message|unpin/i);
  });

  it('motion over a message shows the strip on its row; a click reacts, a second click unreacts; leaving hides it', () => {
    const row = rowOf();
    expect(rowText(row)).not.toContain(' :)  <3  :D ');
    sgr(35, row, d().chatLeft + 2); // ?1003 motion, no button
    expect(rowText(row)).toContain(' :)  <3  :D  +  Reply  More ');
    const hit = d().hits.r.find((h) => h.id === HIT_REACT);
    expect(hit?.top).toBe(row);
    sgr(0, row, (hit?.left ?? 0) + 1); sgr(0, row, (hit?.left ?? 0) + 1, true);
    expect(mine()).toBe(true);
    sgr(0, row, (hit?.left ?? 0) + 1); sgr(0, row, (hit?.left ?? 0) + 1, true);
    expect(mine()).toBe(false);
    sgr(0, row, (hit?.left ?? 0) + 13); // +: the picker on /react n
    expect(screen.model.input).toBe('/react 7 ');
    screen.input(Buffer.from('\x1b', 'latin1')); screen.render(false); // the picker is modal: a click outside only closes it
    sgr(0, row, (hit?.left ?? 0) + 18); // Reply
    expect(screen.model.input).toBe('/reply 7 ');
    sgr(0, row, (hit?.left ?? 0) + 24); // More: the message menu
    expect(screen.model.popup?.items).toContain('Unpin Message');
    screen.input(Buffer.from('\x1b', 'latin1'));
    sgr(35, 0, 0);
    expect(screen.model.hover).toBe(-1);
  });
});
