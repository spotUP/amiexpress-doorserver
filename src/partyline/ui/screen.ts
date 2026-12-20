/**
 * Partyline hub engine: one caller's screen. The model, the draw and the cell
 * diff are the C livechat ports (model.ts, draw.ts, cells.ts); this file feeds
 * them from the chat store the /chat/v1 router uses, so a Partyline caller and
 * a /chat/v1 client read and write the same rooms.
 *
 * Events arrive through events.ts onEvents (told after each commit, like a held
 * poll); the screen then fetches what this session may see since its cursor,
 * the way livechat.c take_events reads a poll reply.
 */
import { eventSentence } from '../../chat/event-text';
import type Database from 'better-sqlite3';
import { StringDecoder } from 'string_decoder';
import { withAchievementsDb } from '../../achievements/db';
import type { AchievementsConfig } from '../../achievements/config';
import { SurfaceError } from '../../achievements/errors';
import type { ChatConfig } from '../../chat/config';
import { fetchVisibleEvents, headSeq, onEvents } from '../../chat/events';
import type { EventRec } from '../../chat/events';
import { BOT_PREFIX, displayLabels } from '../../chat/render';
import { userHistory } from '../../chat/notes';
import { botUsers, loginSession, getScreenPlace, newId, resolveSession, setScreenPlace } from '../../chat/sessions';
import type { ChatCtx } from '../../chat/sessions';
import { isStatusRoom } from '../../chat/board-rooms';
import { roleOf } from '../../chat/roles';
import { applyCanvasOps, dmHistory, dmThreads, postDm, postDmGroup, editMessage, getCanvas, getPrefs, joinRoom, listMemberships, markRead, roomHeadSeq, listIgnores, listPins, requireNotMuted, listRooms, entryHistory, memberUsers, postMessage, profileOf, reactionRows, roomMembers, search, setPrefs, setPresence, setTyping, threadHistory } from '../../chat/store';
import type { PartylineScreen, RenderPart, ScreenFactory, ScreenInfo } from '../session';
import fs from 'fs';
import { openPreview } from '../../chat/files';
import { encodeKittyDelete, encodeKittyImage, encodeKittyPlace } from '../kitty-encode';
import type { KittyCrop } from '../kitty-encode';
import type { Rect } from './overlays';
import { M_FG, menuWidth } from './cells';
import { getRoom, requireMod } from '../../chat/permissions';
import { KeyDecoder, MOUSE_OFF, K_UP, K_DOWN, K_PGUP, K_PGDN, K_HOME, K_END, K_ENTER, K_ESC, K_LEFT, K_RIGHT, K_BACKTAB, K_F1, K_F2, K_F3, K_F4, K_F5, K_F6, K_F7, K_DEL, K_SLEFT, K_SRIGHT, K_SHOME, K_SEND, K_SUP, K_SDOWN, K_ALT_R, K_ALT_F, K_ALT_L, K_ALT_ENTER } from './keys';
export { K_UP, K_DOWN, K_PGUP, K_PGDN, K_HOME, K_END, K_ENTER, K_ESC, K_LEFT, K_RIGHT, K_BACKTAB, K_F1, K_F2, K_F3, K_F4, K_F5, K_F6, K_F7, K_DEL, K_SLEFT, K_SRIGHT, K_SHOME, K_SEND, K_SUP, K_SDOWN, K_ALT_R, K_ALT_F, K_ALT_L } from './keys';
import { bareNick, HOVER_REACTS, PICTURE, rgbCube, roomTag } from './model';
import { Cells } from './cells';
import { DrawCanvas } from './canvas';
import { draw, DrawState, HIT_CHAT, HIT_DROPDOWN, HIT_POPUP, HIT_MENU, HIT_SCROLLBAR, HIT_SIDEBAR, HIT_STATUS, HIT_INPUT, HIT_REACT, HIT_USTRIP, HIT_VOICE, VOICE_PANEL_ROWS, userStripFit, MENU_COL, STRIP_MORE, STRIP_PICK, STRIP_REPLY, CAMERA_ROW, MENU_COMMAND, MENU_LABELS, mastheadFits, menuItems, menuCount } from './draw';
import { ACTIVITY_LINE, ANSI16, EV_GREEN, EV_RED, EV_YELLOW, EVENT, FOCUS_INPUT, FOCUS_MENU, FOCUS_SIDEBAR, FX_ANIMATED, PANE_CHAT, PANE_SIDEBAR, HISTORY, inputSelRange, inputStep, inputVisible, LIVE, mentionsSelf, Model, newLine, newSide, NOTE, SIDE_BLANK, SIDE_DM, SIDE_HEAD, SIDE_ROOM, SIDE_USER, SYSTEM, TEXT_MAX, THEMES, TK_ACCENT_ALT, TK_ALERT, TK_BAR, TK_DIM, TK_OK } from './model';
import { HIT_FMT, HIT_FMT_CAT, HIT_FMT_CLOSE, HIT_FMT_ITEM, HIT_MODAL, HIT_NO, HIT_OK, HIT_YES, HIT_SEARCH_Q, HIT_SEARCH_ROW, HIT_SEARCH_USER, HIT_SETTINGS_ROW,
  HIT_THEME_ROW, HIT_CREATE_F, HIT_CREATE_KIND, CREATE_KINDS, CF_NAME, CF_TOPIC, CF_KIND, CF_PRIVATE, CF_INVITE, CF_CREATE, CF_CANCEL, CF_COUNT,
  MODAL_MESSAGE, MODAL_NONE, MODAL_PROMPT, MODAL_QUIT, MODAL_RECONNECT, formatItems, OverlayState, pickCats, pickList, pickMove,
  SEARCH_MAX, SET_ANNOUNCE, SET_DND, SET_DOORS, SET_FILES, SET_ITEMS, SET_LOGINS, SET_MESSAGES, SET_MUTE, SET_ONLINE, SET_STAMPS, SET_TYPING, DISCORD_INVITE_LINE } from './overlays';
import { CMD_HELP, slashComplete, slashGhost, slashMatch, slashPickKind, slashScroll } from './slash';
import { allEmoji, C_ALIAS, canonical, loadCustomEmoji, RAMP, runCommand } from '../commands';
import { completeAtMention } from './at-complete';
import type { Line } from './model';
import type { AtCycle } from './at-complete';
import { HubMedia } from '../media';
import type { RenderMode } from '../voice-video';

/** livechat.c show_error (:520): the hub's error code as LIVECHAT words it; any other code shows the hub's own reason. */
/** A store call that failed outright (not a refusal): the caller's action did not happen. */
export const STORE_FAILED = 'Partyline could not reach its message store. Try again in a moment.';

export const SHOW_ERROR: Partial<Record<string, string>> = {
  muted: 'You are muted in this room.',
  moderated: 'Room is moderated (+m); you need voice (+v) or op (+o) to speak',
  banned: 'You are banned from this room.',
  not_member: 'Join the room first.',
  not_found: 'Not found.',
  invite_required: 'That room is private.',
  too_long: 'Message too long.',
  rate_limited: 'Slow down a moment.',
  forbidden: 'Not allowed.',
  // no conflict entry: every hub 409 is a name, link or upload clash, so its own reason says more than livechat.c's "Already sent."
};

/** livechat.c typing clock (50 ticks/s there): idle tick, TS 400 ms throttle, TYPING_STALE_MS, cursor blink. */
const TICK_MS = 50, TYPING_THROTTLE_MS = 400, TYPING_STALE_MS = 5000, TYPING_BLINK_MS = 530;


export type ChatRun = <T>(write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T) => T;

/** "HH:MM" of a unix second, the C line stamp. */
/** datetime_of: the full local date and time of a unix-seconds stamp. */
function datetime(at: number): string { return new Date(at * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }); }

