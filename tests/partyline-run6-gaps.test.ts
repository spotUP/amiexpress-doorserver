/**
 * Telnet run 6, checked against LIVECHAT (board/Doors/livechat):
 * - G1: the caller's own users-list row opens no menu (server.ts userList 'select' and 'rightclick' skip `username`);
 *   the status picker is the Settings overlay radio (overlays/settings-status-radio.ts).
 * - G2: Up on an empty line starts message pick with action 'menu'; Enter opens the message context menu
 *   (server.ts messagePicker onConfirm kind 'menu' -> showContextMenu 'chat'), it does not fill "/reply N".
 * - G3: "/j", Esc, Enter never posts "/j" as chat; Esc only hides the popup (server.ts hideCommandSuggestions).
 * - G4: the member menu acts on the row's full username (server.ts openUserMenuAtRow, sidebar-items-builder.ts u.username).
 * - G7: livechat.c open_dm (:1827) / side_pick (:4239): Enter on a DM row opens the thread pane; its lines are numbered,
 *   a plain line goes to the peer, /react n sends the DM id (the hub refuses it, as G5), Esc goes back to the room (:4421).
 * - G8: livechat.c upload_typed (:2900): /upload in a DM thread view says "Join a room first."
 * - G9: livechat.c show_error (:529): a hub not_found prints "Not found." for /react, /edit, /deletemsg, /pin.
 * - G10: livechat.c customemoji_typed (:3511): a non-sysop add/remove is "Only the sysop can ..."; a sysop
 *   add/remove prints nothing (then_poll, :2289), list prints the rows.
 * - G5: DM lines are not reactable or replyable: LIVECHAT renders them with no message id (chat-socket-handlers.ts chat:dm),
 *   and web/backend reaction-socket-handlers.ts looks the id up in chat_room_messages only.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, resolveSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { createRoom, postDm, postMessage, react, roomHistory } from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import { LIVE, NOTE, SIDE_DM, SIDE_ROOM, SIDE_USER, FOCUS_INPUT, FOCUS_SIDEBAR, newLine, newSide } from '../src/partyline/ui/model';
import { DISCORD_INVITE, HELP_TEXT } from '../src/partyline/ui/overlays';
import { HIT_SIDEBAR } from '../src/partyline/ui/draw';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('Partyline telnet run 6 gaps (LIVECHAT parity)', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  let sid: string;
  const chat = loadChatConfig();
  beforeEach(() => {
    fx = makeAchievementsFixture();
    sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: false, client: 'test' }).sid);
    withAchievementsDb(fx.ach, (db) => createRoom(db, resolveSession(db, chat, sid, fx.boardId), { name: 'Lobby' }));
    withAchievementsDb(fx.ach, (db) => createRoom(db, resolveSession(db, chat, sid, fx.boardId), { name: 'Random' }));
    const hello = { cols: 80, rows: 25, mouse: true } as ScreenInfo['hello'];
    const user = withAchievementsDb(fx.ach, (db) => resolveSession(db, chat, sid, fx.boardId).user);
    screen = chatScreen(fx.ach, chat)({ sid, user, boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    screen.render(true);
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const send = (s: string): void => { screen.input(Buffer.from(s, 'latin1')); screen.render(true); };
  const texts = (): string[] => withAchievementsDb(fx.ach, (db) => roomHistory(db, resolveSession(db, chat, sid, fx.boardId), screen.roomId, { limit: 50 }).map((h) => h.text));

  it('G3: /j, Esc, Enter opens the channel pick list and posts nothing to the room', () => {
    expect(screen.roomId).not.toBe('');
    const before = texts();
    send('/j');
    expect(screen.model.popup).toBeNull();
    send('\x1b'); // a chunk ending in a bare ESC is the Esc key
    expect(screen.model.input).toBe('/j');
    send('\r');
    expect(texts()).toEqual(before);
    expect(texts().some((t) => t.includes('/j'))).toBe(false);
    expect(screen.model.popup).not.toBeNull();
  });

  it('G2: Up on an empty line picks a message and Enter opens its context menu (LIVECHAT kind "menu"), not /reply', () => {
    screen.model.lines.push({ ...newLine(0, '12:00', 'alice', 'hello run six'), number: 42, id: 'm42' });
    screen.render(true);
    send('\x1b[A');
    expect(screen.model.pick).not.toBe('');
    send('\r');
    expect(screen.model.pick).toBe('');
    expect(screen.model.input).toBe('');
    expect(screen.model.popup?.items).toEqual(['Reply', 'Thread', '---', 'Copy Text', 'Pin Message', 'Unpin Message', '---', 'Mark Unread', 'Edit', 'Delete']);
  });

  it('G1: a click or Enter on the own users-list row opens no member menu (LIVECHAT skips username)', () => {
    const m = screen.model;
    const own = m.side.findIndex((s) => s.kind === SIDE_USER && m.isSelf(s.label));
    expect(own).toBeGreaterThanOrEqual(0);
    const at = (screen as unknown as { hitAt(id: number, dr: number): { row: number; col: number } }).hitAt(HIT_SIDEBAR, own);
    m.sideSel = -1;
    // Same 1-based col offset as lane1's click helper; the sideSel check proves the click landed on the row.
    send(`\x1b[<0;${at.col + 1};${at.row + 1}M\x1b[<0;${at.col + 1};${at.row + 1}m`);
    expect(m.sideSel).toBe(own);
    expect(m.popup).toBeNull();
    send(`\x1b[<2;${at.col + 1};${at.row + 1}M\x1b[<2;${at.col + 1};${at.row + 1}m`);
    expect(m.popup).toBeNull();
    m.focus = FOCUS_SIDEBAR; m.sideSel = own;
    send('\r');
    expect(m.popup).toBeNull();
    expect(m.sideSel).toBe(own);
  });

  it('Up on an empty line with nothing to pick says so, as LIVECHAT does', () => {
    screen.model.lines = screen.model.lines.filter((l) => l.number === 0);
    send('\x1b[A');
    expect(screen.model.pick).toBe('');
    expect(screen.model.lines[screen.model.lines.length - 1].text).toBe('No messages to pick.');
  });

  it('shows the Discord invite once on the first join and in the F1 help', () => {
    const invites = (): number => screen.model.lines.filter((l) => l.text.includes(DISCORD_INVITE)).length;
    expect(DISCORD_INVITE).toBe('https://discord.gg/7VGHTkbCGW');
    expect(invites()).toBe(1);
    send('/join Random\r');
    expect(screen.model.room).toBe('Random');
    expect(invites()).toBe(0);
    expect(HELP_TEXT.some((t) => t.includes(DISCORD_INVITE))).toBe(true);
  });

  // Sysop 2026-12-02 (88b2864, "users in a right column"): members follow the channels under role headers, no longer
  // inline under the active room. Up from the first member skips its header back to the last channel row.
  it('lists the room members after the channels under a role header and Up from the first member reaches the last channel', () => {
    const m = screen.model;
    const first = m.side.findIndex((s) => s.kind === SIDE_USER);
    expect(m.sideSplit).toBeGreaterThan(0);
    expect(first).toBeGreaterThan(m.sideSplit);
    expect(m.side[first - 1].label).toMatch(/^(SYSOP|OPS|USERS|OFFLINE) - \d+$/); // bob owns the room: OPS
    const lastRoom = m.side.slice(0, m.sideSplit).map((s) => s.kind).lastIndexOf(SIDE_ROOM);
    m.focus = FOCUS_SIDEBAR; m.sideSel = first;
    send('\x1b[A');
    expect(m.sideSel).toBe(lastRoom);
  });

  it('Enter on a same-nick user from another board opens the member menu (isSelf compares the full handle)', () => {
    const m = screen.model;
    expect(m.handle).toContain('@');
    const other = newSide(SIDE_USER, false, 'bob');
    other.id = 'bob@OTHERBOARD';
    m.side.push(other);
    m.focus = FOCUS_SIDEBAR; m.sideSel = m.side.length - 1;
    send('\r');
    expect(m.popup?.items[0]).toBe('View Profile');
  });
  it('G4: the member menu on bob@OTHERBOARD sends to the full handle, not the local bob', () => {
    const m = screen.model;
    const other = newSide(SIDE_USER, false, 'bob');
    other.id = 'bob@OTHERBOARD';
    m.side.push(other);
    m.focus = FOCUS_SIDEBAR; m.sideSel = m.side.length - 1;
    send('\r');
    expect(m.popup?.items[1]).toBe('Send Message');
    send('\x1b[B'); send('\r');
    expect(m.input).toBe('/msg @bob@OTHERBOARD ');
  });

  it('G5: a DM id is not a room message, so react 404s as in LIVECHAT; a room message reacts', () => {
    withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'alice', sysop: false, client: 'test' }));
    const peer = screen.tryRun(false, (_db, ctx) => `alice${ctx.user.slice(ctx.user.indexOf('@'))}`) ?? '';
    const dm = screen.tryRun(true, (db, ctx) => postDm(db, ctx, peer, { content: 'psst', clientId: 'g5dm' }));
    expect(dm?.id).toBeTruthy();
    expect(() => withAchievementsDb(fx.ach, (db) => react(db, resolveSession(db, chat, sid, fx.boardId), dm?.id ?? '', { emoji: ':)' }))).toThrow(/no such message/);
    const room = withAchievementsDb(fx.ach, (db) => postMessage(db, resolveSession(db, chat, sid, fx.boardId), screen.roomId, { content: 'hi', clientId: 'g5room' }));
    expect(withAchievementsDb(fx.ach, (db) => react(db, resolveSession(db, chat, sid, fx.boardId), room.id, { emoji: ':)' })).count).toBe(1);
  });
  it('G7: a DM sidebar row opens the numbered thread view as livechat.c open_dm, and Esc returns to the room', () => {
    const asid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'alice', sysop: false, client: 'test' }).sid);
    const me = screen.tryRun(false, (_db, ctx) => ctx.user) ?? '';
    const sent = withAchievementsDb(fx.ach, (db) => postDm(db, resolveSession(db, chat, asid, fx.boardId), me, { content: 'psst', clientId: 'g7a' }));
    screen.take();
    const m = screen.model, room = screen.roomId, row = m.side.findIndex((x) => x.kind === SIDE_DM);
    expect(row).toBeGreaterThan(0);
    expect(m.lines[m.lines.length - 2].text).toBe('[DM from alice]: psst'); // a DM outside the thread view stays a note
    m.focus = FOCUS_SIDEBAR; m.sideSel = row;
    send('\r');
    expect(screen.dmThread).toBe(sent.threadId);
    expect(m.focus).toBe(FOCUS_INPUT);
    expect(m.paneLabel).toMatch(/^@alice@.* - Direct message$/);
    expect(m.lines.map((l) => l.text)).toEqual([expect.stringMatching(/^Direct messages with alice/), '--- 1 earlier message ---', 'psst']);
    expect(m.lines[2]).toMatchObject({ number: 1, id: sent.id });
    send('hello back\r');
    screen.take();
    const last = m.lines[m.lines.length - 1];
    expect(last).toMatchObject({ kind: LIVE, text: 'hello back', number: 2 });
    expect(texts()).not.toContain('hello back'); // it went to the DM, not the room
    send('/react 1 :)\r');
    expect(m.lines[m.lines.length - 1].text).toBe('Not found.'); // the hub refuses a DM id; livechat.c show_error words not_found as "Not found."
    send('\x1b');
    expect(screen.dmThread).toBe('');
    expect(screen.roomId).toBe(room);
    expect(m.paneLabel).not.toMatch(/Direct message/);
  });
  it('G6: a sent DM is an unnumbered "[DM to x]" note as in livechat.c dm_line, so /react n on it has no message', () => {
    withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'alice', sysop: false, client: 'test' }));
    send('/msg @alice psst\r');
    const dm = screen.model.lines[screen.model.lines.length - 1];
    expect(dm.text).toBe('[DM to alice]: psst');
    expect(dm.kind).toBe(NOTE);
    expect(dm.number).toBe(0);
    send('/react 1 :)\r');
    expect(screen.model.lines[screen.model.lines.length - 1].text).toBe('No such message number.');
  });
  it('G8: /upload in a DM thread view says "Join a room first." as livechat.c upload_typed', () => {
    screen.dmThread = 'some-thread';
    send('/upload\r');
    expect(screen.model.lines[screen.model.lines.length - 1].text).toBe('Join a room first.');
  });
  it('G9: a missing message id prints LIVECHAT\'s "Not found." for /react, /edit, /deletemsg and /pin', () => {
    screen.model.lines.push({ ...newLine(0, '12:00', 'bob', 'gone'), number: 77, id: 'no-such-id' });
    for (const c of ['/react 77 :)', '/edit 77 new text', '/deletemsg 77', '/pin 77']) {
      send(`${c}\r`);
      expect([c, screen.model.lines[screen.model.lines.length - 1].text]).toEqual([c, 'Not found.']);
    }
  });
  it('G11: creating a channel whose name exists says so, not "Already sent."', () => {
    send('/create #Random --type voice\r');
    expect(screen.model.lines[screen.model.lines.length - 1].text).toBe('a room named "Random" exists');
  });
  it('G10: /customemoji add and remove: non-sysop refused as livechat.c, sysop gets no confirmation line', () => {
    send('/customemoji add sixgap o/ o/\r');
    expect(screen.model.lines[screen.model.lines.length - 1].text).toBe('Only the sysop can add or remove custom emoji.');
    const ssid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'sysop', sysop: true, client: 'test' }).sid);
    const suser = withAchievementsDb(fx.ach, (db) => resolveSession(db, chat, ssid, fx.boardId).user);
    const hello = { cols: 80, rows: 25, mouse: true } as ScreenInfo['hello'];
    const ss = chatScreen(fx.ach, chat)({ sid: ssid, user: suser, boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    try {
      ss.render(true);
      const n = ss.model.lines.length;
      ss.input(Buffer.from('/customemoji add sixgap o/ o/\r', 'latin1'));
      expect(ss.model.lines.slice(n).map((l) => l.text)).toEqual([]);
      ss.input(Buffer.from('/customemoji list\r', 'latin1'));
      expect(ss.model.lines[ss.model.lines.length - 1].text).toBe('  sixgap  web o/  telnet o/');
      const m = ss.model.lines.length;
      ss.input(Buffer.from('/customemoji remove sixgap\r', 'latin1'));
      expect(ss.model.lines.length).toBe(m);
    } finally { ss.close(); }
  });
});
