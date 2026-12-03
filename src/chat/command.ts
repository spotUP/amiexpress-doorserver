/**
 * One slash-command parser for every Partyline client (POST /rooms/:id/command).
 *
 * The PLP doors run partyline/commands.ts on their HubScreen. Web /chat and the native
 * MUI client send the typed line here instead of parsing it themselves: the same
 * runCommand runs on a headless screen that collects the system lines it writes and
 * the screen actions it asks for. The client shows the lines and performs the actions
 * that need its own UI or devices (picker, settings, search, canvas, view, upload, voice).
 */
import type Database from 'better-sqlite3';
import { SurfaceError } from '../achievements/errors';
import { CMD_HELP } from '../partyline/ui/slash';
import { Model, newLine, SYSTEM } from '../partyline/ui/model';
import { OverlayState } from '../partyline/ui/overlays';
import { SHOW_ERROR, type ChatRun } from '../partyline/ui/screen';
import { loadCustomEmoji, runCommand, type CommandScreen } from '../partyline/commands';
import type { ChatCtx } from './sessions';
import { newId } from './sessions';
import { getPrefs, joinRoom, listMemberships, postMessage, setPrefs } from './store';

/** What one command did: lines to show, actions for the client, and the room it ends in. */
export interface CommandReply { lines: string[]; actions: string[]; room: string }

/** A message the client shows (store user = handle@BOARD), by its on-screen number, so /edit 3, /reply 3 and the "my last" defaults work. */
/** `n` is the number the client shows beside the line; missing means its 1-based index in refs. */
export interface CommandRef { id: string; user: string; n?: number }

class HeadlessScreen implements CommandScreen {
  readonly lines: string[] = [];
  readonly actions: string[] = [];
  readonly model = new Model(80, 25);
  readonly over = new OverlayState();
  readonly prefs = { sounds: true, events: { logins: true, files: true, doors: true, messages: true, announcements: true } as Record<string, boolean> };
  readonly shared: { id: string; name: string; kind: string }[] = [];
  imageEmoji: string[] = [];
  dmThread = '';
  dmPeer = '';
  readonly av = { command: (cmd: string, rest: string): void => { this.actions.push(`${cmd} ${rest}`.trim()); } };

  constructor(readonly run: ChatRun, public roomId: string, readonly info: CommandScreen['info'], readonly filesDir: string | null) {}

  systemLine(text: string): void { this.lines.push(text); }
  note(_kind: number, text: string): void { this.lines.push(text); }

  tryRun<T>(write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T): T | undefined {
    try {
      return this.run(write, fn);
    } catch (err) {
      if (!(err instanceof SurfaceError)) throw err;
      this.systemLine(SHOW_ERROR[err.code] ?? err.message);
      return undefined;
    }
  }

  joinRoom(id: string): boolean {
    const r = this.tryRun(true, (db, ctx) => joinRoom(db, ctx, id));
    if (!r) return false;
    this.roomId = r.id;
    this.model.room = r.name;
    this.systemLine(`Joined #${r.name} (${r.members} users)`);
    return true;
  }

  sendRoomLine(text: string, replyTo?: string): string | undefined {
    if (!this.roomId) { this.systemLine('Join a channel first: /join room'); return undefined; }
    return this.tryRun(true, (db, ctx) => postMessage(db, ctx, this.roomId, { content: text, clientId: newId('pl'), ...(replyTo ? { replyTo } : {}) }))?.id;
  }

  /** The door's stored keys (HubScreen.prefsSave), merged so every client's other keys survive. */
  prefsLoad(): void {
    const p = this.tryRun(false, (db, ctx) => getPrefs(db, ctx)) ?? {};
    const flag = (k: string, d: boolean): boolean => (typeof p[k] === 'boolean' ? p[k] as boolean : d);
    const ev = this.prefs.events;
    ev.logins = flag('showLogins', ev.logins); ev.files = flag('showFileActivity', ev.files); ev.doors = flag('showDoorActivity', ev.doors);
    ev.messages = flag('showMessages', ev.messages); ev.announcements = flag('showSystemAnnouncements', ev.announcements);
    this.prefs.sounds = flag('notificationSound', this.prefs.sounds);
    this.model.timestamps = flag('showTimestamps', this.model.timestamps);
    this.model.compact = flag('compactMode', this.model.compact);
  }
  prefsSave(): void {
    const ev = this.prefs.events;
    this.tryRun(true, (db, ctx) => setPrefs(db, ctx, {
      ...getPrefs(db, ctx),
      showLogins: ev.logins, showFileActivity: ev.files, showDoorActivity: ev.doors, showMessages: ev.messages,
      showSystemAnnouncements: ev.announcements, notificationSound: this.prefs.sounds, mentionSound: this.prefs.sounds,
      showTimestamps: this.model.timestamps, compactMode: this.model.compact,
      muteAllEvents: !(ev.logins || ev.files || ev.doors || ev.messages || ev.announcements),
    }));
  }

  openPicker(): void { this.actions.push('picker'); }
  settingsOpen(): void { this.actions.push('settings'); }
  searchOpen(): void { this.actions.push('search'); }
  canvasOpen(): void { this.actions.push('canvas'); }
  viewKittyOpen(fid: string, name: string): boolean { this.actions.push(`view ${fid} ${name}`); return true; }
}

/** Run one typed line as the hub's slash command; `refs` are the client's numbered messages, oldest first. */
export function runHubCommand(run: ChatRun, roomId: string, line: string, refs: CommandRef[], filesDir: string | null): CommandReply {
  const ctx = run(false, (_db, c) => c);
  const s = new HeadlessScreen(run, roomId, { user: ctx.user, boardId: ctx.boardId, hello: { kitty: false }, markDirty: () => undefined }, filesDir);
  s.model.handle = ctx.handle;
  if (roomId) s.model.room = s.tryRun(false, (db, c) => listMemberships(db, c).find((r) => r.roomId === roomId)?.name) ?? '';
  s.model.lines = refs.map((r, i) => ({ ...newLine(SYSTEM, '', r.user, ''), id: r.id, number: r.n ?? i + 1 }));
  const before = s.model.lines;
  s.prefsLoad();
  loadCustomEmoji(s);
  const quit = runCommand(s, line);
  if (s.over.help) for (const [name, , desc] of CMD_HELP) s.lines.push(`/${name} - ${desc}`);
  if (s.model.lines !== before && s.model.lines.length === 0) s.actions.push('clear');
  if (s.roomId !== roomId) s.actions.push(`room ${s.roomId}`.trim());
  if (quit) s.actions.push('quit');
  return { lines: s.lines, actions: s.actions, room: s.roomId };
}