export function stamp(at: number): string {
  const d = new Date(at * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Menu rows whose command needs free text, and the prompt dialog's question. Message rows (reply, edit, pin...) are not here. */
const PROMPT_ROWS: Record<string, string> = {
  topic: 'New channel topic:',
  mode: 'Modes (e.g. +i, or +o alice):',
  me: 'Action (e.g. waves):',
  customemoji: 'add <name> <display> <ascii> | remove <name> | list',
};
/** LIVECHAT context-menus.ts chat menu: a right-click on a message, or Enter in message pick. */
/** The action strip's More list (and Enter on a picked message): the one-message actions the strip has no button for. */
const LINE_MENU = ['Reply', 'Thread', '---', 'Copy Text', 'Pin Message', 'Unpin Message', '---', 'Mark Unread', 'Edit', 'Delete'];
/** What a context popup acts on; pick: a typed pick list fills (or runs) `/cmd <sigil><item>`. */
type PopupCtx = { line?: Line; user?: string; roomId?: string; pick?: { cmd: string; sigil: string; run: boolean } };

export class HubScreen implements PartylineScreen {
  readonly model: Model;
  cells: Cells;
  readonly drawState = new DrawState();
  readonly over = new OverlayState();
  /** The room the caller is in (livechat.c room_id); '' before the first join. */
  roomId = '';
  /** livechat.c dm_thread / dm_peer: the DM thread the pane shows (open_dm), '' in a room. The peer is the full user (a,b,... for a group). */
  dmThread = '';
  dmPeer = '';
  private readonly dmPeers = new Map<string, string>();
  /** Custom emoji with a picture and no ascii face: the picker lists them by :name:, a message cannot expand them. */
  imageEmoji: string[] = [];
  private cursor = 0;
  private readonly off: () => void;

  /** Pictures and files the hub announced this session (livechat.c shared_files[], 1-based /view N). */
  readonly shared: { id: string; name: string; kind: string }[] = [];
  /** livechat.c pics[]: the inline pictures stored in a kitty caller's terminal, a ring of PIC_MAX ids. */
  private readonly pics: (Pic | undefined)[] = [];
  private picSerial = 0;
  /** Kitty APC bytes for the next frame's G part (store, delete, place), in order. */
  kout = '';
  /** livechat.c view_kitty: /view put image PIC_ID_VIEW over the view box. */
  private viewKitty = false;
  /** /files, /upload and voice (../media.ts). */
  readonly av: HubMedia = new HubMedia(this);
  /** The caller's bytes are UTF-8 (hello charset); latin1 callers keep the byte path. */
  private readonly utf8: boolean;
  /** A UTF-8 glyph can straddle two K frames; the decoder holds the half glyph. */
  private readonly decoder = new StringDecoder('utf8');
  /** The call's 80x25 / responsive mode: the board's hello wide=, then Alt+Enter or View > Responsive Layout. */
  private wide: boolean;

  constructor(private readonly ach: AchievementsConfig, private readonly chat: ChatConfig, readonly info: ScreenInfo, readonly filesDir: string | null = null) {
    this.model = new Model(info.hello.cols, info.hello.rows);
    this.cells = this.newCells(info.hello.cols, info.hello.rows);
    this.model.handle = info.user;
    // LIVECHAT core/initialization.ts: nodeId = bbsSession.nodeId || 1; the board sends its node in the hello.
    this.model.node = info.hello.node || 1;
    this.model.setSelf(info.user);
    this.utf8 = info.hello.charset === 'utf8';
    // The C door says upload=none only when its board answered no CONN?, which is a classic AmiExpress.
    this.model.noFunctionKeys = info.hello.client?.startsWith('Partyline/') === true && info.hello.upload === 'none';
    this.wide = info.hello.wide === true;
    this.model.chatView = info.hello.chatOnly === true && info.hello.conn === 'web';
    this.cursor = withAchievementsDb(ach, (db) => headSeq(db));
    this.firstRoom();
    this.prefsLoad();
    this.fillSidebar();
    this.off = onEvents(() => this.take());
    this.tick = setInterval(() => { if (this.typingTick() || this.fxTick() || this.mastTick() || this.canvas.idle()) this.info.markDirty(); }, TICK_MS);
    this.tick.unref?.();
  }

  /** livechat.c main loop idle clock (typing_tick). */
  private readonly tick: ReturnType<typeof setInterval>;

  /** One store call as this session, in a transaction when it writes (router.ts run). */
  run: ChatRun = (write, fn) => withAchievementsDb(this.ach, (db) => {
    const ctx = this.liveCtx(db);
    return write ? db.transaction(() => fn(db, ctx))() : fn(db, ctx);
  });

  /**
   * The screen's session, renewed when its row is gone (swept after a hub restart, or
   * expired elsewhere): the caller stays in Partyline on a fresh sid in the same room
   * instead of every action saying "the session is gone".
   */
  private liveCtx(db: Database.Database): ChatCtx {
    try {
      return resolveSession(db, this.chat, this.info.sid, this.info.boardId);
    } catch (err) {
      if (!(err instanceof SurfaceError) || err.code !== 'session_expired') throw err;
      const h = this.info.hello;
      const ctx = db.transaction(() => {
        const s = loginSession(db, this.chat, this.info.boardId, { handle: h.handle, sysop: h.sysop, client: h.client });
        this.info.sid = s.sid;
        const fresh = resolveSession(db, this.chat, s.sid, this.info.boardId);
        if (this.roomId) joinRoom(db, fresh, this.roomId);
        return fresh;
      })();
      this.info.renewed?.(ctx.sid as string);
      return ctx;
    }
  }

  /**
   * A store refusal is a system line (livechat.c show_error), never a dropped caller. A store
   * that fails outright (SQLITE_CANTOPEN, a full disk) is logged and shown as one line too: it
   * is this caller's failed action, and rethrowing it from a socket or event callback is an
   * uncaught exception that ends the hub for every caller.
   */
  tryRun<T>(write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T): T | undefined {
    try {
      return this.run(write, fn);
    } catch (err) {
      this.systemLine(this.storeFailure(err));
      return undefined;
    }
  }

  /** The line a failed store call shows: the refusal's own text, or a short store error (logged). */
  private storeFailure(err: unknown): string {
    if (err instanceof SurfaceError) return SHOW_ERROR[err.code] ?? err.message;
    console.error(`[ERROR] partyline screen ${this.info.sid}: ${(err as Error)?.message ?? String(err)}`);
    return STORE_FAILED;
  }

  /** The last message number handed to a pane line (C msg_number); line_by_number looks it up. */
  msgNumber = 0;
  /** /events and /sounds, kept for the session (livechat.c ev_* and snd_on; the hub stores no prefs). */
  readonly prefs = { sounds: true, events: { logins: true, files: true, doors: true, messages: true, announcements: true } as Record<string, boolean> };
  /** livechat.c show_typing (TS showTypingIndicators): never stored, as in the TS door. */
  showTyping = true;

  /** livechat.c prefs_save + pins_save: the TS door's stored keys, merged so other keys (web) survive. */
  prefsSave(): void {
    const ev = this.prefs.events, names = new Map((this.tryRun(false, (db, ctx) => listMemberships(db, ctx)) ?? []).map((r) => [r.roomId, r.name]));
    this.tryRun(true, (db, ctx) => setPrefs(db, ctx, {
      ...getPrefs(db, ctx),
      showLogins: ev.logins, showFileActivity: ev.files, showDoorActivity: ev.doors, showMessages: ev.messages,
      showSystemAnnouncements: ev.announcements, notificationSound: this.prefs.sounds, mentionSound: this.prefs.sounds,
      showTimestamps: this.model.timestamps, compactMode: this.model.compact, theme: this.themeId,
      muteAllEvents: !(ev.logins || ev.files || ev.doors || ev.messages || ev.announcements),
      pinnedChannels: [...this.pinned].map((id) => names.get(id)).filter((n): n is string => n !== undefined),
    }));
  }

  /** livechat.c prefs_load: the stored booleans, then the pinned names mapped to room ids. */
  private prefsLoad(): void {
    const p = this.tryRun(false, (db, ctx) => getPrefs(db, ctx));
    if (!p) return;
    const flag = (k: string, d: boolean): boolean => (typeof p[k] === 'boolean' ? p[k] as boolean : p[k] === '1' ? true : p[k] === '0' ? false : d);
    const ev = this.prefs.events;
    ev.logins = flag('showLogins', ev.logins); ev.files = flag('showFileActivity', ev.files); ev.doors = flag('showDoorActivity', ev.doors);
    ev.messages = flag('showMessages', ev.messages); ev.announcements = flag('showSystemAnnouncements', ev.announcements);
    this.prefs.sounds = flag('notificationSound', this.prefs.sounds);
    this.model.timestamps = flag('showTimestamps', this.model.timestamps);
    this.model.compact = flag('compactMode', this.model.compact);
    const th = THEMES.find((t) => t.id === p.theme);
    if (th) { this.model.pal.set(th.rgb); this.themeId = th.id; }
    const pins = Array.isArray(p.pinnedChannels) ? p.pinnedChannels : typeof p.pinnedChannels === 'string' ? p.pinnedChannels.split(',') : [];
    for (const r of this.tryRun(false, (db, ctx) => listMemberships(db, ctx)) ?? []) if (pins.includes(r.name)) this.pinned.add(r.roomId);
  }

  // ---- livechat.c settings overlay (TS overlays/settings.ts) ----
  settingsOpen(): void {
    const o = this.over, ev = this.prefs.events;
    o.settings = true; o.settingsSel = 0;
    o.settingsVal[SET_LOGINS] = ev.logins; o.settingsVal[SET_FILES] = ev.files; o.settingsVal[SET_DOORS] = ev.doors;
    o.settingsVal[SET_MESSAGES] = ev.messages; o.settingsVal[SET_ANNOUNCE] = ev.announcements;
    o.settingsVal[SET_MUTE] = !this.prefs.sounds; o.settingsVal[SET_TYPING] = this.showTyping; o.settingsVal[SET_STAMPS] = this.model.timestamps;
    const room = this.roomId, self = room !== '' ? this.tryRun(false, (db, ctx) => roomMembers(db, ctx, room).find((u) => this.model.isSelfHandle(u.user))) : undefined;
    o.settingsStatus = Math.max(0, ['online', 'away', 'busy', 'dnd'].indexOf(self?.status ?? 'online'));
  }

  /** settings_close: the boxes become the prefs, then prefs_save. */
  private settingsClose(): void {
    const o = this.over, ev = this.prefs.events, v = o.settingsVal;
    o.settings = false;
    ev.logins = v[SET_LOGINS]; ev.files = v[SET_FILES]; ev.doors = v[SET_DOORS]; ev.messages = v[SET_MESSAGES]; ev.announcements = v[SET_ANNOUNCE];
    this.prefs.sounds = !v[SET_MUTE];
    this.showTyping = v[SET_TYPING];
    if (!this.showTyping) { this.model.typing = []; this.typingAge.clear(); }
    if (this.model.timestamps !== v[SET_STAMPS]) { this.model.timestamps = v[SET_STAMPS]; this.model.linesChanged(); }
    this.prefsSave();
  }

  /** settings_pick: a box toggles, a status applies at once, Close saves and closes. */
  settingsPick(item: number): void {
    const o = this.over;
    if (item < 0 || item >= SET_ITEMS) return;
    o.settingsSel = item;
    if (item <= SET_STAMPS) o.settingsVal[item] = !o.settingsVal[item];
    else if (item <= SET_DND) {
      const status = ['online', 'away', 'busy', 'dnd'][item - SET_ONLINE];
      if (this.tryRun(true, (db, ctx) => setPresence(db, ctx, { status, text: '' })) === undefined) return;
      o.settingsStatus = item - SET_ONLINE;
      this.fillSidebar();
    } else this.settingsClose();
  }

  private settingsKey(k: number): void {
    const o = this.over;
    if (k === K_ESC) this.settingsClose();
    else if (k === K_UP || k === K_BACKTAB) o.settingsSel = (o.settingsSel + SET_ITEMS - 1) % SET_ITEMS;
    else if (k === K_DOWN || k === 9) o.settingsSel = (o.settingsSel + 1) % SET_ITEMS;
    else if (k === 0x20 || k === K_ENTER) this.settingsPick(o.settingsSel);
  }

  // ---- livechat.c search overlay (TS overlays/search.ts) ----
  searchOpen(q = ''): void {
    const o = this.over;
    o.search = true; o.searchField = 0; o.searchQ = q; o.searchUser = ''; o.searchRows = []; o.searchSel = 0; o.searchTop = 0; o.searchIds = []; o.searchRan = '';
    if (q !== '') this.searchRun(); // LIVECHAT: searchInput.setValue(query) then searchMessages
  }

  /** search_run: under 2 characters is a system line, else the Results list and "Found N results for ...". */
  private searchRun(): void {
    const o = this.over, room = this.roomId;
    if (o.searchQ.length < 2) { this.systemLine('Search query must be at least 2 characters'); return; }
    const rows = this.tryRun(false, (db, ctx) => search(db, ctx, { q: o.searchQ, room, user: o.searchUser !== '' ? o.searchUser : undefined, limit: SEARCH_MAX }));
    if (!rows) return;
    o.searchRows = rows.slice(0, SEARCH_MAX).map((r, i) => `${i + 1}. ${r.user.slice(0, 20)} @ ${stamp(r.at).slice(0, 24)}: ${r.content.slice(0, 60)}`);
    o.searchIds = rows.slice(0, SEARCH_MAX).map((r) => r.id); o.searchRan = `${o.searchQ}\n${o.searchUser}`;
    o.searchSel = 0; o.searchTop = 0;
    this.systemLine(`Found ${o.searchRows.length} results for "${o.searchQ.slice(0, 100)}"`);
  }

  /** search_key: Esc closes, Tab switches field, Enter in Query searches, arrows move the Results, text edits the field. */
  private searchKey(k: number, ch = String.fromCharCode(k)): void {
    const o = this.over, n = o.searchRows.length, field = o.searchField === 0 ? o.searchQ : o.searchUser;
    const put = (t: string): void => { if (o.searchField === 0) o.searchQ = t; else o.searchUser = t; };
    if (k === K_ESC || (k === K_ENTER && this.model.noFunctionKeys && o.searchField === 0 && o.searchQ === '')) o.search = false;
    else if (k === 9 || k === K_BACKTAB) o.searchField = o.searchField === 0 ? 1 : 0;
    else if (k === K_ENTER) { if (n > 0 && o.searchRan === `${o.searchQ}\n${o.searchUser}`) this.searchJump(); else if (o.searchField === 0) this.searchRun(); }
    else if (k === K_DOWN && o.searchSel < n - 1) o.searchSel++;
    else if (k === K_UP && o.searchSel > 0) o.searchSel--;
    else if (k === K_PGDN) o.searchSel = Math.max(0, Math.min(o.searchSel + 10, n - 1));
    else if (k === K_PGUP) o.searchSel = Math.max(0, o.searchSel - 10);
    else if ((k === 8 || k === 127) && field.length > 0) put(field.slice(0, -1));
    else if (k >= 0x20 && k < K_UP && k !== 127 && field.length + 1 < (o.searchField === 0 ? TEXT_MAX : 40)) put(field + ch);
    if (o.searchSel < o.searchTop) o.searchTop = o.searchSel;
  }

  /** Enter on a result of the query on screen (or a second click on it) closes the panel and picks that message. */
  private searchJump(): void {
    const o = this.over, m = this.model, id = o.searchIds[o.searchSel] ?? '';
    if (id === '' || !m.lines.some((l) => l.id === id && l.number !== 0)) { this.systemLine('That message is not in the loaded history.'); return; }
    o.search = false; m.pick = id; m.focus = FOCUS_INPUT;
  }

  // ---- livechat.c theme panel (theme_open/theme_show/theme_close/theme_key; TS overlays/theme-menu.ts) ----
  private themeId = THEMES[0].id;
  themeOpen(): void {
    const o = this.over, at = Math.max(0, THEMES.findIndex((t) => t.id === this.themeId));
    o.theme = true; o.themeOpened = at; o.themeSel = at;
  }
  /** theme_show: the highlight is the preview, every move re-themes the screen. */
  private themeShow(i: number): void { this.over.themeSel = i; this.model.pal.set(THEMES[i].rgb); this.themeId = THEMES[i].id; }
  /** Enter keeps the pick and stores it in the prefs (the TS door's ae_set_user_theme), so the next PL start loads it. */
  private themeClose(keep: boolean): void { if (keep) this.prefsSave(); else this.themeShow(this.over.themeOpened); this.over.theme = false; }
  private themeKey(k: number): void {
    const o = this.over, n = THEMES.length;
    if (k === K_ESC || k === 0x71) this.themeClose(false);
    else if (k === K_ENTER) this.themeClose(true);
    else if (k === K_UP) { if (o.themeSel > 0) this.themeShow(o.themeSel - 1); }
    else if (k === K_DOWN) { if (o.themeSel < n - 1) this.themeShow(o.themeSel + 1); }
    else if (k === K_PGUP) this.themeShow(Math.max(0, o.themeSel - 10));
    else if (k === K_PGDN) this.themeShow(Math.min(n - 1, o.themeSel + 10));
  }

  // ---- LIVECHAT overlays/create-channel-dialog.ts: the form; its submit is the /create line createTyped parses ----
  createOpen(priv: boolean): void {
    const o = this.over;
    o.create = true; o.createField = CF_NAME; o.createName = o.createTopic = o.createNote = ''; o.createKind = 0; o.createPriv = priv; o.createInvite = false;
  }
  /** Tab/Shift+Tab cycle, Left/Right pick the Type, Enter or Space presses, Esc closes, text edits Name and Topic. */
  private createKey(k: number, ch = String.fromCharCode(k)): void {
    const o = this.over, f = o.createField;
    if (k === K_ESC) o.create = false;
    else if (k === 9) o.createField = (f + 1) % CF_COUNT;
    else if (k === K_BACKTAB) o.createField = (f + CF_COUNT - 1) % CF_COUNT;
    else if (f === CF_KIND && (k === K_LEFT || k === K_RIGHT)) o.createKind = (o.createKind + (k === K_LEFT ? CREATE_KINDS.length - 1 : 1)) % CREATE_KINDS.length;
    else if (k === K_ENTER || (k === 0x20 && f >= CF_PRIVATE)) this.createPress(f);
    else if (f === CF_NAME || f === CF_TOPIC) {
      const t = f === CF_NAME ? o.createName : o.createTopic, put = (v: string): void => { if (f === CF_NAME) o.createName = v; else o.createTopic = v; };
      if (k === 8 || k === 127) put(t.slice(0, -1));
      else if (k >= 0x20 && k < K_UP && t.length + 1 < (f === CF_NAME ? 40 : 200)) put(t + ch);
    }
  }
  private createPress(f: number): void {
    const o = this.over;
    if (f === CF_NAME) o.createField = CF_TOPIC;
    else if (f === CF_TOPIC || f === CF_CREATE) this.createSubmit();
    else if (f === CF_PRIVATE) o.createPriv = !o.createPriv;
    else if (f === CF_INVITE) o.createInvite = !o.createInvite;
    else if (f === CF_CANCEL) o.create = false;
  }
  private createSubmit(): void {
    const o = this.over, name = o.createName.trim().replace(/^#+/, '').replace(/\s+/g, '-');
    if (name === '') { o.createNote = 'The channel needs a name.'; o.createField = CF_NAME; return; }
    o.create = false;
    this.runLine([`/create #${name}`, o.createTopic.trim(), `--type ${CREATE_KINDS[o.createKind]}`, o.createPriv && '--private', o.createInvite && '--invite-only'].filter(Boolean).join(' '));
  }

  /** LIVECHAT typedPickListCommand: users or channels just above the input; an empty list returns false so the usage line follows. */
  private pickListOpen(typed: string): boolean {
    // C_ALIAS-only aliases (j, d) open the list of the command they stand for, as LIVECHAT's registry lookup does.
    const word = C_ALIAS[typed.toLowerCase()] ?? typed, pk = slashPickKind(word), m = this.model;
    if (!pk) return false;
    // LIVECHAT visibleChannels(state.channels): /join offers every room the caller may join, not only the sidebar's.
    const rooms = word.toLowerCase() === 'join' ? (this.tryRun(false, (db, ctx) => listRooms(db, ctx)) ?? []).filter((r) => r.id !== this.roomId && !isStatusRoom(r.name)).map((r) => r.name)
      : m.side.filter((s) => s.kind === SIDE_ROOM).map((s) => s.label.replace(/^#/, ''));
    const items = pk.kind === 'user' ? this.userNames() : rooms;
    if (items.length === 0) return false;
    this.popupOpen(items, Math.max(1, this.cells.rows - items.length - 6), 1, { pick: { cmd: word, sigil: pk.kind === 'user' ? '@' : '#', run: pk.run } });
    if (this.model.popup) this.model.popup.title = pk.kind === 'user' ? ' User ' : ' Channel ';
    return true;
  }

  // ---- livechat.c view window (view_open/view_add): pinned_typed, thread_view; profile_overlay is a message modal ----
  viewOpen(title: string, lines: string[]): void { const o = this.over; o.view = true; o.viewTop = 0; o.viewTitle = title; o.viewText = lines.slice(0, 40); }

  /** pinned_typed: up to 8 pins in the view window. */
  private pinnedView(): void {
    if (!this.roomId) { this.systemLine('Join a room first.'); return; }
    const room = this.roomId, rows = this.tryRun(false, (db, ctx) => listPins(db, ctx, room));
    if (!rows) return;
    if (rows.length === 0) { this.viewOpen('Pinned Messages', ['No pinned messages in this room.', '', '', 'Press ESC to close']); return; }
    const pins = rows.slice(0, 8), t = [`=Pinned Messages (${pins.length}):`, ''];
    pins.forEach((r, i) => t.push(`${i + 1}. ${r.user.slice(0, 24)}: ${r.content.slice(0, 60)}`, `   Sent: ${datetime(r.messageAt)}`,
      `   Pinned by ${r.pinnedBy.slice(0, 20)} on ${datetime(r.at)}`, ''));
    this.viewOpen('Pinned Messages', [...t, '', 'Press ESC to close']);
  }

  /** thread_view: the original message, its time, then the replies. */
  private threadView(id: string): void {
    const rows = this.tryRun(false, (db, ctx) => threadHistory(db, ctx, id));
    if (!rows) return;
    if (rows.length === 0) { this.systemLine('Not found.'); return; }
    const [first, ...replies] = rows, row = (r: typeof first): string => `${r.user.slice(0, 24)}: ${r.text.slice(0, 60)}`;
    const t = ['=Original Message:', row(first), stamp(first.at), ''];
    if (replies.length === 0) t.push('No replies yet. Be the first to reply!');
    else { t.push(`=Replies (${replies.length}):`); replies.slice(0, 20).forEach((r, i) => t.push(`${i + 1}. ${row(r)}`)); }
    this.viewOpen('Thread', [...t, '', 'Press ESC to close']);
  }

  /** profile_overlay: "status: text, online|offline, idle Ns" in a message modal titled with the nick. */
  private profileOverlay(user: string): void {
    // livechat.c profile_fetch -> target_user: a bare handle (the sidebar label) means a user of this board.
    const full = (me: string): string => (user.includes('@') || !me.includes('@') ? user : `${user}${me.slice(me.indexOf('@'))}`);
    const o = this.over, p = this.tryRun(false, (db, ctx) => { try { return profileOf(db, ctx, full(ctx.user)); } catch { return null; } });
    if (p === undefined) return;
    o.modal = MODAL_MESSAGE;
    if (p === null) { o.modalTitle = 'Profile'; o.modalText = `User ${user.split('@')[0].slice(0, 40)} not found.`; return; }
    o.modalTitle = p.nick;
    o.modalText = `${p.status.slice(0, 16)}${p.statusText !== '' ? ': ' : ''}${p.statusText.slice(0, 30)}, ${p.online ? 'online' : 'offline'}, idle ${p.idle === '' ? 0 : p.idle}s`;
  }

  /** The slash lines whose LIVECHAT answer is a panel, not chat lines: /theme, /pinned, /thread <id> with no text. */
  private overlayCommand(line: string): boolean {
    const [word, ...rest] = line.trim().split(/\s+/), cmd = word.toLowerCase();
    if (cmd === '/theme' && rest.length === 0) { this.themeOpen(); return true; }
    if (rest.length === 0 && /^\/(create|n|np)$/.test(cmd)) { this.createOpen(cmd === '/np'); return true; } // LIVECHAT openCreateChannel
    if (rest.length === 0 && cmd.length > 1 && this.pickListOpen(cmd.slice(1))) return true;
    if (cmd === '/pinned' && rest.length === 0) { this.pinnedView(); return true; }
    if ((cmd === '/thread' || cmd === '/t') && rest.length === 1 && /^\d+$/.test(rest[0])) {
      const l = this.model.lines.find((x) => x.number === Number(rest[0]) && x.id !== '');
      if (l) { this.threadView(l.id); return true; }
    }
    return false;
  }

  // ---- livechat.c D3 typing: the input buffer goes to the hub (leading + trailing edge, 400 ms); others' rows go stale after 5 s ----
  private typingSent = ''; private typingRoom = ''; private typingSeen = '';
  private typingWait = 0; private typingPending = false; private typingBlinkT = 0;
  private readonly typingAge = new Map<string, number>();

  /** livechat.c typing_set: '' removes the row, else the row is set (or added) and its age restarts. */
  typingSet(nick: string, text: string): void {
    const m = this.model;
    nick = nick.slice(0, 24);
    m.typing = m.typing.filter((t) => t.nick !== nick);
    this.typingAge.delete(nick);
    if (text === '') return;
    m.typing.push({ nick, text: text.slice(0, TEXT_MAX) });
    this.typingAge.set(nick, 0);
  }

  private typingSend(text: string): void {
    const room = this.roomId;
    this.tryRun(true, (db, ctx) => setTyping(db, ctx, room, { text }));
    this.typingSent = text; this.typingRoom = room;
    this.typingWait = TYPING_THROTTLE_MS; this.typingPending = false;
  }

  /** livechat.c typing_sync: after each key, the own echo row, then send now (leading edge) or hold (trailing). */
  private typingSync(): void {
    const input = this.model.input;
    if (input === this.typingSeen) return;
    this.typingSeen = input;
    if (this.showTyping) this.typingSet(this.model.handle, input);
    if (this.dmThread !== '' || this.roomId === '') return;
    if (input === this.typingSent) { this.typingPending = false; return; }
    if (input === '' || this.typingWait <= 0) this.typingSend(input); else this.typingPending = true;
  }

  /** SDK attachMasthead: the rail moves every tick while the masthead shows; the cell diff sends only row-0 changes. */
  private mastTick(): boolean {
    if (!mastheadFits(this.cells.cols, this.model.inCall)) return false;
    this.model.mastMs += TICK_MS;
    return true;
  }

  private fxTicks = 0;
  /** LIVECHAT's 10 fps animation clock: a new effect frame every 100 ms while a line with an effect is in the log. */
  private fxTick(): boolean {
    if (++this.fxTicks * TICK_MS < 100) return false;
    this.fxTicks = 0;
    if (!(this.over.fmt && this.over.pickFmt) && !this.model.lines.some((l) => FX_ANIMATED.test(l.text))) return false;
    this.model.fxFrame++;
    return true;
  }

  /** livechat.c typing_tick: trailing edge, stale rows, the cursor blink. True when the frame changed. */
  private typingTick(): boolean {
    let changed = false;
    if (this.typingWait > 0) this.typingWait -= TICK_MS;
    if (this.typingPending && this.typingWait <= 0 && this.dmThread === '' && this.roomId !== '') this.typingSend(this.model.input);
    for (const t of [...this.model.typing]) {
      if (this.model.isSelf(t.nick)) continue;
      const age = (this.typingAge.get(t.nick) ?? 0) + TICK_MS;
      this.typingAge.set(t.nick, age);
      if (age >= TYPING_STALE_MS) { this.typingSet(t.nick, ''); changed = true; }
    }
    if (this.model.typing.length > 0 && (this.typingBlinkT += TICK_MS) >= TYPING_BLINK_MS) {
      this.typingBlinkT = 0;
      this.model.typingBlink = !this.model.typingBlink;
      changed = true;
    }
    return changed;
  }

  /** livechat.c typing_stop: the hub hears "stopped" if it still holds a buffer. */
  private typingStop(): void {
    const room = this.typingRoom;
    if (this.typingSent !== '' && room !== '') this.tryRun(true, (db, ctx) => setTyping(db, ctx, room, { text: '' }));
  }

  /** livechat.c typing_reset: room switch. */
  private typingReset(): void {
    this.typingStop();
    this.typingSent = ''; this.typingSeen = ''; this.typingPending = false;
    this.model.typing = []; this.typingAge.clear();
  }

  systemLine(text: string): void { this.note(SYSTEM, text); }
  note(kind: number, text: string): void {
    // livechat.c add_note: an activity line is stamped with the time it happened (hhmm_now).
    this.model.addLine(newLine(kind, kind === ACTIVITY_LINE ? stamp(Math.floor(Date.now() / 1000)) : '', '', text));
    this.info.markDirty();
  }

  /**
   * A fresh entry lands where LC's room:list auto-join does: the default channel (#lobby, listed
   * first), else the first public room; never the first membership by name (#artroom's canvas).
   * A resumed session (hub restart, relay reconnect) goes back to the room and /draw mode it
   * was on, as LIVECHAT's screen survives a socket reconnect; the first membership was #artroom's canvas.
   */
  private firstRoom(): void {
    // Only a room still joined: a /leave, kick or delete after the save must not put the caller back in.
    const place = this.tryRun(false, (db, ctx) => {
      const p = getScreenPlace(db, ctx.sid as string);
      return listMemberships(db, ctx).some((r) => r.roomId === p.roomId) ? p : undefined;
    });
    if (!(place && this.joinRoom(place.roomId))) {
      const id = this.tryRun(false, (db, ctx) => { const rs = listRooms(db, ctx); return (rs.find((r) => r.visibility === 'public') ?? rs[0])?.id ?? ''; });
      if (id) this.joinRoom(id);
    } else if (!place.canvas && this.canvas.on) this.canvasLeave();
    loadCustomEmoji(this);
  }

  /** Where a resume lands: this room and whether its canvas is open. */
  private savePlace(): void {
    this.tryRun(true, (db, ctx) => setScreenPlace(db, ctx.sid as string, this.roomId, this.canvas.on));
  }

  /** livechat.c join_room: switch rooms, clear the lines, say so. */
  joinRoom(id: string): boolean {
    const r = this.tryRun(true, (db, ctx) => joinRoom(db, ctx, id));
    if (!r) return false;
    this.roomId = r.id;
    this.dmThread = '';
    this.model.room = r.name;
    this.model.paneLabel = r.topic ? `${r.name.slice(0, 40)} - ${r.topic.slice(0, 50)}` : r.name;
    this.model.lines = [];
    this.typingReset();
    this.model.linesChanged();
    this.msgNumber = 0;
    this.cursor = Math.max(this.cursor, r.since);
    this.systemLine(`Joined ${roomTag(r.name, 40)} (${r.members} users)`);
    // Once per session: joinRoom clears the lines, so the invite rides on the first join.
    if (!this.invited) { this.invited = true; this.systemLine(DISCORD_INVITE_LINE); }
    this.note(ACTIVITY_LINE, `Joined ${roomTag(r.name, 40)}`);
    this.takeHistory(r.id, false, r.lastRead);
    this.readCurrent();
    this.fillSidebar();
    // livechat.c join_room: an art room opens its canvas, any other room closes it
    if (this.canvas.on) this.canvasLeave();
    if (this.tryRun(false, (db, ctx) => listRooms(db, ctx).find((x) => x.id === r.id)?.kind) === 'art') this.canvasOpen();
    this.savePlace();
    return true;
  }

  /** The /draw canvas of an art room (livechat.c dr_*), on the hub's chat_canvas store and its canvas events. */
  readonly canvas = new DrawCanvas({
    fetch: () => this.canvasCall(false, (db, ctx) => getCanvas(db, ctx, this.roomId, {})),
    post: (base, ops) => this.canvasCall(true, (db, ctx) => applyCanvasOps(db, ctx, this.roomId, { base, ops })),
  });
  private canvasCall<T>(write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T): T | string {
    try { return this.run(write, fn); } catch (err) { return err instanceof SurfaceError ? err.message : this.storeFailure(err); }
  }
  canvasOpen(): void { this.canvas.enter(); this.cells.invalidate(); this.info.markDirty(); this.savePlace(); }
  /** dr_leave, then the chat screen comes back as a full repaint. */
  canvasLeave(): void { this.canvas.leave(); this.cells.invalidate(); this.info.markDirty(); this.savePlace(); }

  /**
   * The sidebar the livechat engine used to fill: joined rooms with unreads,
   * the users of this room inline under it. Only marks dirty when something changed,
   * so an unrelated event does not repaint anyone.
   */
  fillSidebar(): void {
    const m = this.model;
    const data = this.tryRun(false, (db, ctx) => ({
      // LIVECHAT room:list: the sidebar lists every room the caller can see, joined or not; unread comes from memberships.
      all: listRooms(db, ctx),
      unread: new Map(listMemberships(db, ctx).map((r) => [r.roomId, r.unread])),
      users: this.roomId !== '' ? roomMembers(db, ctx, this.roomId).map((u) => ({ ...u, role: roleOf(db, u.user) })) : [],
      dms: dmThreads(db, ctx),
    }));
    if (!data) return;
    const sel = m.side[m.sideSel];
    const selKey = sel !== undefined ? `${sel.kind}:${sel.label}` : '';
    const side = [newSide(SIDE_HEAD, false, 'TEXT CHANNELS')];
    // LIVECHAT Pin Channel: pinned channels list first, in their joined order.
    const voice = data.all.filter((r) => r.kind === 'voice');
    const text = data.all.filter((r) => r.kind !== 'voice' && (!isStatusRoom(r.name) || r.id === this.roomId)).map((r) => ({ roomId: r.id, name: r.name, unread: data.unread.get(r.id) ?? 0 })); // sidebar-items-builder.ts: voice rooms list under VOICE CHANNELS only
    const rooms = [...text.filter((r) => this.pinned.has(r.roomId)), ...text.filter((r) => !this.pinned.has(r.roomId))];
    for (const r of rooms) {
      const it = newSide(SIDE_ROOM, r.roomId === this.roomId, r.name.slice(0, 36));
      it.id = r.roomId;
      it.unread = r.unread;
      it.open = this.expanded.get(r.roomId) ?? it.open;
      side.push(it);
    }
    // Sysop rule: the default Voice channel is always listed, so a telnet caller sees it exists; joining without media says so.
    if (voice.length > 0) {
      side.push(newSide(SIDE_HEAD, false, 'VOICE CHANNELS'));
      for (const r of voice) {
        const it = newSide(SIDE_ROOM, this.av.call === r.id, r.name.slice(0, 36));
        it.id = r.id;
        it.voice = true;
        side.push(it);
        // LIVECHAT voice-roster.ts: the call's members under its channel, marked while they speak.
        if (this.av.call === r.id) for (const p of this.av.view().participants()) {
          const u = newSide(SIDE_USER, false, p.username.split('@')[0]!.slice(0, 30));
          u.id = String(p.userId);
          u.note = p.isSpeaking ? 'speaking' : '';
          side.push(u);
        }
      }
    }
    if (data.dms.length > 0) {
      side.push(newSide(SIDE_HEAD, false, 'DIRECT MESSAGES'));
      for (const d of data.dms) {
        const it = newSide(SIDE_DM, false, d.peer.slice(0, 38));
        it.id = d.threadId;
        this.dmPeers.set(d.threadId, d.peer);
        it.unread = d.unread;
        side.push(it);
      }
    }
    // Sysop 2026-12-02 ("discord has ... users in a right column", "the users are sorted by role in discord"): the room's
    // members after the channels, under role headers, highest first: SYSOP (the BBS sysop flag), the board's chat roles
    // by position (roleOf), OPS (room op or owner), USERS; members not online last under OFFLINE and grey (a3bd10e).
    // A collapsed active channel hides them, as the inline list did (LIVECHAT sidebar-items-builder).
    const split = side.length;
    if (this.roomId !== '' && this.expanded.get(this.roomId) !== false && data.users.length > 0) {
      const bots = this.bots();
      const rank = (u: (typeof data.users)[number]): [number, string] =>
        !u.online ? [-3, 'OFFLINE'] : u.sysop ? [Infinity, 'SYSOP'] : u.role ? [u.role.position, u.role.name.toUpperCase()] : u.op ? [-1, 'OPS'] : [-2, 'USERS'];
      const groups = new Map<string, { at: number; users: typeof data.users }>();
      for (const u of data.users) { // roomMembers sorts by name; each group keeps that order
        const [at, name] = rank(u), g = groups.get(name) ?? { at, users: [] };
        g.users.push(u); groups.set(name, g);
      }
      for (const [name, g] of [...groups].sort((a, b) => b[1].at - a[1].at)) {
        side.push(newSide(SIDE_HEAD, false, `${name} - ${g.users.length}`));
        for (const u of g.users) {
          const u2 = newSide(SIDE_USER, false, ((bots.has(u.user) ? BOT_PREFIX : '') + u.user.split('@')[0]).slice(0, 38));
          u2.id = u.user; // the full handle: two boards can share a nick
          u2.note = (u.statusText ?? '').slice(0, 14);
          u2.status = !u.online ? 2 : u.status === 'online' && u.active ? 0 : 1; // LIVECHAT: a green O only when online and active, else red
          side.push(u2);
        }
      }
    }
    const same = (a: typeof side, b: typeof m.side): boolean =>
      a.length === b.length && a.every((s, i) => s.kind === b[i].kind && s.label === b[i].label && s.unread === b[i].unread && s.joined === b[i].joined && s.note === b[i].note && s.status === b[i].status && s.open === b[i].open);
    m.atNames = data.users.map((u) => u.user.split('@')[0]!); // before the early return: a collapsed channel's users still change
    if (same(side, m.side)) return;
    m.side = side;
    m.sideSplit = split < side.length ? split : -1;
    m.sideSel = Math.max(0, side.findIndex((s) => `${s.kind}:${s.label}` === selKey));
    this.info.markDirty();
  }

  /** Session-only channel pins and expand/collapse state (LIVECHAT keeps them in client prefs; the hub stores none). */
  readonly pinned = new Set<string>();
  readonly expanded = new Map<string, boolean>();

  /** livechat.c take_replay: a room shows entryHistory (since the marker, at least the newest 100); a DM the newest 30. Numbered like live lines so /reply, /edit and /react reach them. */
  private takeHistory(id: string, dm = false, lastRead = 0): void {
    const rows = this.tryRun(false, (db, ctx) => (dm ? dmHistory(db, ctx, id, { limit: 30 }) : entryHistory(db, ctx, id, lastRead))) ?? [];
    if (rows.length === 0) return;
    this.systemLine(`--- ${rows.length} earlier message${rows.length === 1 ? '' : 's'} ---`);
    const bots = this.bots();
    for (const h of rows) {
      const l = newLine(HISTORY, stamp(h.at), h.user, h.text);
      if (bots.has(h.user)) l.label = BOT_PREFIX + h.user.split('@')[0];
      l.id = h.id;
      l.quote = this.quoteOf(h.replyTo);
      l.number = ++this.msgNumber;
      this.model.addLine(l);
    }
    this.info.markDirty();
  }

  /** LIVECHAT core/reply-quote.ts + send-room-line lookupMessage: a reply quotes its parent as "nick: text", found among
   *  the lines the log holds; a parent not in the log shows no quote, as in LIVECHAT. */
  private quoteOf(replyTo: string): string {
    if (replyTo === '') return '';
    const p = this.model.lines.find((x) => x.id === replyTo && (x.kind === HISTORY || x.kind === LIVE));
    return p ? `${bareNick(p.nick)}: ${p.text}` : '';
  }

  /** livechat.c open_dm: the pane becomes the DM thread; its lines are numbered LIVE lines with ids, as in a room. */
  openDm(thread: string, label: string): void {
    const m = this.model;
    this.dmThread = thread;
    this.dmPeer = this.dmPeers.get(thread) ?? label;
    m.paneLabel = `@${label.slice(0, 30)} - Direct message`;
    m.lines = []; m.scroll = 0; this.msgNumber = 0;
    m.linesChanged();
    this.systemLine(`Direct messages with ${label.slice(0, 24)}`);
    this.takeHistory(thread, true);
  }

  /** livechat.c submit in a DM thread: ae_chat_dm to the peer; the dm event paints the line. */
  private sendDmLine(text: string): void {
    const peer = this.dmPeer, body = { content: text, clientId: newId('pl') };
    this.tryRun(true, (db, ctx) => (this.dmThread.startsWith('dg') ? postDmGroup(db, ctx, { ...body, participants: peer.split(',') }) : postDm(db, ctx, peer, body)));
  }

  /** livechat.c send_room_line: the line goes to the store; the event brings it back on screen. */
  sendRoomLine(text: string, replyTo?: string): string | undefined {
    if (!this.roomId) { this.systemLine('Join a channel first: /join room'); return undefined; }
    return this.tryRun(true, (db, ctx) => postMessage(db, ctx, this.roomId, { content: text, clientId: newId('pl'), ...(replyTo ? { replyTo } : {}) }))?.id;
  }

  /** take_events: the events this session may see since the cursor. */
  take(): void {
    if (this.over.modal === MODAL_RECONNECT) return; // livechat.c do_poll: polling stays off while the dialog is open
    let rows: EventRec[];
    try {
      rows = this.poll();
    } catch {
      // livechat.c do_poll: a failed poll (here the store is closing or unreadable) opens the disconnection dialog
      const o = this.over;
      if (o.modal === MODAL_NONE || o.modal === MODAL_MESSAGE) this.reconnectOpen('Cannot reach the chat server.', 1);
      this.info.markDirty();
      return;
    }
    if (rows.length === 0) return;
    let side = false, seen = false;
    for (const e of rows) {
      this.cursor = e.seq;
      this.event(e);
      if (e.type === 'message' && this.dmThread === '' && this.roomId !== '' && e.room_id === this.roomId) seen = true;
      if (e.type === 'message' || e.type === 'joined' || e.type === 'left' || e.type === 'presence' ||
        e.type === 'room_created' || e.type === 'room_deleted' || e.type === 'dm') side = true;
    }
    if (seen) this.readCurrent();
    if (side) this.fillSidebar();
    this.info.markDirty();
    if (rows.length > 0) this.take();
  }

  /**
   * LIVECHAT core/state.ts: the channel on screen never counts unread (opening it zeroes the count,
   * noteBackgroundMessage counts only other channels), so the room in view is read up to its newest message,
   * the caller's own posts included.
   */
  private readCurrent(): void {
    if (this.roomId !== '') this.tryRun(true, (db, ctx) => markRead(db, ctx, this.roomId, { seq: roomHeadSeq(db, this.roomId) }));
  }

  private poll(): EventRec[] {
    return withAchievementsDb(this.ach, (db) => fetchVisibleEvents(db, this.info.sid, this.info.user, this.cursor, this.info.boardId));
  }

  /** livechat.c reconnect_open; RECONNECT_MAX 3 as the C door. */
  private reconnectOpen(reason: string, attempt: number): void {
    const o = this.over;
    o.modal = MODAL_RECONNECT; o.modalText = reason; o.modalAttempt = attempt; o.modalMax = 3;
  }

  /** livechat.c reconnect_retry: one poll; past the maximum the caller leaves. */
  private reconnectRetry(): void {
    const o = this.over;
    this.systemLine('Attempting to reconnect...');
    try {
      this.poll();
    } catch {
      if (o.modalAttempt >= o.modalMax) {
        o.modal = MODAL_NONE;
        this.note(SYSTEM, 'Maximum reconnection attempts reached. Please restart Partyline.');
        this.model.lines[this.model.lines.length - 1].tone = TK_ALERT;
        this.quit();
      } else this.reconnectOpen('Reconnection failed', o.modalAttempt + 1);
      return;
    }
    o.modal = MODAL_NONE;
    this.note(SYSTEM, 'Reconnected to server!');
    this.model.lines[this.model.lines.length - 1].tone = TK_OK;
    this.take();
  }

  private event(e: EventRec): void {
    if (this.av.event(e)) return;
    const inRoom = this.dmThread === '' && this.roomId !== '' && e.room_id === this.roomId; // livechat.c take_events in_room
    const m = this.model;
    if (e.type === 'canvas') { if (inRoom) this.canvas.event(e.ref, e.text); return; }
    const bot = this.bots().has(e.user) ? BOT_PREFIX + e.user.split('@')[0] : '';
    if (e.type === 'message' && inRoom) {
      const l = newLine(LIVE, stamp(e.at), e.user, e.text);
      l.label = bot;
      l.id = e.ref;
      l.quote = this.quoteOf(e.reply_to);
      l.number = ++this.msgNumber; // livechat.c msg_number: the number a user types in /reply, /react ...
      m.addLine(l);
      m.typing = m.typing.filter((t) => t.nick !== e.user);
      if (!m.isSelf(e.user) && mentionsSelf(m, l)) this.sound('mention');
    } else if ((e.type === 'react' || e.type === 'unreact') && inRoom) {
      // livechat.c take_events: a note line, an activity line, then the counts reloaded from the store.
      const who = this.shown(e).slice(0, 24), emoji = e.text.slice(0, 16);
      m.addLine(newLine(NOTE, '', '', e.type === 'react' ? `[${who} reacted ${emoji}]` : `[${who} removed ${emoji}]`));
      m.addLine(newLine(ACTIVITY_LINE, stamp(e.at), '', `${who}: ${emoji}`));
      const l = m.lines.find((x) => x.id === e.ref);
      const rows = l ? this.tryRun(false, (db, ctx) => reactionRows(db, ctx, e.ref)) : undefined;
      if (l && rows) { l.react = rows.filter((r) => r.count > 0).map((r) => ({ emoji: r.emoji, count: r.count })); m.linesChanged(); }
    } else if (e.type === 'typing' && inRoom && !m.isSelf(e.user)) {
      // livechat.c typing_set: the buffer replaces the row, an empty buffer removes it.
      if (this.showTyping) this.typingSet(e.user, e.text);
    } else if (e.type === 'dm' && this.dmThread !== '' && e.label === this.dmThread) {
      const l = newLine(LIVE, stamp(e.at), e.user, e.text); // livechat.c take_events: a line of the open thread, numbered
      l.label = bot;
      l.id = e.ref;
      l.number = ++this.msgNumber;
      m.addLine(l);
    } else if (e.type === 'dm' && !m.isSelf(e.user)) {
      const group = e.label.startsWith('dg'), who = this.shown(e).slice(0, 24);
      m.addLine(newLine(NOTE, '', '', `[${group ? 'Group DM' : 'DM'} from ${who}]: ${e.text.slice(0, 200)}`));
      m.addLine(newLine(ACTIVITY_LINE, stamp(e.at), '', `${group ? 'Group DM' : 'DM'} from ${who}`));
      this.sound('dm');
    } else if (e.type === 'bbs') {
      this.takeBbsEvent(e);
    } else if ((e.type === 'joined' || e.type === 'left') && inRoom) {
      const joined = e.type === 'joined', who = this.shown(e).slice(0, 24);
      m.addLine(newLine(SYSTEM, '', '', eventSentence(e, who, '')));
      m.addLine(newLine(ACTIVITY_LINE, stamp(e.at), '', `${who} ${joined ? 'joined' : 'left'}`));
    } else if (e.type === 'edit') {
      const l = m.lines.find((x) => x.id === e.ref);
      if (l) { l.text = e.text; l.edited = true; m.linesChanged(); }
    } else if (e.type === 'delete') {
      const i = m.lines.findIndex((x) => x.id === e.ref);
      if (i >= 0) { m.lines.splice(i, 1); m.linesChanged(); }
    } else if (e.type === 'file_shared') {
      // livechat.c shared_add: text is "name|size|kind", the ref is the file id.
      const [name = '', , kind = ''] = e.text.split('|');
      if (e.ref && this.shared.length < 64) {
        this.shared.push({ id: e.ref, name: name.slice(0, 63), kind: kind.slice(0, 11) });
        if (kind === 'image') {
          m.addLine(newLine(SYSTEM, '', '', `${e.user.slice(0, 30)} shared a picture: ${name.slice(0, 60)} (/view)  #${this.shared.length} [PICTURE] ${name.slice(0, 60)}`));
          this.picInsert(e.ref);
        }
        // A terminal cannot play it: name it so the caller knows to watch in web chat.
        else if (kind === 'video') m.addLine(newLine(SYSTEM, '', '', `${e.user.slice(0, 30)} shared a video: ${name.slice(0, 60)} (watch in web chat)  #${this.shared.length} [VIDEO] ${name.slice(0, 60)}`));
        // Any other file: LIVECHAT file-sharing.ts file:shared, a note line and a "File: NAME" activity line.
        else {
          m.addLine(newLine(NOTE, '', '', `[${e.user.slice(0, 30)} shared a file: ${name.slice(0, 60)}]`));
          m.addLine(newLine(ACTIVITY_LINE, stamp(e.at), '', `File: ${name.slice(0, 60)}`));
        }
      }
    } else if (e.type === 'discord_mirror') {
      // Same wording and audience as livechat-host.ts and the board bridge: this board's other callers;
      // the switcher already got "Discord mirror is ON for this board." from /discord.
      if (!m.isSelf(e.user) && e.ref.toUpperCase() === this.info.boardId.toUpperCase())
        m.addLine(newLine(SYSTEM, '', '', `Discord mirror switched ${e.text === '1' ? 'ON' : 'OFF'} for ${e.ref.toUpperCase()}.`));
    } else if (e.type === 'topic' && inRoom) {
      m.paneLabel = `${m.room.slice(0, 40)} - ${e.text.slice(0, 50)}`;
      m.addLine(newLine(SYSTEM, '', '', eventSentence({ type: e.type, text: e.text.slice(0, 200) }, (e.user || 'Someone').slice(0, 24), '')));
    }
  }

  /** livechat.c `shown` (EVENTS index 9): the D7 display label, the bare handle unless two users in the room share it. */
  private shown(e: EventRec): string {
    const users = this.tryRun(false, (db) => memberUsers(db, [e.room_id ?? ''])) ?? [];
    return displayLabels([e.user, ...users], this.bots()).get(e.user) ?? e.user;
  }

  /** The users boards opened as bots (sessions.ts botUsers): their lines and sidebar rows read `[BOT] <handle>`. */
  private bots(): Set<string> {
    return this.tryRun(false, (db) => botUsers(db)) ?? new Set<string>();
  }

  /** LIVECHAT sounds.ts: a cue when /sounds is on. */
  private sound(cue: string): void { if (this.prefs.sounds) this.info.sound?.(cue); }

  /** livechat.c take_bbs_event: the board's login, file, door and notice events, gated by /events. */
  private takeBbsEvent(e: EventRec): void {
    const type = e.ref, user = e.user, node = e.label.slice(0, 6), q = new URLSearchParams(e.text), m = this.model;
    if (user === 'Guest') return;
    const pref = type === 'user_login' || type === 'user_logout' ? 'logins' : type === 'upload' || type === 'download' ? 'files'
      : type === 'door_activity' || type === 'custom_door_event' ? 'doors' : type === 'system_notice' ? 'announcements' : '';
    if (pref !== '' && !this.prefs.events[pref]) return;
    const add = (time: string, tone: number, head: string, bodyTone: number, body: string, pb = false): void => {
      const l = newLine(EVENT, time, '', body);
      l.head = head; l.tone = tone; l.bodyTone = bodyTone; l.pb = pb;
      m.addLine(l);
    };
    const login = type === 'user_login', at = stamp(e.at), head = `* ${user.slice(0, 40)}`;
    if (login || type === 'user_logout') {
      const body = login ? `${user.slice(0, 30)} has logged in (Node ${node})` : `${user.slice(0, 30)} has logged off`;
      add('', TK_DIM, '[EVENT] ', login ? EV_GREEN : EV_RED, body);
      m.addLine(newLine(SYSTEM, '', '', body));
    }
    if (login) add(at, TK_OK, head, 0, ` logged in from ${(q.get('location') || 'Unknown').slice(0, 120)} (Node ${node})`);
    else if (type === 'user_logout') {
      const d = parseInt(q.get('duration') ?? '0', 10) || 0;
      add(at, TK_ACCENT_ALT, head, 0, ` logged out${d !== 0 ? ` after ${Math.trunc(d / 60)}m ${d % 60}s` : ''} (Node ${node})`);
    } else if (type === 'upload' || type === 'download') {
      const up = type === 'upload', n = parseInt(q.get('fileSize') ?? '0', 10) || 0, c = (q.get('conferenceName') ?? '').slice(0, 80);
      const t = Math.trunc((n * 10 + 512) / 1024), kb = n > 0 ? ` (${Math.trunc(t / 10)}.${t % 10}KB)` : '';
      add(at, up ? TK_BAR : TK_ACCENT_ALT, head, 0, ` ${up ? 'uploaded' : 'downloaded'} ${(q.get('fileName') ?? '').slice(0, 100)}${kb}${c === '' ? '' : up ? ' to ' : ' from '}${c}`);
    } else if (type === 'system_notice') {
      const msg = q.get('message') ?? '';
      if (msg !== '') { m.addLine(newLine(SYSTEM, '', '', `*** ${msg.slice(0, 180)} ***`)); this.sound('notification'); }
    } else if (type === 'door_activity') {
      const entered = q.get('action') === 'entered';
      add(at, entered ? EV_GREEN : EV_YELLOW, head, 0, ` ${entered ? 'entered' : 'exited'} door ${(q.get('doorName') ?? '').slice(0, 120)}`);
    } else if (type === 'custom_door_event') {
      const door = q.get('doorName') ?? '', ev = q.get('eventType') || 'event', msg = q.get('message') ?? '';
      const score = ev === 'score' || ev === 'score_submitted', has = (...w: string[]): boolean => w.some((x) => ev.includes(x));
      // livechat_ui.h LC_EV_BLUE 4, LC_EV_CYAN 6, LC_EV_WHITE 7: raw colour numbers the palette passes through.
      let tone = score ? EV_YELLOW : has('create', 'add', 'new') ? EV_GREEN : has('delete', 'remove') ? EV_RED : has('complete', 'done', 'finish') ? 4
        : has('achievement', 'unlock') ? EV_YELLOW : has('update', 'edit', 'move') ? 6 : 7;
      if (ev === 'match_result') tone = TK_ACCENT_ALT;
      add(at, tone, `[${(door || 'Unknown').slice(0, 40)}]`, 0, ` ${user.slice(0, 30)}${ev === 'match_result' ? ' ' : ': '}${(msg || 'No message').slice(0, 150)}`,
        score && q.get('isPersonalBest') === 'true');
    } else add(at, TK_DIM, `* Unknown event: ${type.slice(0, 20)}`, 0, '');
  }

  resize(cols: number, rows: number): void {
    this.model.resize(cols, rows);
    this.cells = this.newCells(cols, rows);
  }
  /** A latin1 caller gets the sixteen colours: our board folds to them for such a caller anyway, a classic AmiExpress folds nothing. */
  private newCells(cols: number, rows: number): Cells {
    return new Cells(cols, rows, this.info.hello.charset === 'utf8' ? null : ANSI16);
  }

  private readonly keys = new KeyDecoder({
    key: (k) => this.key(k),
    mouse: (seq, press) => this.mouse(seq, press),
    legacyMouse: (cb, col, row, release) => this.legacyMouse(cb, col, row, release),
    again: (b) => this.input(Buffer.from([b])),
  });

  /** Bytes to keys (ui_key.h codes): ESC [ A..D, ESC [5~ / [6~, H / F, CR, BS/DEL, Tab, printable latin1. */
  input(bytes: Buffer): void {
    const chunk = bytes.length;
    bytes = bytes.subarray(this.keys.begin(bytes));
    if (this.utf8) {
      // Text goes through the UTF-8 decoder; ESC and any bytes while an ESC
      // sequence is open stay raw so legacy X10 mouse coordinates (which can
      // carry high bytes) still reach the byte-level mouse parser.
      let at = 0;
      while (at < bytes.length && !this.quitting) {
        if (this.keys.open || bytes[at] === 0x1b) {
          this.keys.byte(bytes[at++]);
          continue;
        }
        let end = at;
        while (end < bytes.length && bytes[end] !== 0x1b) end++;
        for (const ch of this.decoder.write(bytes.subarray(at, end))) {
          const cp = ch.codePointAt(0) as number;
          if (cp < 0x80) this.keys.byte(cp);
          else this.insertChar(ch);
          if (this.quitting) break;
        }
        at = end;
      }
    } else this.inputBytes(bytes);
    if (!this.quitting) this.keys.end(chunk);
    if (!this.quitting) this.typingSync();
    this.info.markDirty();
  }

  /** One non-ASCII glyph straight into the input line (no ESC decoding up here). */
  private insertChar(ch: string): void {
    const m = this.model, o = this.over;
    if (o.search) { this.searchKey(ch.codePointAt(0) as number, ch); return; }
    if (o.create) { this.createKey(ch.codePointAt(0) as number, ch); return; }
    if (o.modal !== MODAL_NONE || o.fmt || o.help || o.settings || o.theme || o.view) return;
    if (m.focus === FOCUS_INPUT) this.slashKey(ch.codePointAt(0) as number);
    this.cutSelection();
    if (m.input.length + ch.length < TEXT_MAX) {
      m.input = m.input.slice(0, m.inputCur) + ch + m.input.slice(m.inputCur);
      m.inputCur += ch.length;
      o.slashOff = false;
    }
  }

  private inputBytes(bytes: Buffer): void {
    for (const b of bytes) {
      this.keys.byte(b);
      if (this.quitting) return;
    }
    this.info.markDirty();
  }


  /**
   * X10 and urxvt both carry Cb = 32 + button (+ modifier/motion bits); low bits 3 without
   * the motion bit is a release. Re-spelled as the SGR report mouse() reads.
   */
  private legacyMouse(cb: number, col: number, row: number, release: boolean): void {
    const button = cb - 32;
    const up = release || (button & 0x63) === 3;
    this.mouse(`\x1b[<${button};${col};${row}${up ? 'm' : 'M'}`, !up);
  }

  private quitting = false;

  /** handle_key: modal quit, help, the "/" menu, then the line editor. */
  key(k: number): void {
    const m = this.model, o = this.over;
    if (o.modal === MODAL_QUIT) {
      // Tab / Shift+Tab / Left / Right move the focus and Enter presses it: beyond livechat.c on purpose (sysop 2026-11-25)
      if (k === 9 || k === K_BACKTAB || k === K_LEFT || k === K_RIGHT) { o.modalNo = !o.modalNo; return; }
      if (k === 0x79 || k === 0x59 || (k === K_ENTER && !o.modalNo)) { this.quit(); return; }
      if (k === 0x6e || k === 0x4e || k === K_ESC || k === K_ENTER) o.modal = MODAL_NONE;
      return;
    }
    if (o.modal === MODAL_RECONNECT) { // livechat.c handle_key: R/Enter retries, C/Esc leaves
      if (k === 0x72 || k === 0x52 || k === K_ENTER) this.reconnectRetry();
      else if (k === 0x63 || k === 0x43 || k === K_ESC) this.quit();
      return;
    }
    if (this.canvas.on && o.modal === MODAL_NONE) { // livechat.c handle_key: draw_key first; Ctrl+Q leaves the canvas, then the quit modal
      const r = this.canvas.key(k);
      if (r !== null) this.cells.invalidate();
      if (r === 'left' || r === 'quit') this.savePlace(); // the canvas left itself (Esc, Ctrl+Q): a resume must not reopen it
      if (r !== 'quit') return;
    }
    if (k === 17) { o.modal = MODAL_QUIT; o.modalNo = false; o.modalTitle = 'Quit'; o.modalText = 'Leave the chat?'; return; }
    if (o.fmt) { this.pickKey(k); return; }
    if (o.modal === MODAL_MESSAGE) { if (k === K_ENTER || k === K_ESC || k === 0x20) o.modal = MODAL_NONE; return; }
    if (o.modal === MODAL_PROMPT) { this.promptKey(k); return; }
    if (o.create) { this.createKey(k); return; }
    if (o.theme) { this.themeKey(k); return; }
    if (o.settings) { this.settingsKey(k); return; }
    if (o.search) { this.searchKey(k); return; }
    if (o.view) {
      if (k === K_ESC || k === 0x71) { o.view = false; this.viewKittyClose(); }
      else if (k === K_DOWN && o.viewTop < o.viewText.length - 1) o.viewTop++;
      else if (k === K_UP && o.viewTop > 0) o.viewTop--;
      return;
    }
    if (o.help) {
      if (k === K_ESC || k === 0x71) o.help = false;
      else if (k === K_DOWN) o.helpTop++;
      else if (k === K_UP && o.helpTop > 0) o.helpTop--;
      return;
    }
    if (k === K_ALT_R || k === K_ALT_F || k === K_ALT_L) { this.layoutKey(k); return; } // LIVECHAT screen keys: any focus
    if (k === K_ALT_ENTER) { this.toggleResponsive(); return; }
    if (m.popup) { this.popupKey(k); return; }
    if (k === 0x72 && m.focus !== FOCUS_INPUT && this.av.call !== '') { this.cycleRenderMode(); return; } // LIVECHAT `r`: outside the input, in voice only
    if (m.focus === FOCUS_MENU && this.menuKey(k)) return;
    if (m.focus === FOCUS_SIDEBAR && this.sideKey(k)) return;
    if (m.pick !== '' && this.pickLineKey(k)) return;
    if (m.focus === FOCUS_INPUT && this.slashKey(k)) return;
    if (k === 9 || k === K_BACKTAB) { this.tabKey(k === K_BACKTAB); return; }
    if (k === K_F2) { this.toggleSidebar(); return; }
    if (k === K_F3) { this.switchSideView(); return; }
    const fk = k === K_F6 ? 'Files' : k === K_F7 ? 'Pins' : k === 19 ? 'Settings' : k === 6 ? 'Search' : '';
    if (fk !== '') { this.menuAction(fk); return; } // LIVECHAT F6 / F7 / Ctrl+S / Ctrl+F
    if (k === 1) { // LIVECHAT Ctrl+A: select the whole input
      m.inputAnchor = 0; m.inputCur = m.input.length;
      this.keyboardSelecting = true; this.lastKeyTime = Date.now();
      this.selectSoon();
      return;
    }
    if (k === K_UP || k === K_DOWN) { this.historyKey(k === K_UP); return; }
    if (k === K_F4 || k === 5) { this.openPicker(); return; }
    if (k === K_F1) { o.help = true; o.helpTop = 0; return; }
    if (k === K_PGUP) { m.scroll += 10; return; }
    if (k === K_PGDN) { m.scroll = Math.max(0, m.scroll - 10); return; }
    if (k === K_ENTER) { this.submit(); return; }
    if (k >= K_SLEFT && k <= K_SDOWN) { // textbox.ts: shift extends the selection from where the cursor stood
      if (m.inputAnchor < 0) m.inputAnchor = m.inputCur;
      if (k === K_SLEFT || k === K_SRIGHT) m.inputCur = inputStep(m.input, m.inputCur, k === K_SLEFT ? -1 : 1);
      else m.inputCur = k === K_SHOME || k === K_SUP ? 0 : m.input.length; // one line: up/down reach its ends
      this.keyboardSelecting = true; this.lastKeyTime = Date.now();
      this.selectSoon();
      return;
    }
    if (k === K_F5) { this.openFormat(); return; }
    if ((k === K_LEFT || k === K_RIGHT) && this.keyboardSelecting && m.inputAnchor >= 0 && Date.now() - this.lastKeyTime < 150) {
      // textbox.ts _shouldClearSelection: a plain arrow inside 150ms of a shift arrow is a dropped shift, so it extends.
      m.inputCur = inputStep(m.input, m.inputCur, k === K_LEFT ? -1 : 1);
      this.lastKeyTime = Date.now();
      this.selectSoon();
      return;
    }
    // livechat.c: Esc drops a selection first, then leaves the DM thread for the room
    if (k === K_ESC && m.inputAnchor < 0 && this.dmThread !== '' && this.roomId !== '') { this.joinRoom(this.roomId); return; }
    if (k === K_LEFT || k === K_RIGHT || k === K_HOME || k === K_END || k === K_ESC) this.clearSelection();
    if (k === K_LEFT || k === K_RIGHT) { m.inputCur = inputStep(m.input, m.inputCur, k === K_LEFT ? -1 : 1); return; }
    if (k === K_HOME) { m.inputCur = 0; return; }
    if (k === K_END) { m.inputCur = m.input.length; return; }
    if (k === 8 || k === K_DEL) {
      if (this.cutSelection()) { o.slashOff = false; return; }
      if (k === K_DEL) { if (m.inputCur < m.input.length) m.input = m.input.slice(0, m.inputCur) + m.input.slice(m.inputCur + 1); }
      else if (m.inputCur > 0) { m.input = m.input.slice(0, m.inputCur - 1) + m.input.slice(m.inputCur); m.inputCur--; }
      o.slashOff = false;
      return;
    }
    if (k >= 0x20 && k < 0x100) this.cutSelection();
    if (k >= 0x20 && k < 0x100 && m.input.length < TEXT_MAX) {
      m.input = m.input.slice(0, m.inputCur) + String.fromCharCode(k) + m.input.slice(m.inputCur);
      m.inputCur++;
      o.slashOff = false;
    }
  }

  /** emoji_show: the picker over the chat, on the first category. */
  openPicker(): void {
    const o = this.over;
    o.fmt = true; o.pickFmt = false; o.pickItems = allEmoji(this); o.pickCat = o.pickItem = o.pickTop = o.pickPane = 0;
  }

  /** LIVECHAT openFormatPicker: with text selected, the format picker over the chat; the selection is kept to wrap on apply. */
  openFormat(): void {
    const m = this.model, o = this.over;
    this.selectTimer = clearTimeout(this.selectTimer) as undefined;
    if (m.inputAnchor < 0 || m.inputAnchor === m.inputCur || o.fmt) return;
    const { start, end } = inputSelRange(m.input, m.inputAnchor, m.inputCur); // textbox.ts getSelection: markers trimmed off
    o.pickSel = { start, end, text: m.input.slice(start, end) };
    o.fmt = true; o.pickFmt = true; o.pickItems = formatItems(); o.pickCat = o.pickItem = o.pickTop = o.pickPane = 0;
  }

  /** textbox.ts: a keyboard selection opens the format picker once the keys rest (LIVECHAT inputBox 'select'). */
  private selectSoon(): void {
    clearTimeout(this.selectTimer);
    this.selectTimer = setTimeout(() => { this.selectTimer = undefined; this.openFormat(); this.info.markDirty(); }, 500);
    this.selectTimer.unref?.();
  }

  private selectTimer: ReturnType<typeof setTimeout> | undefined;
  private inputDrag = false;

  private clearSelection(): void {
    this.model.inputAnchor = -1;
    this.keyboardSelecting = false;
    this.selectTimer = clearTimeout(this.selectTimer) as undefined;
  }

  /** Deletes the selected text, the cursor at its start; false with nothing selected. */
  private cutSelection(): boolean {
    const m = this.model, a = m.inputAnchor;
    if (a < 0 || a === m.inputCur) { this.clearSelection(); return false; }
    const start = Math.min(a, m.inputCur), end = Math.max(a, m.inputCur);
    m.input = m.input.slice(0, start) + m.input.slice(end);
    m.inputCur = start;
    this.clearSelection();
    return true;
  }

  /** fmt_key: the picker owns every key while it is shown; Enter on an item inserts its code and a space (emoji_apply). */
  private pickKey(k: number): void {
    const m = this.model, o = this.over;
    if (k === K_UP || k === 0x6b) pickMove(o, -1);
    else if (k === K_DOWN || k === 0x6a) pickMove(o, 1);
    else if (k === 9 || k === K_BACKTAB) o.pickPane ^= 1;
    else if (k === K_ESC || k === 0x71) o.fmt = false; // q: classic AmiExpress keeps Esc from doors
    else if (k === K_ENTER) {
      if (o.pickPane === 0) { o.pickPane = 1; return; }
      this.pickApply();
    }
  }

  /** emoji_apply: close the picker and append the selected code and a space to the input. */
  private pickApply(): void {
    const m = this.model, o = this.over;
    o.fmt = false;
    const e = pickList(o)[o.pickItem];
    if (!e) return;
    if (o.pickFmt && e.wrap) { // LIVECHAT applyFormat: the snapshot if the input still holds it there, else the first match
      const { start: s0, end, text } = o.pickSel;
      const start = m.input.slice(s0, end) === text ? s0 : m.input.indexOf(text);
      if (start < 0) return;
      const wrapped = e.wrap(text);
      m.input = m.input.slice(0, start) + wrapped + m.input.slice(start + text.length);
      m.inputCur = start + wrapped.length;
      this.clearSelection();
      return;
    }
    if (m.input.length + e.code.length + 1 >= TEXT_MAX) { this.systemLine('The emoji does not fit the input'); return; }
    m.input = `${m.input}${e.code} `;
    m.inputCur = m.input.length;
  }

  /** The mouse (livechat.c): a wheel step moves the chat three lines; with the picker on top a left press selects, a press on the
   *  selected row or category enters it, [X] closes, and a left press outside closes. Releases and motion carry nothing. */
  private mouse(seq: string, press: boolean): void {
    const f = /^\x1b\[<(\d+);(\d+);(\d+)$/.exec(seq.slice(0, -1));
    if (!f) return;
    const b = Number(f[1]), m = this.model, o = this.over, d = this.drawState;
    const row = Number(f[3]) - 1, col = Number(f[2]) - 1;
    if (this.canvas.on && o.modal === MODAL_NONE) { if (b < 64) this.canvas.mouse(b, row, col, press, d); return; }
    if (b >= 64) {
      if (b >= 66) return;
      const up = b === 64;
      if (d.hits.at(row, col).id === HIT_SIDEBAR) { this.sideMove(up ? -2 : 2); this.sideJoin(false); }
      else m.scroll = Math.max(0, Math.min(d.barRows > 0 ? d.barSpan : 0, m.scroll + (up ? 3 : -3)));
      return;
    }
    if (this.barDrag) { // the thumb follows the pointer until the button comes up
      if (!press) this.barDrag = false;
      else if (b >= 32) { if ((b & 3) !== 3) { const sc = d.scrollAt(row); if (sc >= 0) m.scroll = sc; } else this.barDrag = false; }
      if (!(press && b < 32)) return;
      this.barDrag = false;
    }
    if (this.inputDrag) { // textbox.ts mousemove/mouseup: the drag extends the selection; a release with text selected opens the format picker
      if (b >= 32 && press) { m.inputCur = this.inputAt(col); return; }
      if (!press) {
        this.inputDrag = false;
        m.inputCur = this.inputAt(col);
        if (m.inputAnchor === m.inputCur) m.inputAnchor = -1; else this.openFormat();
        return;
      }
      this.inputDrag = false;
    }
    if (b >= 32 && (b & 3) === 3 && !o.fmt) { // ?1003 motion: LIVECHAT hover moves between menus and rows; over a message it shows the reaction strip
      const h = d.hits.at(row, col);
      const r = row - d.chatBody;
      m.hover = m.menu < 0 && !m.popup && (h.id === HIT_CHAT || h.id === HIT_REACT) && r >= 0 && r < d.chatRowLine.length ? d.chatRowLine[r] : -1;
      m.sideHover = m.menu >= 0 || m.popup ? -1 : h.id === HIT_SIDEBAR ? h.dr : h.id === HIT_USTRIP ? d.ustripSide : -1;
      if (m.menu >= 0 && h.id === HIT_MENU) {
        const k = MENU_COL.findIndex((c, i) => col >= c && col < c + MENU_LABELS[i].length);
        if (k >= 0 && k !== m.menu) { m.menu = k; m.menuSel = 0; }
      } else if (m.menu >= 0 && h.id === HIT_DROPDOWN && menuItems(m.menu, m.chatView)[h.dr] !== '---') m.menuSel = h.dr;
      else if (m.popup && h.id === HIT_POPUP && m.popup.items[h.dr] !== '---') m.popup.sel = h.dr;
      return;
    }
    if (!press || b >= 32) return;
    if (!o.fmt) { this.mousePress(row, col, b & 3); return; }
    const h = d.hits.at(row, col), button = b & 3;
    if (h.id === HIT_FMT_CLOSE) { o.fmt = false; return; }
    if (h.id === HIT_FMT_CAT && h.dr < pickCats(o).length) {
      if (h.dr === o.pickCat) { o.pickPane = 1; return; }
      o.pickPane = 0; pickMove(o, h.dr - o.pickCat);
    } else if (h.id === HIT_FMT_ITEM) {
      const item = h.dr + o.pickTop;
      if (item >= pickList(o).length) return;
      if (o.pickPane === 1 && item === o.pickItem) { this.pickApply(); return; }
      o.pickPane = 1; pickMove(o, item - o.pickItem);
    } else if (h.id !== HIT_FMT && button === 0) o.fmt = false;
  }

  private barDrag = false;

  /** A click on the action strip, through the typed commands: a reaction toggles yours (/react, /unreact), + opens the picker
   *  on /react n, Reply fills /reply n, More opens the message's context menu (LINE_MENU). */
  private stripPress(dc: number, row: number, col: number): void {
    const d = this.drawState, l = this.model.lines[d.stripLine], k = d.stripAt.filter((x) => x <= dc).length - 1;
    if (!l || l.number <= 0 || k < 0) return;
    if (k === STRIP_PICK) { this.fillInput(`/react ${l.number} `); this.openPicker(); return; }
    if (k === STRIP_REPLY) { this.fillInput(`/reply ${l.number} `); return; }
    if (k === STRIP_MORE) { this.popupOpen(LINE_MENU, row, col, { line: l }); return; }
    const e = HOVER_REACTS[k], mine = this.tryRun(false, (db, ctx) => reactionRows(db, ctx, l.id))?.some((r) => r.emoji === e && r.mine);
    this.runLine(mine ? `/unreact ${e} ${l.number}` : `/react ${l.number} ${e}`);
  }

  /** side_move: step the sidebar selection over rows that are not headings or blanks. */
  private sideMove(step: number): void {
    const m = this.model, ok = (i: number): boolean => i >= 0 && i < m.side.length && m.side[i].kind !== SIDE_HEAD && m.side[i].kind !== SIDE_BLANK;
    let i = m.sideSel + step;
    while (i >= 0 && i < m.side.length && !ok(i)) i += step;
    if (ok(i)) m.sideSel = i;
  }

  /** handle_mouse for a press with no picker on top: context popup, menu bar, dropdown, status line, input, scrollbar,
   *  chat (right-click menu) and sidebar (rooms join, users open their menu, right-click opens either menu). */
  private mousePress(row: number, col: number, button: number): void {
    const m = this.model, o = this.over, h = this.drawState.hits.at(row, col);
    if (o.modal === MODAL_MESSAGE) { if (h.id === HIT_OK || h.id !== HIT_MODAL) o.modal = MODAL_NONE; return; }
    if (o.modal === MODAL_QUIT) { if (h.id === HIT_YES) this.quit(); else if (h.id === HIT_NO) o.modal = MODAL_NONE; return; }
    if (o.modal === MODAL_RECONNECT) { if (h.id === HIT_YES) this.reconnectRetry(); else if (h.id === HIT_NO) this.quit(); return; }
    if (o.create) { // a click focuses a field or a Type choice; a box toggles, a button presses
      if (h.id >= HIT_CREATE_KIND && h.id < HIT_CREATE_KIND + CREATE_KINDS.length) { o.createField = CF_KIND; o.createKind = h.id - HIT_CREATE_KIND; }
      else if (h.id >= HIT_CREATE_F && h.id < HIT_CREATE_F + CF_COUNT) { o.createField = h.id - HIT_CREATE_F; if (o.createField >= CF_PRIVATE) this.createPress(o.createField); }
      return;
    }
    if (o.theme) { if (h.id === HIT_THEME_ROW && o.themeFirst + h.dr < THEMES.length) this.themeShow(o.themeFirst + h.dr); return; }
    if (o.settings) { if (h.id === HIT_SETTINGS_ROW && h.dr < 64 && o.setItemAt[h.dr] >= 0) this.settingsPick(o.setItemAt[h.dr]); return; }
    if (o.search) { // a click on a field focuses it; a click on a result selects it, a second click on the selected one jumps
      const k = o.searchTop + h.dr;
      if (h.id === HIT_SEARCH_Q) o.searchField = 0;
      else if (h.id === HIT_SEARCH_USER) o.searchField = 1;
      else if (h.id === HIT_SEARCH_ROW && k < o.searchRows.length) { if (k === o.searchSel) this.searchJump(); else o.searchSel = k; }
      return;
    }
    if (o.modal !== MODAL_NONE || o.help || o.view) return;
    if (m.popup) { // LIVECHAT context menu: a click on a row picks it, a click elsewhere closes it
      if (h.id === HIT_POPUP) this.popupPick(h.dr); else this.popupClose();
      return;
    }
    if (h.id === HIT_MENU) {
      const k = MENU_COL.findIndex((c, i) => col >= c && col < c + MENU_LABELS[i].length);
      if (k >= 0) { m.menu = k; m.menuSel = 0; m.focus = FOCUS_MENU; return; }
    }
    if (h.id === HIT_DROPDOWN && m.menu >= 0 && h.dr < menuItems(m.menu, m.chatView).length) {
      const it = menuItems(m.menu, m.chatView)[h.dr];
      if (it === '---') return;
      m.menu = -1; m.focus = FOCUS_INPUT;
      this.menuAction(it);
      return;
    }
    if (m.focus === FOCUS_MENU) { m.menu = -1; m.focus = FOCUS_INPUT; }
    const tile = button === 2 && this.av.call !== '' ? this.av.view().tileAt(row, col) : undefined;
    if (tile !== undefined) { this.streamMenu(tile, row, col); return; } // LIVECHAT onTileRightClick
    if (h.id === HIT_STATUS) m.sidebarHidden = false;
    else if (h.id === HIT_INPUT) {
      m.focus = FOCUS_INPUT;
      const d = this.drawState;
      if (button === 2) { this.openFormat(); return; } // LIVECHAT: right-click with text selected
      if (button !== 0) return;
      if (d.inputW < this.cells.cols && col >= d.inputW) { this.openPicker(); return; } // the :D button
      this.clearSelection();
      m.inputCur = m.inputAnchor = this.inputAt(col); // textbox.ts mousedown: cursor and selection start at the click
      this.inputDrag = true;
    }
    else if (h.id === HIT_REACT && button === 0) this.stripPress(h.dc, row, col);
    else if (h.id === HIT_USTRIP && button === 0) this.userStripPress(h.dc, row, col);
    else if (h.id === HIT_VOICE && button === 0) this.menuAction(VOICE_PANEL_ROWS[h.dr] ?? ''); // the same path as the Voice menu rows
    else if (h.id === HIT_SCROLLBAR) {
      const sc = this.drawState.scrollAt(row);
      if (sc >= 0) m.scroll = sc;
      this.barDrag = button === 0;
    } else if (h.id === HIT_CHAT && button === 2) {
      const r = row - this.drawState.chatBody, li = r >= 0 && r < this.drawState.chatRowLine.length ? this.drawState.chatRowLine[r] : -1;
      const line = li >= 0 ? m.lines[li] : undefined;
      if (line && line.number > 0) this.popupOpen(LINE_MENU, row, col, { line });
      else this.systemLine('Right-click on a message first.');
    } else if (h.id === HIT_SIDEBAR && h.dr < m.side.length && m.side[h.dr].kind !== SIDE_HEAD && m.side[h.dr].kind !== SIDE_BLANK) {
      m.sideSel = h.dr;
      const it = m.side[h.dr];
      if (it.kind === SIDE_USER || button === 2) this.sideMenu(row, col); // LIVECHAT: selecting a user opens the user menu
      else this.sideJoin();
    }
  }

  /** Sent lines; a room line keeps its message id so a recalled line edits that message (LIVECHAT Up-arrow edit). */
  private history: { text: string; id?: string }[] = [];
  private histPos = -1;
  private histSaved = '';
  private atCycle: AtCycle | null = null;
  private keyboardSelecting = false;
  private lastKeyTime = 0;
  private anyMotion = false;
  private osc = '';
  private popupCtx: PopupCtx = {};
  private invited = false;

  /** LIVECHAT input-history.ts (100 lines): Up on an empty line edits my last post (Discord); Up again there leaves the
   *  edit with the line empty and starts message pick (server.ts picker Up, registered after history). With no own post
   *  Up on an empty line picks at once. Otherwise Up/Down step through sent lines. */
  private historyKey(up: boolean): void {
    const m = this.model;
    if (up) {
      const lastOwn = this.history.map((h) => h.id !== undefined).lastIndexOf(true);
      if (this.histPos >= 0 && this.histPos === lastOwn && this.histSaved === '') {
        this.histPos = -1; m.input = ''; m.inputCur = 0; m.editing = false; this.clearSelection();
        if (!m.pickStart()) this.systemLine('No messages to pick.');
        return;
      }
      if (m.input === '' && this.histPos < 0) {
        if (lastOwn < 0) { if (!m.pickStart()) this.systemLine('No messages to pick.'); return; }
        this.histSaved = ''; this.histPos = lastOwn;
        m.input = this.history[lastOwn].text; m.editing = true; m.inputCur = m.input.length;
        this.clearSelection();
        return;
      }
      if (this.history.length === 0) return;
      if (this.histPos < 0) { this.histSaved = m.input; this.histPos = this.history.length; }
      if (this.histPos > 0) this.histPos--;
      m.input = this.history[this.histPos].text; m.editing = true;
    } else {
      if (this.histPos < 0) return;
      if (++this.histPos >= this.history.length) { this.histPos = -1; m.input = this.histSaved; m.editing = false; } else m.input = this.history[this.histPos].text;
    }
    m.inputCur = m.input.length;
    this.clearSelection();
  }

  /** LIVECHAT message pick (kind 'menu'): Up/Down step, Enter opens the picked message's context menu at the chat's
   *  top left (server.ts onConfirm showContextMenu 'chat'), Esc leaves; other keys leave and type. */
  private pickLineKey(k: number): boolean {
    const m = this.model;
    if (k === K_UP || k === K_DOWN) { m.pickMove(k === K_UP ? -1 : 1); return true; }
    if (k === K_ENTER) {
      const line = m.lines[m.pickIndex()];
      m.pickStop();
      if (line) this.popupOpen(LINE_MENU, this.drawState.chatBody + 1, this.drawState.chatLeft + 1, { line });
      return true;
    }
    m.pickStop();
    return k === K_ESC;
  }

  /** LIVECHAT Tab: complete @name first, else move focus input, sidebar, menu bar (Shift+Tab goes back). */
  private tabKey(back: boolean): void {
    const m = this.model;
    if (!back && m.focus === FOCUS_INPUT) {
      const r = completeAtMention(m.input, this.userNames(), this.atCycle);
      if (r) { m.input = r.value; m.inputCur = r.value.length; this.atCycle = r.cycle; this.clearSelection(); return; }
    }
    const order = m.sidebarWidth() > 0 ? [FOCUS_INPUT, FOCUS_SIDEBAR, FOCUS_MENU] : [FOCUS_INPUT, FOCUS_MENU];
    const next = order[(Math.max(0, order.indexOf(m.focus)) + (back ? order.length - 1 : 1)) % order.length];
    m.focus = next; m.menu = next === FOCUS_MENU ? 0 : -1; m.menuSel = 0;
    if (next === FOCUS_SIDEBAR && m.side[m.sideSel]?.kind !== SIDE_ROOM && m.side[m.sideSel]?.kind !== SIDE_USER) { m.sideSel = -1; this.sideMove(1); if (m.sideSel < 0) m.sideSel = 0; }
  }

  private userNames(): string[] { return this.model.atNames; }

  /** LIVECHAT menu bar keys: Left/Right change menu, Up/Down the row, Enter runs it, Esc closes. */
  private menuKey(k: number): boolean {
    const m = this.model, n = menuCount(m.inCall);
    if (m.menu < 0) m.menu = 0;
    if (k === K_LEFT || k === K_RIGHT) { m.menu = (m.menu + (k === K_LEFT ? n - 1 : 1)) % n; m.menuSel = 0; return true; }
    if (k === K_UP || k === K_DOWN) {
      const it = menuItems(m.menu, m.chatView), c = it.length;
      do m.menuSel = (m.menuSel + (k === K_UP ? c - 1 : 1)) % c; while (it[m.menuSel] === '---');
      return true;
    }
    if (k === K_ENTER) { const it = menuItems(m.menu, m.chatView)[m.menuSel]; m.menu = -1; m.focus = FOCUS_INPUT; this.menuAction(it); return true; }
    if (k === K_ESC) { m.menu = -1; m.focus = FOCUS_INPUT; return true; }
    return false;
  }

  /** LIVECHAT sidebar keys: Up/Down move, Enter joins a channel or opens a user's menu, Esc goes back to the input. */
  private sideKey(k: number): boolean {
    const m = this.model;
    if (k === K_UP || k === K_DOWN) { this.sideMove(k === K_UP ? -1 : 1); return true; }
    if (k === K_ENTER) {
      // Up/Down picks a user row and draws its strip; Enter opens every user action, the strip's buttons included.
      if (m.side[m.sideSel]?.kind === SIDE_USER) { const at = this.hitAt(HIT_SIDEBAR, m.sideSel); this.sideMenu(at.row, at.col, true); } else { this.sideJoin(); m.focus = FOCUS_INPUT; }
      return true;
    }
    if (k === K_ESC) { m.focus = FOCUS_INPUT; return true; }
    return false;
  }

  /** Where a hit region row was drawn, for menus opened from the keyboard. */
  private hitAt(id: number, dr: number): { row: number; col: number } {
    const d = this.drawState;
    for (let r = 0; r < this.cells.rows; r++) for (let c = 0; c < this.cells.cols; c++) { const h = d.hits.at(r, c); if (h.id === id && h.dr === dr) return { row: r, col: c }; }
    return { row: 2, col: 0 };
  }

  /** May the caller apply `perm` to `user` in this room (chat/permissions requireMod, the check the command itself makes)? */
  private may(perm: 'kick' | 'ban' | 'mute' | 'topic', user: string): boolean {
    try { this.run(false, (db, ctx) => requireMod(db, getRoom(db, this.roomId), ctx, perm, user)); return true; } catch { return false; }
  }

  /** A sidebar user's actions: `strip` the buttons its row strip shows at this sidebar width, `rest` the More list. */
  private userActions(user: string): { strip: string[]; rest: string[]; all: string[] } {
    const sysop = this.tryRun(false, (_db, ctx) => ctx.sysop || ctx.admin) === true;
    // LIVECHAT core/mute-list.ts muteMenuLabels: an applied level reads Unmute / Unignore / Unblock. Partyline's Ignore
    // and Block are the one server ignore list, so both flip together; Mute is the room moderation mute.
    const ignored = this.tryRun(false, (db, ctx) => listIgnores(db, ctx).some((r) => r.user.toLowerCase() === user.toLowerCase())) === true;
    const muted = this.tryRun(false, (db) => { try { requireNotMuted(db, this.roomId, user); return false; } catch { return true; } }) === true;
    const mute = sysop || this.may('mute', user) ? [muted ? 'Unmute User' : 'Mute User'] : [];
    const invite = this.may('topic', user) ? ['Invite'] : [];
    const ops = [...(sysop || this.may('kick', user) ? ['Kick User'] : []), ...(sysop || this.may('ban', user) ? ['Ban User'] : [])];
    const all = ['View Profile', 'Send Message', 'Whois', '---', 'Mention', 'Add Note', 'View History', '---',
      ...mute, ignored ? 'Unignore' : 'Ignore', ignored ? 'Unblock' : 'Block', ...invite, ...(ops.length ? ['---', ...ops] : [])];
    const cand = ['Send Message', ...mute, ignored ? 'Unignore' : 'Ignore', 'View Profile', ...invite, ...ops];
    const pn = this.model.panes(), inner = ((pn.users ?? pn.side)?.w ?? 2) - 2; // users sit in the user column when it shows
    const strip = userStripFit(cand, true, inner); // Whois, Mention, Add Note, View History and Block always stay in More
    const rest = all.filter((r) => !strip.includes(r)).filter((r, i, a) => r !== '---' || (i > 0 && i < a.length - 1 && a[i - 1] !== '---'));
    return { strip, rest, all };
  }

  /** The user strip to draw: the hovered user row, else the picked one while the sidebar has focus; never the caller's own row. */
  private userStripNow(): void {
    const m = this.model, i = m.sideHover >= 0 ? m.sideHover : m.focus === FOCUS_SIDEBAR ? m.sideSel : -1, it = m.side[i];
    m.userStrip = null;
    if (!it || it.kind !== SIDE_USER || m.menu >= 0 || m.popup || m.isSelfHandle(it.id ?? it.label)) return;
    const { strip, rest } = this.userActions(it.id ?? it.label);
    m.userStrip = { side: i, items: strip, more: rest.length > 0 };
  }

  /** A click on the user strip: a button runs its user-menu row, More opens the rest of the user menu. */
  private userStripPress(dc: number, row: number, col: number): void {
    const d = this.drawState, it = this.model.side[d.ustripSide], k = d.ustripAt.filter((x) => x <= dc).length - 1;
    if (!it || k < 0) return;
    this.model.sideSel = d.ustripSide;
    const user = it.id ?? it.label, { strip, rest } = this.userActions(user);
    if (k >= strip.length) { this.popupOpen(rest, row, col, { user }); return; }
    this.popupOpen([strip[k]], row, col, { user });
    this.popupPick(0);
  }

  /** LIVECHAT channel and user context menus for the selected sidebar row; a user row's list leaves out its strip buttons
   *  unless `all` (Enter from the keyboard, which has no strip to click). */
  private sideMenu(row: number, col: number, all = false): void {
    const it = this.model.side[this.model.sideSel];
    if (!it) return;
    const sysop = this.tryRun(false, (_db, ctx) => ctx.sysop) === true;
    if (it.kind === SIDE_USER) {
      if (this.model.isSelfHandle(it.id ?? it.label)) return; // LIVECHAT userList select/rightclick skip the caller's own row
      // LIVECHAT server.ts openUserMenuAtRow gets the row's full username (sidebar-items-builder.ts u.username), not the shown nick.
      const user = it.id ?? it.label, a = this.userActions(user);
      this.popupOpen(all ? a.all : a.rest, row, col, { user });
    } else if (it.kind === SIDE_ROOM) {
      const items = ['Join', 'Leave', 'Info', 'Expand/Collapse', '---', it.id !== undefined && this.pinned.has(it.id) ? 'Unpin Channel' : 'Pin Channel'];
      this.popupOpen(sysop ? [...items, 'Clear History', 'Archive', 'Delete Channel'] : items, row, col, { roomId: it.id, user: it.label });
    }
  }

  private popupOpen(items: string[], row: number, col: number, ctx: PopupCtx): void {
    this.model.popup = { items, row, col, sel: 0 };
    this.popupCtx = ctx;
  }

  private popupClose(): void { this.model.popup = null; this.popupCtx = {}; }

  private popupKey(k: number): void {
    const pu = this.model.popup;
    if (!pu) return;
    if (k === K_UP || k === K_DOWN) {
      const n = pu.items.length;
      do pu.sel = (pu.sel + (k === K_UP ? n - 1 : 1)) % n; while (pu.items[pu.sel] === '---');
    } else if (k === K_ENTER) this.popupPick(pu.sel);
    else this.popupClose();
  }

  /** LIVECHAT context-menus.ts actions, routed through the Partyline commands. */
  private popupPick(i: number): void {
    const item = this.model.popup?.items[i];
    if (item === undefined || item === '---') return;
    const { line, user = '', roomId, pick } = this.popupCtx, m = this.model;
    this.popupClose();
    m.focus = FOCUS_INPUT;
    // The Voice row's Leave: its channel labels carry '#', so a room cannot read as Leave.
    if (pick?.cmd === 'mic') { this.runLine(`/mic ${i + 1}`); return; } // a radio row's label is not the number /mic takes
    if (pick) { const t = pick.cmd === 'voice join' && item === 'Leave' ? '/voice leave' : `/${pick.cmd} ${pick.sigil}${item}`; if (pick.run) this.runLine(t); else this.fillInput(`${t} `); return; }
    const n = line?.number ?? 0;
    switch (item) {
      case 'Reply': this.fillInput(`/reply ${n} `); return;
      case 'Copy Text': this.osc = `\x1b]52;c;${Buffer.from(line?.text ?? '', 'utf8').toString('base64')}\x07`; this.systemLine('Copied to clipboard.'); return;
      case 'Thread': this.fillInput(`/thread ${n} `); return;
      case 'Pin Message': this.runLine(`/pin ${n}`); return;
      case 'Unpin Message': this.runLine(`/unpin ${n}`); return;
      case 'Edit': this.fillInput(`/edit ${n} ${line?.text ?? ''}`); return;
      case 'Delete': this.runLine(`/deletemsg ${n}`); return;
      case 'View Profile': this.profileOverlay(user); return;
      case 'Focus (Fullscreen)': this.av.view().focus(user); this.systemLine(`Focused stream: user ${user}`); return; // server.ts onFocusTile
      case 'Hide Stream': this.av.view().hide(user); this.systemLine(`Hidden stream for user ${user} (rejoin voice to restore).`); return;
      case 'Mute Audio': this.av.mutedRemote.add(user); this.systemLine(`Muted remote audio for user ${user}`); return;
      case 'Whois': this.runLine(`/whois ${user}`); return;
      case 'Send Message': this.fillInput(`/msg @${user} `); return; // msg_typed takes @-prefixed targets only
      case 'Add Note': this.promptOpen(`Note about ${user}:`, `/note ${user} `); return;
      case 'Mention': m.input = `@${user} ${m.input}`; m.inputCur = m.input.length; return;
      case 'View History': {
        // The hub store, not the pane: a message scrolled off or sent before this caller joined still counts.
        const mine = this.tryRun(false, (db, ctx) => userHistory(db, ctx, user, { room: this.roomId }));
        if (!mine) return;
        if (mine.length === 0) { this.systemLine(`No recent messages from ${user}.`); return; }
        this.systemLine(`--- recent messages from ${user} ---`);
        for (const h of mine) this.systemLine(`${h.user.split('@')[0]}: ${h.text}`);
        return;
      }
      case 'Mute User': this.runLine(`/mute ${user}`); return;
      case 'Ignore': case 'Block': this.runLine(`/ignore ${user}`); return; // LIVECHAT Block is the server-side ignore
      case 'Unmute User': this.runLine(`/unmute ${user}`); return;
      case 'Unignore': case 'Unblock': this.runLine(`/unignore ${user}`); return;
      case 'Info': this.systemLine(`Channel: ${user}`); return;
      case 'Expand/Collapse': {
        const it = m.side.find((s) => s.kind === SIDE_ROOM && s.id === roomId);
        if (it && roomId !== undefined) { it.open = !it.open; this.expanded.set(roomId, it.open); }
        return;
      }
      case 'Pin Channel': case 'Unpin Channel':
        if (roomId === undefined) return;
        if (this.pinned.delete(roomId)) this.systemLine(`Unpinned ${user}`); else { this.pinned.add(roomId); this.systemLine(`Pinned ${user}`); }
        this.prefsSave();
        this.fillSidebar();
        return;
      case 'Clear History': this.runLine(`/clear-room ${roomId ?? ''}`); return;
      case 'Delete Channel': this.runLine(`/delete ${roomId ?? ''}`); return;
      case 'Archive': this.runLine(`/archive-room ${roomId ?? ''}`); return;
      case 'Mark Unread': this.runLine('/mark-unread'); this.fillSidebar(); return;
      case 'Kick User': this.runLine(`/kick ${user}`); return;
      case 'Ban User': this.runLine(`/ban ${user}`); return;
      case 'Invite': this.runLine(`/invite @${user}`); return;
      case 'Join': if (roomId !== undefined && roomId !== this.roomId) this.joinRoom(roomId); return;
      case 'Leave': // Sysop 2026-12-02: Leave on the call's channel ends the call (camera and mic) like /voice leave.
      {
        const inCall = roomId !== undefined && roomId === this.av.call;
        if (inCall) this.runLine('/voice leave');
        if (roomId === this.roomId) this.runLine('/leave'); else if (!inCall) this.systemLine(`You are not in #${user}.`);
        return;
      }
      default: this.systemLine(`${item} is not on Partyline yet.`);
    }
  }

  /** The live state behind a menu checkbox row (draw.ts checkRow); undefined for a plain row. */
  private menuChecked(label: string): boolean | undefined {
    if (label === 'Toggle Sidebar (F2)') return !this.model.sidebarHidden;
    if (label === 'Deafen') return this.av.deaf;
    if (label === 'Mute Microphone') return this.av.muted;
    if (label === CAMERA_ROW) return this.av.video;
    if (label === 'Responsive Layout (Alt+Enter)') return this.wide;
    switch (MENU_COMMAND.get(label)) {
      case 'sounds': return this.prefs.sounds;
      case 'compact': return this.model.compact;
      case 'timestamps': return this.model.timestamps;
      default: return undefined;
    }
  }

  /** The menu bar's items and their function keys (LIVECHAT menu-bar.ts handlers). */
  private menuAction(label: string): void {
    const o = this.over, cmd = MENU_COMMAND.get(label);
    if (cmd !== undefined) { this.commandRow(cmd); return; }
    switch (label.replace(/ \(.*\)$/, '')) {
      case 'Help': case 'Keyboard Shortcuts': o.help = true; o.helpTop = 0; return;
      case 'Channels / Users': this.switchSideView(); return;
      case 'Cycle Render Mode':
        if (this.av.call === '') { this.systemLine('Render mode applies to the webcam stream \u2014 join a voice channel first.'); return; }
        this.cycleRenderMode();
        return;
      case 'Video Focus / Grid': // server.ts onToggleView
        if (this.av.call === '' || !this.av.view().gridShown) { this.systemLine('Video grid not active \u2014 join a voice channel and enable video.'); return; }
        this.systemLine(`View: ${this.av.view().toggleView() === 'speaker' ? 'Fullscreen (focus)' : 'Grid (split)'}`);
        return;
      case 'Channel List': case 'Toggle Sidebar': this.toggleSidebar(); return;
      case 'Next Channel': this.nextChannel(); return;
      case 'Join Channel...': this.fillInput('/join '); return;
      case 'Leave Channel': this.runLine('/leave'); return;
      case 'Emoji': this.openPicker(); return;
      case 'Files': this.runLine('/files'); return;
      case 'Pins': this.runLine('/pinned'); return;
      case 'Search': this.searchOpen(); return;
      // LIVECHAT server.ts onThreads: a hint line (there is no /threads; LIVECHAT's text named it, the hub names /thread).
      case 'Threads': this.systemLine('Threads: reply on any message, or type /thread <number> to open its thread view.'); return;
      case 'Settings': this.runLine('/settings'); return;
      case 'Theme': this.themeOpen(); return; // LIVECHAT server.ts onTheme: openThemeMenu
      case 'Deafen': this.runLine(this.av.deaf ? '/undeafen' : '/deafen'); return;
      // Sysop 2026-12-02 "do it like discord": the call controls are Voice menu rows over the /voice subcommands.
      case 'Mute Microphone': this.runLine(this.av.muted ? '/voice unmute' : '/voice mute'); return;
      case 'Camera': this.runLine(`/voice video ${this.av.video ? 'off' : 'on'}`); return;
      case 'Leave Call': this.runLine('/voice leave'); return;
      case 'Responsive Layout': this.toggleResponsive(); return;
      case 'Clear Chat': this.runLine('/clear'); return;
      // The board relay turns the line into door:chat-view; the /chat page swaps to that view.
      case 'Modern Chat View': this.info.ctrl?.('chat-view modern'); return;
      case 'Retro Chat View': this.info.ctrl?.('chat-view retro'); return;
      // LIVECHAT server.ts onAbout text; sysop 2026-12-02: shown in the message dialog (OK/Enter/Esc/click close), not as a chat line.
      case 'About': o.modal = MODAL_MESSAGE; o.modalTitle = 'About Partyline'; o.modalText = 'Partyline \u2014 AmiExpress multi-user chat. Real-time text, voice, video, drawing channels.'; return;
      case 'Quit': this.key(17); return;
    }
  }

  /**
   * LIVECHAT menu-bar.ts onCommand for a command row: /create opens the dialog, a message argument starts the message
   * picker, a user or channel argument opens its pick list, no required argument runs it, else the input gets `/name `.
   */
  private commandRow(name: string): void {
    if (name === 'create') { this.createOpen(false); return; }
    const ask = PROMPT_ROWS[name];
    if (ask) { this.promptOpen(ask, `/${name} `); return; }
    if (name === 'status') { this.choiceOpen(' Status ', 'status', '', ['online', 'away', 'busy', 'dnd']); return; }
    if (name === 'draw') { this.drawRow(); return; }
    if (name === 'voice') { this.voiceRow(); return; }
    if (name === 'mic') { this.micRow(); return; }
    const usage = CMD_HELP.find(([n]) => n === name)?.[3] ?? '';
    const args = usage.split(/\s+/).slice(1);
    const atOnce = args.every((a) => a.startsWith('['));
    if (!atOnce && /^[<[]?msg-id[>\]]?$/.test(args[0] ?? '')) { this.runLine(`/${name}`); return; }
    if (!atOnce && this.pickListOpen(name)) return;
    if (atOnce) this.runLine(`/${name}`); else this.fillInput(`/${name} `);
  }

  /** Sysop 2026-12-02: a menu row that needs text asks for it in a dialog, then runs `cmd` + the text. */
  promptOpen(question: string, cmd: string): void {
    const o = this.over;
    o.modal = MODAL_PROMPT; o.modalTitle = question; o.promptCmd = cmd; o.prompt = '';
  }
  private promptKey(k: number, ch = String.fromCharCode(k)): void {
    const o = this.over;
    if (k === K_ESC || (k === K_ENTER && this.model.noFunctionKeys && o.prompt.trim() === '')) o.modal = MODAL_NONE;
    else if (k === K_ENTER) { if (o.prompt.trim() !== '') { o.modal = MODAL_NONE; this.runLine(o.promptCmd + o.prompt.trim()); } }
    else if (k === 8 || k === 127) o.prompt = o.prompt.slice(0, -1);
    else if (k >= 0x20 && k < K_UP && o.prompt.length < 200) o.prompt += ch;
  }
  /**
   * A pick list of fixed words (or rooms) that runs `/cmd <sigil><word>`; the same popup the user and channel lists use.
   * Sysop 2026-12-02 ("should open centered not in the lower left"): a menu row's dialog is centred as Cells.modal centres one.
   */
  private choiceOpen(title: string, cmd: string, sigil: string, items: string[]): void {
    const w = menuWidth(items, title), h = items.length + 2;
    this.popupOpen(items, Math.max(0, (this.cells.rows - h) >> 1), Math.max(0, (this.cells.cols - w) >> 1), { pick: { cmd, sigil, run: true } });
    if (this.model.popup) this.model.popup.title = title;
  }
  /** The Draw row: the canvas in an art room, else a pick list of the art channels (bare /draw only prints its usage). */
  private drawRow(): void {
    const rooms = this.tryRun(false, (db, ctx) => listRooms(db, ctx)) ?? [];
    if (rooms.find((r) => r.id === this.roomId)?.kind === 'art') { this.runLine('/draw'); return; }
    const art = rooms.filter((r) => r.kind === 'art').map((r) => r.name);
    if (art.length === 0) { this.systemLine('No art channels yet: create one with Chat > Create a new channel, kind Art.'); return; }
    this.choiceOpen(' Art Channel ', 'draw', '#', art);
  }

  /**
   * Sysop 2026-12-02 (LIVECHAT's row runs a bare /voice, which prints its usage): the Voice row picks a voice channel
   * to join, plus Leave while in a call; with neither it runs /voice as LIVECHAT does.
   */
  private voiceRow(): void {
    const rooms = this.tryRun(false, (db, ctx) => listRooms(db, ctx)) ?? [];
    const items = rooms.filter((r) => r.kind === 'voice' && r.id !== this.av.call).map((r) => `#${r.name}`);
    if (this.av.call) items.push('Leave');
    if (items.length === 0) { this.runLine('/voice'); return; }
    this.choiceOpen(' Voice Channel ', 'voice join', '', items);
  }

  /**
   * Sysop 2026-12-02 ("needs a proper dialog with radiobuttons"): the microphone row opens a pick list with one
   * radio row per microphone the browser reported, the one in use marked and selected; picking runs /mic <number>.
   * With none reported it runs /mic, which says so (LIVECHAT commands/mic.ts renderMicList).
   */
  private micRow(): void {
    const { mics, mic } = this.av;
    if (mics.length === 0) { this.runLine('/mic'); return; }
    this.choiceOpen(' Microphone ', 'mic', '', mics.map((x) => `(${x.deviceId === mic ? '*' : ' '}) ${x.label.slice(0, 50)}`));
    if (this.model.popup) this.model.popup.sel = Math.max(0, mics.findIndex((x) => x.deviceId === mic));
  }

  /** LIVECHAT voice-channel-ux.ts cycleRenderMode: ascii, color, halfblock, braille; a local choice for the webcam tiles. */
  renderMode: RenderMode = 'color'; // video-cells.ts DEFAULT_RENDER_MODE
  private cycleRenderMode(): void {
    const cycle = ['ascii', 'color', 'halfblock', 'braille'] as const;
    this.renderMode = cycle[(cycle.indexOf(this.renderMode) + 1) % cycle.length];
    this.systemLine(`Video render mode: ${this.renderMode}`);
  }

  /** LIVECHAT context-menus.ts stream menu (a video tile): the grid calls this with the tile's user. */
  streamMenu(user: string, row: number, col: number): void {
    this.popupOpen(['Focus (Fullscreen)', 'Hide Stream', 'Mute Audio', '---', 'View Profile', 'Send Message'], row, col, { user });
  }

  /**
   * LIVECHAT handlers/keyboard-shortcuts.ts M-r / M-f / M-l on the two Partyline panes. Alt+R: layout reset
   * (sidebar left, chat beside it, no fullscreen). Alt+F: fullscreen the focused pane (sidebar when it has
   * focus, else the chat), again to restore. Alt+L: cycle Standard, Wide Sidebar (40%), Vertical Split
   * (sidebar 40% on top). Session-only like LIVECHAT (its DockablePanel storage is never set).
   */
  private layoutKey(k: number): void {
    const m = this.model;
    if (k === K_ALT_R) { m.layout = 0; m.maxPane = 0; this.systemLine('Layout reset to defaults'); }
    else if (k === K_ALT_F) {
      const pane = m.focus === FOCUS_SIDEBAR ? PANE_SIDEBAR : PANE_CHAT;
      m.maxPane = m.maxPane === pane ? 0 : pane;
      this.systemLine(`${pane === PANE_CHAT ? 'Chat ' : ''}Fullscreen ${m.maxPane !== 0 ? 'enabled' : 'disabled'}`);
    } else {
      m.layout = (m.layout + 1) % 3; m.maxPane = 0;
      this.systemLine(`Layout: ${['Standard', 'Wide Sidebar', 'Vertical Split'][m.layout]}`);
    }
  }

  /**
   * Alt+Enter and View > Responsive Layout (sysop 2026-12-02: "switch just the chat to responsive mode"): the board's
   * own 80x25 / responsive switch, kept for the call. The board applies the PLP T lines (partyline-relay.ts) and its
   * terminal's new size comes back as a resize.
   */
  private toggleResponsive(): void {
    this.wide = !this.wide;
    this.info.ctrl?.(`terminal-choice ${this.wide ? 1 : 0}`);
    this.info.ctrl?.(`terminal-mode ${this.wide ? 'wide' : 'fixed'}`);
  }

  /** LIVECHAT F2: show or hide the sidebar. */
  private toggleSidebar(): void {
    const m = this.model;
    m.sidebarHidden = !m.sidebarHidden;
    if (m.sidebarHidden && m.focus === FOCUS_SIDEBAR) m.focus = FOCUS_INPUT;
    this.systemLine(m.sidebarHidden ? 'Sidebar hidden (F2 to show)' : 'Sidebar shown');
  }

  /** LIVECHAT F3: channels and users view. Partyline shows both, so the selection jumps to the other section. */
  private switchSideView(): void {
    const m = this.model, want = m.side[m.sideSel]?.kind === SIDE_USER ? SIDE_ROOM : SIDE_USER;
    const i = m.side.findIndex((s) => s.kind === want);
    if (i >= 0) m.sideSel = i;
    m.sidebarHidden = false;
    this.systemLine(`Switched to ${want === SIDE_USER ? 'users' : 'channels'} view`);
  }

  private nextChannel(): void {
    const rooms = this.model.side.filter((s) => s.kind === SIDE_ROOM && s.id !== undefined);
    if (rooms.length === 0) return;
    const next = rooms[(rooms.findIndex((s) => s.id === this.roomId) + 1) % rooms.length];
    if (next.id !== undefined && next.id !== this.roomId) this.joinRoom(next.id);
  }

  private fillInput(text: string): void {
    const m = this.model;
    m.input = text; m.inputCur = text.length; m.focus = FOCUS_INPUT;
    this.clearSelection();
    this.over.slashOff = true;
  }

  private runLine(cmd: string): void { if (!this.overlayCommand(cmd) && runCommand(this, cmd)) this.quit(); }

  /** LIVECHAT: a click (or a wheel step) on a channel row switches to that channel. */
  private sideJoin(pick = true): void {
    const it = this.model.side[this.model.sideSel];
    // LIVECHAT server.ts voice row select: join the call (as /voice join), never switch the text channel.
    if (pick && it?.voice && it.id !== undefined) this.av.command('voice', 'join ' + it.id);
    else if (it?.kind === SIDE_ROOM && !it.voice && it.id !== undefined && (it.id !== this.roomId || this.dmThread !== '')) this.joinRoom(it.id);
    // livechat.c side_pick: a DM row opens its thread (a wheel step only moves, as side_move)
    else if (pick && it?.kind === SIDE_DM && it.id !== undefined) { this.openDm(it.id, it.label); this.model.focus = FOCUS_INPUT; }
  }

  /** The input character under a column, clamped to the text; markup is zero-width on screen. */
  private inputAt(col: number): number {
    const vis = inputVisible(this.model.input), i = Math.max(0, this.drawState.inputFrom + col - 1);
    return i < vis.length ? vis[i].at : this.model.input.length;
  }

  /** slash_key: true when the "/" menu used the key. */
  private slashKey(k: number): boolean {
    const m = this.model, o = this.over;
    const idx = o.slashOff ? [] : slashMatch(m.input);
    if (idx.length === 0) return false;
    const ghost = slashGhost(m.input, idx);
    if (k === K_UP || k === K_DOWN) {
      o.slashSel = Math.max(0, Math.min(idx.length - 1, o.slashSel + (k === K_DOWN ? 1 : -1)));
      o.slashTop = slashScroll(o.slashSel, o.slashTop, idx.length);
      return true;
    }
    if (k === K_ESC) { o.slashOff = true; return true; }
    if (k === 9 || k === K_RIGHT) {
      if (ghost < 0) { if (k === 9) { o.slashOff = true; return true; } return false; }
      this.fillCommand(ghost);
      return true;
    }
    if (k === K_ENTER) {
      // LIVECHAT paletteEnterAction runs a command named in full by the registry, whose aliases include the C_ALIAS
      // ones (j, d); a line with arguments is the caller's own and runs as typed, never replaced by a fill.
      const word = m.input.trim().slice(1);
      if (slashComplete(m.input) || /\s/.test(word) || (word !== '' && canonical(word) !== null)) return false;
      this.fillCommand(ghost >= 0 ? ghost : idx[Math.min(o.slashSel, idx.length - 1)]);
      return true;
    }
    o.slashSel = 0; o.slashTop = 0;
    return false;
  }

  private fillCommand(cmd: number): void {
    const m = this.model;
    m.input = `/${CMD_HELP[cmd][0]} `;
    m.inputCur = m.input.length;
    this.clearSelection();
    this.over.slashOff = true;
  }

  /** submit: a command, else a room line; the input clears either way. */
  submit(): void {
    const m = this.model;
    const line = m.input;
    m.input = ''; m.inputCur = 0;
    this.clearSelection();
    this.over.slashSel = 0; this.over.slashTop = 0; this.over.slashOff = false;
    const editId = m.editing && this.histPos >= 0 ? this.history[this.histPos]?.id : undefined;
    m.editing = false; this.histPos = -1;
    if (line === '') return;
    if (line[0] === '/') { this.remember(line); if (!this.overlayCommand(line) && runCommand(this, line)) this.quit(); return; }
    if (editId !== undefined) { // LIVECHAT: a recalled message sent again edits the original, it does not post a new one
      if (this.tryRun(true, (db, ctx) => editMessage(db, ctx, editId, { content: line })) !== undefined) {
        const h = this.history.find((x) => x.id === editId);
        if (h) h.text = line;
      }
      return;
    }
    if (this.dmThread !== '') { this.sendDmLine(line); this.remember(line); return; }
    const id = this.sendRoomLine(line);
    this.remember(line, id);
  }

  private remember(text: string, id?: string): void {
    if (this.history[this.history.length - 1]?.text === text) return;
    this.history.push({ text, id });
    if (this.history.length > 100) this.history.shift();
  }

  private quit(): void {
    this.quitting = true;
    // Dirty first: the session renders one last frame (the clear below) before it ends; without it PL's screen stayed on the board (sysop 2026-11-24).
    this.info.markDirty();
    this.info.quit?.();
  }

  /** livechat.c pic_insert: the picture under its announcement. Kitty: store it (a=t) and add its blank PICTURE rows,
   *  placed after each frame by picsUpdate. Otherwise the TS door's coloured ASCII cells, one row per line. */
  private picInsert(fid: string): void {
    if (!this.filesDir) return;
    const d = this.drawState, m = this.model, kitty = !!this.info.hello.kitty;
    const width = d.chatWidth > 6 ? d.chatWidth - 2 : this.cells.cols > 40 ? this.cells.cols - 34 : 36;
    const pv = this.tryRun(false, (db, ctx) => openPreview(db, this.filesDir, ctx, fid, kitty ? 'png' : 'rgb', kitty ? width : Math.min(PIC_TEXT_COLS, width), kitty ? 64 : PIC_TEXT_ROWS));
    if (!pv) return;
    const [oc, orows] = pv.cells.split('x').map(Number);
    if (!(oc >= 1 && orows >= 1)) return;
    const data = fs.readFileSync(pv.path);
    if (!kitty) {
      for (let r = 0; r < orows; r++) {
        let s = ' ';
        for (let c = 0; c < oc; c++) {
          const i = (r * oc + c) * 3;
          const ch = RAMP[Math.min(9, Math.floor((299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2]) * 9 / 255000))];
          s += String.fromCharCode(M_FG, rgbCube((data[i] << 16) | (data[i + 1] << 8) | data[i + 2])) + ch;
        }
        const l = newLine(PICTURE); l.text = s; m.addLine(l);
      }
      return;
    }
    const slot = this.picSerial % PIC_MAX, old = this.pics[slot];
    if (old) this.kout += encodeKittyDelete(old.kid, false); // the ring reuses the oldest id
    const p: Pic = { serial: ++this.picSerial, kid: slot + 1, cols: oc, rows: Math.min(orows, PIC_ROWS_MAX), pw: 0, ph: 0, pieces: 0, at: '' };
    if (data.length >= 24 && data.toString('latin1', 1, 4) === 'PNG') { p.pw = data.readUInt32BE(16); p.ph = data.readUInt32BE(20); } // IHDR
    this.pics[slot] = p;
    this.kout += encodeKittyImage({ png: data }, { id: p.kid, quiet: 2, place: false }) ?? '';
    for (let i = 0; i < p.rows; i++) { const l = newLine(PICTURE); l.id = `pic${p.serial}`; l.number = i; m.addLine(l); }
    m.scroll = 0;
  }

  /** livechat.c pics_update: after a frame, place each picture's visible rows, cut around open overlays, or remove it. */
  private picsUpdate(hide: boolean): void {
    const d = this.drawState, m = this.model;
    hide = hide || !this.info.hello.kitty || d.chatRows === 0;
    for (const p of this.pics) {
      if (!p) continue;
      let first = -1, skip = 0, shown = 0;
      for (let r = 0; !hide && r < d.chatRows; r++) {
        const li = d.chatRowLine[r], l = li >= 0 ? m.lines[li] : undefined;
        if (l && l.kind === PICTURE && l.id === `pic${p.serial}`) { if (first < 0) { first = r; skip = l.number; } shown++; }
      }
      if (shown === 0) { if (p.at !== '') { this.kout += encodeKittyDelete(p.kid, true); p.at = ''; } p.pieces = 0; continue; }
      const row = d.chatBody + first, col = d.chatLeft;
      let tiles = picPieces(row, col, shown, p.cols, d.covers);
      const cut = tiles.length !== 1 || tiles[0].cols !== p.cols || tiles[0].rows !== shown;
      if (cut && (p.pw <= 0 || p.ph <= 0)) tiles = []; // without a pixel size no piece can be cut
      const at = `${first}:${d.chatBody}:${col}:${skip}:${shown}|` + tiles.map((t) => `${t.row},${t.col},${t.rows},${t.cols};`).join('');
      if (at === p.at) continue;
      // A picture still in view moves by placing it again with the same p=; spare pieces go one placement at a time.
      if (p.pieces > 0 && tiles.length === 0) this.kout += encodeKittyDelete(p.kid, true);
      else for (let t = tiles.length; t < p.pieces; t++) this.kout += encodeKittyDelete(p.kid, true, PIC_PLACEMENT + t);
      p.at = at; p.pieces = tiles.length;
      if (!cut) this.kout += picPlace(p, row, col, skip, shown);
      else tiles.forEach((t, i) => { this.kout += picPlacePiece(p, t.row, t.col, t.col - col, skip + t.row - row, t.cols, t.rows, i); });
    }
  }

  /** livechat.c view_kitty_open: /view N full size over the view box; Esc deletes it. False when the fetch failed. */
  viewKittyOpen(fid: string, name: string): boolean {
    const rows = this.cells.rows, cols = this.cells.cols, h = rows - 2, w = Math.min(cols - 4, 76);
    const pv = this.tryRun(false, (db, ctx) => openPreview(db, this.filesDir, ctx, fid, 'png', w - 2, h - 2));
    if (!pv) return false;
    const [oc, orows] = pv.cells.split('x').map(Number);
    this.viewOpen(name, ['', '', 'Press ESC to close']);
    this.kout += (encodeKittyImage({ png: fs.readFileSync(pv.path) }, { id: PIC_ID_VIEW, quiet: 2, place: false }) ?? '')
      + picPlace({ serial: 0, kid: PIC_ID_VIEW, cols: oc, rows: orows, pw: 0, ph: 0, pieces: 0, at: '' }, Math.trunc((rows - h) / 2) + 1, Math.trunc((cols - w) / 2) + 1, 0, orows);
    this.viewKitty = true;
    return true;
  }
  private viewKittyClose(): void {
    if (!this.viewKitty) return;
    this.viewKitty = false;
    this.kout += encodeKittyDelete(PIC_ID_VIEW, false);
  }

  render(full: boolean): Buffer | RenderPart[] {
    // Leaving: hand the board a clean screen, as LIVECHAT's cleanup and every door exit do.
    if (this.quitting) return Buffer.from((this.info.hello.mouse ? MOUSE_OFF : '') + '\x1b[0m\x1b[2J\x1b[H\x1b[?25h', 'latin1');
    if (full) { this.cells.invalidate(); for (const p of this.pics) if (p) p.at = ''; }
    // livechat.c present: the typing rows show the time of this frame (hhmm_now into typing_time).
    if (this.model.typing.length > 0) this.model.typingTime = stamp(Math.floor(Date.now() / 1000));
    // The Voice menu shows only in a call: leaving voice closes it if it is open.
    if (this.model.inCall !== (this.av.call !== '')) { this.model.inCall = !this.model.inCall; if (!this.model.inCall && this.model.menu >= menuCount(false)) { this.model.menu = -1; this.model.focus = FOCUS_INPUT; } }
    const av = this.av;
    this.model.voicePanel = av.call === '' ? null : { room: this.model.side.find((s) => s.id === av.call)?.label ?? '', muted: av.muted, deaf: av.deaf, video: av.video, web: this.info.hello.conn === 'web' };
    const onCanvas = this.canvas.on && this.over.modal === MODAL_NONE; // lc_draw: the canvas instead of the chat while drawing
    if (!onCanvas) this.userStripNow();
    const { cr, cc } = onCanvas ? this.canvas.render(this.cells, this.drawState) : draw(this.cells, this.model, this.drawState, this.over, (r) => this.menuChecked(r));
    // shortcut: halfblock and braille glyphs are not latin1, so a latin1 caller sees coloured ASCII; upgrade if a latin1 glyph set is wanted.
    if (!onCanvas) this.av.paint(this.cells, this.drawState, this.utf8 || this.renderMode === 'ascii' ? this.renderMode : 'color'); // LIVECHAT video-grid.ts, over the chat body
    // A full frame (first paint, resize, redraw) re-arms SGR mouse reports; input() parses them. ?1002h adds drag motion (the input selection).
    // ?1003h (any motion) only while a menu is open, for LIVECHAT hover; off again re-arms ?1002h, the same mode slot.
    // Sysop 2026-12-02: also over the chat, for the hover reaction strip; not on the canvas, which reads drags itself.
    const motion = !!this.info.hello.mouse && (this.model.menu >= 0 || this.model.popup !== null || !onCanvas);
    const mode = motion !== this.anyMotion || (full && motion) ? (motion ? '\x1b[?1003h' : '\x1b[?1003l\x1b[?1002h') : '';
    this.anyMotion = motion;
    // A full frame starts on a clean screen: the terminal can be taller than the rows the board told us, and what the
    // board left there would stay under the door. Black for a latin1 caller, as its cells are. Not over an open kitty picture, which the clear would delete.
    const mouseOn = (full && !this.viewKitty ? (this.info.hello.charset === 'utf8' ? '\x1b[0m' : '\x1b[0;40m') + '\x1b[2J\x1b[H' : '') + (full && this.info.hello.mouse ? '\x1b[?1000h\x1b[?1006h\x1b[?1002h' : '') + mode + this.osc;
    this.osc = '';
    // The terminal bytes are in the caller's own charset (hello charset=):
    // UTF-8 for the web and modern doors, latin1 for the Amiga and kin (a code point latin1 lacks is '?', never its low byte).
    const text = mouseOn + this.cells.present(onCanvas || (this.model.focus === FOCUS_INPUT && this.model.menu < 0), cr, cc);
    const out = this.utf8 ? Buffer.from(text, 'utf8') : Buffer.from(text.replace(/[^\x00-\xff]/g, '?'), 'latin1');
    if (this.info.hello.kitty) this.picsUpdate(onCanvas);
    const g = this.kout;
    this.kout = '';
    // session.ts sends G parts to a kitty=1 caller only, after the frame they sit on.
    return g === '' ? out : [{ type: 'D', bytes: out }, { type: 'G', bytes: Buffer.from(g, 'latin1') }];
  }

  /** session.ts `U` and `M` frames: upload results, the board's Add Note answer, and voice media. */
  upload(payload: Buffer): void {
    const note = /^note (ok|fail) (.*)$/.exec(payload.toString('latin1').trim());
    if (!note) { this.av.uploadResult(payload); return; }
    this.systemLine(note[1] === 'ok' ? `Note saved for ${note[2]}.` : `Could not save note for ${note[2]}.`);
    this.info.markDirty();
  }
  media(payload: Buffer): void { this.av.media(payload); }

  /** A status line in the chat log (LC's addSystemMessage), e.g. the hub's restart notice. */
  notice(text: string): void { this.systemLine(text); }
  close(): void { clearTimeout(this.selectTimer); clearInterval(this.tick); this.typingStop(); this.off(); this.av.close(); }
}

// livechat.c LC_PIC_*: inline picture ids 1..24, the /view id, rows cap, first placement id, pieces cap; the TS door's text preview size.
const PIC_MAX = 24, PIC_ID_VIEW = 30, PIC_ROWS_MAX = 60, PIC_PLACEMENT = 1, PIC_PIECES_MAX = 8, PIC_TEXT_COLS = 40, PIC_TEXT_ROWS = 10;
interface Pic { serial: number; kid: number; cols: number; rows: number; pw: number; ph: number; pieces: number; at: string }

/** livechat.c rect_sub: the parts of a that b does not cover, up to four. */
function rectSub(a: Rect, b: Rect): Rect[] {
  const top = Math.max(a.row, b.row), bottom = Math.min(a.row + a.rows, b.row + b.rows);
  const left = Math.max(a.col, b.col), right = Math.min(a.col + a.cols, b.col + b.cols);
  if (bottom <= top || right <= left) return [a];
  const out: Rect[] = [];
  if (top > a.row) out.push({ row: a.row, col: a.col, rows: top - a.row, cols: a.cols });
  if (bottom < a.row + a.rows) out.push({ row: bottom, col: a.col, rows: a.row + a.rows - bottom, cols: a.cols });
  if (left > a.col) out.push({ row: top, col: a.col, rows: bottom - top, cols: left - a.col });
  if (right < a.col + a.cols) out.push({ row: top, col: right, rows: bottom - top, cols: a.col + a.cols - right });
  return out;
}
/** livechat.c pic_pieces: the screen pieces no overlay hides; none when a cover hides it all or it needs more than PIC_PIECES_MAX. */
function picPieces(row: number, col: number, shown: number, cols: number, covers: Rect[]): Rect[] {
  let tiles: Rect[] = [{ row, col, rows: shown, cols }];
  for (const c of covers) {
    const next = tiles.flatMap((t) => rectSub(t, c));
    if (next.length > PIC_PIECES_MAX) return [];
    tiles = next;
  }
  return tiles;
}
/** livechat.c pic_edge: the rounded pixel edge of cell boundary k of a picture px pixels over n cells. */
const picEdge = (px: number, n: number, k: number): number => Math.min(px, Math.floor((2 * px * k + n) / (2 * n)));
const placeAt = (row: number, col: number, apc: string): string => `\x1b7\x1b[${row + 1};${col + 1}H${apc}\x1b8`;
/** livechat.c pic_place: the visible slice (skip rows cut off the top, shown rows left) at screen row/col, 0-based. */
function picPlace(p: Pic, row: number, col: number, skip: number, shown: number): string {
  let crop: KittyCrop | undefined;
  if ((skip > 0 || shown < p.rows) && p.pw > 0 && p.ph > 0) {
    const y = Math.floor((skip * p.ph * 2 + p.rows) / (2 * p.rows));
    crop = { x: 0, y, w: p.pw, h: Math.max(1, Math.floor(((skip + shown) * p.ph * 2 + p.rows) / (2 * p.rows)) - y) };
  }
  return placeAt(row, col, encodeKittyPlace(p.kid, p.cols, shown, crop, PIC_PLACEMENT, 0));
}
/** livechat.c pic_place_piece: pcols x prows cells at screen srow/scol cut from picture cell col/row; edges shared with the neighbour. */
function picPlacePiece(p: Pic, srow: number, scol: number, col: number, row: number, pcols: number, prows: number, i: number): string {
  const x = Math.min(picEdge(p.pw, p.cols, col), p.pw - 1), y = Math.min(picEdge(p.ph, p.rows, row), p.ph - 1);
  const crop = { x, y, w: Math.max(1, picEdge(p.pw, p.cols, col + pcols) - x), h: Math.max(1, picEdge(p.ph, p.rows, row + prows) - y) };
  return placeAt(srow, scol, encodeKittyPlace(p.kid, pcols, prows, crop, PIC_PLACEMENT + i, 0));
}

export const chatScreen = (ach: AchievementsConfig, chat: ChatConfig, filesDir: string | null = null): ScreenFactory => (info) => new HubScreen(ach, chat, info, filesDir);
