/**
 * The chat domain: rooms, messages, reactions, threads, direct messages,
 * moderation, pins, search. Every function takes an open database handle and
 * runs inside the caller's transaction; none awaits.
 */
import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import { BBS_EVENT_DATA_KEYS, BBS_EVENT_TYPES, CHAT_DEFAULT_ROOM_KEY, CHAT_DISCORD_BOARD, CHAT_HUB_BOARD, CHAT_LIMITS, CHAT_ROOM_KINDS } from '../../contract/chat-types';
import type {
  ChatRoomKind, ChatVisibility, CreateRoomReply, DmPostReply, EditMessageReply, EmojiRow, JoinReply, PinRow,
  PostMessageReply, ReactReply, RoomRow, SearchHit,
} from '../../contract/chat-types';
import { SurfaceError } from '../achievements/errors';
import { charge } from '../achievements/ratelimit';
import { activeWindowSeconds, nowSec } from './config';
import { emitEvent, headSeq, ignoredBySql } from './events';
import { accountByHandle, isBoardUser } from './accounts';
import { getRoom, isMember, isOp, isOwnerLevel, isRoomStaff, requireCanvasClear, requireMod, requireOwner, requireSysop } from './permissions';
import { applyParsed, blankCanvas, CANVAS_ROWS, CanvasGrammarError, encodeRow, parseOps } from './canvas-codec';
import type { RoomRec } from './permissions';
import { permsOf } from './roles';
import { removeRoomFiles } from './files';
import { postStatus } from './board-rooms';
import { boardSysopHandles } from './board-profiles';
import { newId, splitUser, validHandle } from './sessions';
import { canSeeBoard, visibleBoards } from './servers';
import { mentionedMembers, pushToOffline } from './push-callback';
import { HAS as SEARCH_HAS, parseSearchQuery } from './search-query';
import type { ChatCtx } from './sessions';

export type Body = Record<string, unknown>;

export function str(b: Body, k: string, max: number, opts: { empty?: boolean } = {}): string {
  const v = b[k];
  if (typeof v !== 'string') throw new SurfaceError('bad_request', 400, `${k} must be a string`);
  if (!opts.empty && v.trim().length === 0) throw new SurfaceError('bad_request', 400, `${k} must not be empty`);
  if (v.length > max) throw new SurfaceError('too_long', 400, `${k} is longer than ${max} characters`);
  return v;
}

export function clientId(b: Body): string {
  const v = b.clientId;
  if (typeof v !== 'string' || v.length === 0) throw new SurfaceError('bad_request', 400, 'clientId is required');
  if (v.length > CHAT_LIMITS.clientIdMax) throw new SurfaceError('too_long', 400, 'clientId is too long');
  return v;
}

/** A user key that can name somebody: `handle@BOARD`, or a bare handle an account holds (as unknownDmTargets). */
function isUserKey(db: Database.Database, user: unknown): boolean {
  const p = splitUser(user);
  return !!p && (p.board !== '' || !!db.prepare('SELECT 1 FROM players WHERE handle = ? COLLATE NOCASE').get(p.handle));
}

function targetUser(db: Database.Database, b: Body): string {
  const u = b.user;
  if (!isUserKey(db, u)) throw new SurfaceError('bad_request', 400, 'user must be an account handle or handle@BOARD');
  return u as string;
}

export function requireSession(ctx: ChatCtx): void {
  if (!ctx.sid) throw new SurfaceError('unauthorized', 401, 'this needs a chat session');
}

// ---- rooms ----

function countMembers(db: Database.Database, roomId: string): number {
  return (db.prepare('SELECT COUNT(DISTINCT user) AS n FROM chat_members WHERE room_id = ?').get(roomId) as { n: number }).n;
}

export function listRooms(db: Database.Database, ctx: ChatCtx): RoomRow[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.name, r.topic, r.visibility, r.owner_user, r.kind, r.owner_board FROM chat_rooms r
        WHERE r.deleted_at IS NULL AND (r.visibility = 'public' OR ? = 1
              OR r.owner_user = ? OR EXISTS (SELECT 1 FROM chat_members m WHERE m.room_id = r.id AND m.user = ?)
              OR EXISTS (SELECT 1 FROM chat_invites i WHERE i.room_id = r.id AND i.user = ?))
        ORDER BY r.name_key = ? DESC, r.owner_board = ? DESC, r.name_key, r.owner_board`
    )
    // The hub's own lobby leads for every caller: boards may each own a "lobby", and an admin sees them all.
    .all(ctx.admin ? 1 : 0, ctx.user, ctx.user, ctx.user, CHAT_DEFAULT_ROOM_KEY, CHAT_HUB_BOARD) as { id: string; name: string; topic: string; visibility: ChatVisibility; owner_user: string; kind: ChatRoomKind; owner_board: string }[];
  const visible = visibleBoards(db, ctx);
  return rows.filter((r) => canSeeBoard(visible, r.owner_board)).map((r) => ({ id: r.id, name: r.name, topic: r.topic, visibility: r.visibility, members: countMembers(db, r.id), owner: r.owner_user, kind: r.kind, board: r.owner_board }));
}

/**
 * The room a caller names (sysop 2026-12-01: names are unique per board): an id,
 * an explicit `board/name`, else the caller's own board's room, then the hub's, then any board's.
 */
export function findRoom(rooms: RoomRow[], ctx: ChatCtx, arg: string): RoomRow | undefined {
  const a = arg.replace(/^#/, '').toLowerCase();
  const byId = rooms.find((r) => r.id === arg);
  if (byId || a === '') return byId;
  const slash = a.indexOf('/');
  if (slash > 0) {
    const hit = rooms.find((r) => r.board.toLowerCase() === a.slice(0, slash) && r.name.toLowerCase() === a.slice(slash + 1).replace(/^#/, ''));
    if (hit) return hit;
  }
  const named = rooms.filter((r) => r.name.toLowerCase() === a);
  const on = (b: string): RoomRow | undefined => named.find((r) => r.board.toLowerCase() === b.toLowerCase());
  return (ctx.boardId ? on(ctx.boardId) : undefined) ?? on(CHAT_HUB_BOARD) ?? named[0];
}

/** A room id from an id or a name (findRoom); the id unchanged when nothing matches, so getRoom answers 404. */
export function roomIdOf(db: Database.Database, ctx: ChatCtx, arg: string): string {
  if (db.prepare('SELECT 1 FROM chat_rooms WHERE id = ?').get(arg)) return arg;
  return findRoom(listRooms(db, ctx), ctx, arg)?.id ?? arg;
}

/** A fresh achievements.db has no rooms: create the shared default room (idempotent, keyed by name_key). */
export function ensureDefaultRoom(db: Database.Database): string {
  const row = db.prepare('SELECT id FROM chat_rooms WHERE owner_board = ? AND name_key = ?').get(CHAT_HUB_BOARD, CHAT_DEFAULT_ROOM_KEY) as { id: string } | undefined;
  if (row) return row.id;
  const id = newId('room');
  db.prepare('INSERT INTO chat_rooms (id, name, name_key, owner_board, owner_user, topic, visibility, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, CHAT_DEFAULT_ROOM_KEY, CHAT_DEFAULT_ROOM_KEY, CHAT_HUB_BOARD, 'system@DOORSERVER', 'Shared lobby for every board', 'public', 'text', nowSec()
  );
  emitEvent(db, { type: 'room_created', roomId: id, user: 'system@DOORSERVER', text: CHAT_DEFAULT_ROOM_KEY });
  return id;
}

/** LIVECHAT always offered a "Voice" channel (sidebar-items-builder.ts VOICE CHANNELS): seed one so a fresh hub has a call to join. */
export function ensureDefaultVoiceRoom(db: Database.Database): string {
  const row = db.prepare("SELECT id FROM chat_rooms WHERE owner_board = ? AND name_key = ? AND kind = 'voice' AND deleted_at IS NULL").get(CHAT_HUB_BOARD, 'voice') as { id: string } | undefined;
  if (row) return row.id;
  if (db.prepare('SELECT 1 FROM chat_rooms WHERE owner_board = ? AND name_key = ? AND deleted_at IS NULL').get(CHAT_HUB_BOARD, 'voice')) return ''; // a hub text room already owns the name
  const id = newId('room');
  db.prepare('INSERT INTO chat_rooms (id, name, name_key, owner_board, owner_user, topic, visibility, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, 'Voice', 'voice', CHAT_HUB_BOARD, 'system@DOORSERVER', 'Voice call for every board', 'public', 'voice', nowSec()
  );
  emitEvent(db, { type: 'room_created', roomId: id, user: 'system@DOORSERVER', text: 'Voice' });
  return id;
}

/** The validated room name from a create or rename body. */
function roomNameOf(b: Body): string {
  const name = str(b, 'name', CHAT_LIMITS.roomNameMax).trim();
  if (/[|\r\n\t]/.test(name)) throw new SurfaceError('bad_request', 400, 'name must not contain | or line breaks');
  return name;
}

export function createRoom(db: Database.Database, ctx: ChatCtx, b: Body): CreateRoomReply {
  requireSession(ctx);
  const name = roomNameOf(b);
  const topic = b.topic === undefined ? '' : str(b, 'topic', CHAT_LIMITS.topicMax, { empty: true });
  const vis = b.visibility === undefined ? 'public' : b.visibility;
  if (vis !== 'public' && vis !== 'private') throw new SurfaceError('bad_request', 400, 'visibility must be public or private');
  const kind = b.kind === undefined ? 'text' : b.kind;
  if (!(CHAT_ROOM_KINDS as readonly unknown[]).includes(kind)) throw new SurfaceError('bad_request', 400, `kind must be one of ${CHAT_ROOM_KINDS.join(', ')}`);
  if (vis === 'private' && !ctx.sysop && !ctx.admin && !permsOf(db, ctx.boardId, ctx.user).createPrivate) {
    throw new SurfaceError('forbidden', 403, 'you may not create private rooms');
  }
  // sysop 2026-12-01: the web UI creates under the board picked in its rail; only that board's callers or a global admin.
  const want = b.board === undefined ? ctx.boardId : str(b, 'board', 40).toLowerCase();
  const own = want === ctx.boardId.toLowerCase();
  if (!own && !ctx.admin) throw new SurfaceError('forbidden', 403, 'you may only create rooms on your own board');
  const board = own ? ctx.boardId : want === CHAT_HUB_BOARD ? CHAT_HUB_BOARD
    : (db.prepare('SELECT id FROM boards WHERE id = ? COLLATE NOCASE').get(want) as { id: string } | undefined)?.id;
  if (board === undefined) throw new SurfaceError('not_found', 404, 'no such board');
  const key = name.toLowerCase();
  const clash = db.prepare('SELECT name FROM chat_rooms WHERE owner_board = ? AND name_key = ?').get(board, key) as { name: string } | undefined;
  if (clash) throw new SurfaceError('conflict', 409, `a room named "${clash.name}" exists`); // name the room: case-insensitive, so "voice" hits "Voice"
  const id = newId('room');
  db.prepare('INSERT INTO chat_rooms (id, name, name_key, owner_board, owner_user, topic, visibility, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, name, key, board, ctx.user, topic, vis, kind, nowSec()
  );
  emitEvent(db, { type: 'room_created', roomId: id, user: ctx.user, text: name });
  return { id, name, visibility: vis, kind: kind as ChatRoomKind, board };
}

function canEnter(db: Database.Database, room: RoomRec, ctx: ChatCtx): boolean {
  if (room.visibility === 'public') return true;
  if (isOwnerLevel(room, ctx) || isOp(db, room.id, ctx.user)) return true;
  return db.prepare('SELECT 1 FROM chat_invites WHERE room_id = ? AND user = ?').get(room.id, ctx.user) !== undefined;
}

export function joinRoom(db: Database.Database, ctx: ChatCtx, idOrName: string): JoinReply {
  requireSession(ctx);
  const id = roomIdOf(db, ctx, idOrName);
  const room = getRoom(db, id);
  if (!canSeeBoard(visibleBoards(db, ctx), room.owner_board)) throw new SurfaceError('not_member', 403, 'join this board first');
  if (!ctx.admin && db.prepare('SELECT 1 FROM chat_bans WHERE room_id = ? AND user = ?').get(id, ctx.user)) throw new SurfaceError('banned', 403, 'you are banned from this room');
  if (!canEnter(db, room, ctx)) throw new SurfaceError('invite_required', 403, 'this room is private; ask for an invite');
  const first = !isMember(db, id, ctx.user);
  db.prepare('INSERT OR IGNORE INTO chat_members (room_id, sid, user, joined_at) VALUES (?, ?, ?, ?)').run(id, ctx.sid, ctx.user, nowSec());
  if (first) emitEvent(db, { type: 'joined', roomId: id, user: ctx.user });
  db.prepare('INSERT OR IGNORE INTO chat_memberships (user, room_id, last_read_seq, joined_at) VALUES (?, ?, ?, ?)').run(ctx.user, id, roomHeadSeq(db, id), nowSec());
  const lastRead = (db.prepare('SELECT last_read_seq AS n FROM chat_memberships WHERE user = ? AND room_id = ?').get(ctx.user, id) as { n: number }).n;
  const ops = (db.prepare('SELECT user FROM chat_room_ops WHERE room_id = ? ORDER BY user').all(id) as { user: string }[]).map((r) => r.user);
  return { id, name: room.name, topic: room.topic, motd: room.motd, members: countMembers(db, id), ops, since: headSeq(db), lastRead };
}

/** The newest top-level message seq of a room; 0 for an empty room. */
export function roomHeadSeq(db: Database.Database, roomId: string): number {
  return (db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM chat_messages WHERE room_id = ? AND thread_id IS NULL AND deleted_at IS NULL').get(roomId) as { n: number }).n;
}

/** The caller's rooms with the marker and the count of top-level messages after it. */
export function listMemberships(db: Database.Database, ctx: ChatCtx): { roomId: string; name: string; lastRead: number; unread: number }[] {
  requireSession(ctx);
  const rows = db
    .prepare(
      `SELECT r.id AS roomId, r.name AS name, m.last_read_seq AS lastRead,
              (SELECT COUNT(*) FROM chat_messages c WHERE c.room_id = r.id AND c.thread_id IS NULL AND c.deleted_at IS NULL AND c.seq > m.last_read_seq) AS unread
         FROM chat_memberships m JOIN chat_rooms r ON r.id = m.room_id AND r.deleted_at IS NULL
        WHERE m.user = ? ORDER BY r.name`
    )
    .all(ctx.user) as { roomId: string; name: string; lastRead: number; unread: number }[];
  return rows;
}

/** Move the caller's read marker forward; it never moves back. Returns the stored marker. */
export function markRead(db: Database.Database, ctx: ChatCtx, id: string, b: Body): { lastRead: number } {
  requireSession(ctx);
  getRoom(db, id);
  const seq = Number(b.seq);
  if (!Number.isInteger(seq) || seq < 0) throw new SurfaceError('bad_request', 400, 'seq must be a non-negative integer');
  const r = db.prepare('UPDATE chat_memberships SET last_read_seq = MAX(last_read_seq, ?) WHERE user = ? AND room_id = ?').run(seq, ctx.user, id);
  if (r.changes === 0) throw new SurfaceError('not_member', 403, 'join the room first');
  return { lastRead: (db.prepare('SELECT last_read_seq AS n FROM chat_memberships WHERE user = ? AND room_id = ?').get(ctx.user, id) as { n: number }).n };
}

/**
 * LIVECHAT Mark Unread (core/state.ts markChannelUnread: unread = max(1, unread)):
 * the marker steps back just below the newest message, never forward.
 * False when the room has no message to leave unread.
 */
export function markUnread(db: Database.Database, ctx: ChatCtx, id: string): boolean {
  requireSession(ctx);
  getRoom(db, id);
  const top = (db.prepare('SELECT MAX(seq) AS n FROM chat_messages WHERE room_id = ? AND thread_id IS NULL AND deleted_at IS NULL').get(id) as { n: number | null }).n;
  if (top === null) return false;
  const r = db.prepare('UPDATE chat_memberships SET last_read_seq = MIN(last_read_seq, ?) WHERE user = ? AND room_id = ?').run(top - 1, ctx.user, id);
  if (r.changes === 0) throw new SurfaceError('not_member', 403, 'join the room first');
  return true;
}

export function leaveRoom(db: Database.Database, ctx: ChatCtx, id: string): void {
  requireSession(ctx);
  getRoom(db, id);
  db.prepare('DELETE FROM chat_members WHERE room_id = ? AND sid = ?').run(id, ctx.sid);
  db.prepare('DELETE FROM chat_memberships WHERE user = ? AND room_id = ?').run(ctx.user, id);
  if (!isMember(db, id, ctx.user)) emitEvent(db, { type: 'left', roomId: id, user: ctx.user });
}

/** Typing or sending marks the user active in every room they belong to. */
function touchActivity(db: Database.Database, user: string): void {
  db.prepare('UPDATE chat_memberships SET last_active = ? WHERE user = ?').run(nowSec(), user);
}

export function roomMembers(db: Database.Database, ctx: ChatCtx, id: string): { user: string; sysop: boolean; op: boolean; status: string; statusText: string; active: boolean; lastActive: number; online: boolean }[] {
  const room = getRoom(db, id);
  if (room.visibility === 'private' && !ctx.admin && !isMember(db, id, ctx.user)) throw new SurfaceError('not_member', 403, 'join the room first');
  const rows = db
    .prepare(
      `SELECT m.user AS user, MAX(s.sysop) AS sysop FROM chat_members m JOIN chat_sessions s ON s.sid = m.sid
        WHERE m.room_id = ? GROUP BY m.user ORDER BY m.user`
    )
    .all(id) as { user: string; sysop: number }[];
  // Members whose session is not in the room (expired, or a fresh one that has not joined yet).
  const inRoom = new Set(rows.map((r) => r.user.toLowerCase()));
  const hasSession = (u: string): boolean => db.prepare('SELECT 1 FROM chat_sessions WHERE user = ?').get(u) !== undefined;
  const extra = (db.prepare('SELECT user FROM chat_memberships WHERE room_id = ? ORDER BY user').all(id) as { user: string }[])
    .filter((r) => !inRoom.has(r.user.toLowerCase()))
    .map((r) => ({ user: r.user, sysop: 0 }));
  const pres = presenceMap(db);
  const boardSysops = boardSysopHandles(db);
  const lastActiveOf = db.prepare('SELECT last_active FROM chat_memberships WHERE user = ? AND room_id = ?');
  const now = nowSec();
  const windowSec = activeWindowSeconds(db);
  return [...rows, ...extra].sort((a, b) => a.user.localeCompare(b.user)).map((r) => {
    const connected = inRoom.has(r.user.toLowerCase()) || hasSession(r.user);
    const lastActive = (lastActiveOf.get(r.user, id) as { last_active: number } | undefined)?.last_active ?? 0;
    return {
      user: r.user,
      sysop: r.sysop === 1 || boardSysops.has(r.user.toLowerCase()),
      op: isOp(db, id, r.user) || room.owner_user.toLowerCase() === r.user.toLowerCase(),
      ...(pres.get(r.user.toLowerCase()) ?? { status: connected ? 'online' : 'away', statusText: '' }),
      active: connected && lastActive > 0 && now - lastActive <= windowSec,
      lastActive,
      online: connected, // a session on the board; a stored presence status says nothing about that
    };
  });
}

/** Who holds a socket in the room, in the LIVECHAT room:joined `members` shape (the door's ou map reads user_id / username / is_online). */
export function doorRoster(db: Database.Database, id: string, name: (user: string) => string = (u) => u): { user_id: string; username: string; is_online: boolean; is_muted: boolean }[] {
  const rows = db.prepare('SELECT DISTINCT user FROM chat_members WHERE room_id = ? ORDER BY user').all(id) as { user: string }[];
  return rows.map((r) => ({ user_id: r.user, username: name(r.user), is_online: true, is_muted: false }));
}

export function whoRows(db: Database.Database, ctx: ChatCtx): { user: string; room: string; sysop: boolean; idle: number; status: string; statusText: string }[] {
  const now = nowSec();
  const pres = presenceMap(db);
  const boardSysops = boardSysopHandles(db);
  const rows = db
    .prepare(
      `SELECT s.user, s.sysop, s.last_seen, r.name, r.visibility, r.id AS rid FROM chat_sessions s
         LEFT JOIN chat_members m ON m.sid = s.sid
         LEFT JOIN chat_rooms r ON r.id = m.room_id AND r.deleted_at IS NULL
        ORDER BY s.user, r.name`
    )
    .all() as { user: string; sysop: number; last_seen: number; name: string | null; visibility: string | null; rid: string | null }[];
  return rows.map((r) => ({
    user: r.user,
    room: r.name && (r.visibility === 'public' || ctx.admin || (r.rid !== null && isMember(db, r.rid, ctx.user))) ? r.name : '',
    sysop: r.sysop === 1 || boardSysops.has(r.user.toLowerCase()),
    idle: Math.max(0, now - r.last_seen),
    ...presenceFrom(pres, r.user),
  }));
}

// ---- presence ----

export const PRESENCE_STATUSES = ['online', 'away', 'busy', 'dnd'] as const;
type Presence = { status: string; statusText: string };

function presenceMap(db: Database.Database): Map<string, Presence> {
  const rows = db.prepare('SELECT user, status, text FROM chat_presence').all() as { user: string; status: string; text: string }[];
  return new Map(rows.map((r) => [r.user.toLowerCase(), { status: r.status, statusText: r.text }]));
}

function presenceFrom(map: Map<string, Presence>, user: string): Presence {
  return map.get(user.toLowerCase()) ?? { status: 'online', statusText: '' };
}

/** Say `presence` in every room the user is in, or once with no room so the user's own sessions see it. */
function emitPresence(db: Database.Database, user: string, p: Presence): void {
  const rooms = db.prepare('SELECT DISTINCT room_id FROM chat_members WHERE user = ?').all(user) as { room_id: string }[];
  const text = `${p.status}|${p.statusText}`;
  if (rooms.length === 0) emitEvent(db, { type: 'presence', roomId: null, label: '', user, text });
  for (const r of rooms) emitEvent(db, { type: 'presence', roomId: r.room_id, user, text });
}

/** Set (`/status`, `/away`) the caller's status. `online` with no text is the same as `/back`. */
export function setPresence(db: Database.Database, ctx: ChatCtx, b: Body): Presence {
  requireSession(ctx);
  const status = b.status;
  if (typeof status !== 'string' || !(PRESENCE_STATUSES as readonly string[]).includes(status)) {
    throw new SurfaceError('bad_request', 400, 'status must be online, away, busy or dnd');
  }
  const text = b.text === undefined ? '' : str(b, 'text', CHAT_LIMITS.statusTextMax, { empty: true });
  if (status === 'online' && text === '') return clearPresence(db, ctx);
  db.prepare(
    `INSERT INTO chat_presence (user, status, text, updated_at, auto) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT(user) DO UPDATE SET status = excluded.status, text = excluded.text, updated_at = excluded.updated_at, auto = 0`
  ).run(ctx.user, status, text, nowSec());
  const out = { status, statusText: text };
  emitPresence(db, ctx.user, out);
  return out;
}

/** `/back`. */
export function clearPresence(db: Database.Database, ctx: ChatCtx): Presence {
  requireSession(ctx);
  db.prepare('DELETE FROM chat_presence WHERE user = ?').run(ctx.user);
  const out = { status: 'online', statusText: '' };
  emitPresence(db, ctx.user, out);
  return out;
}

// ---- profile ----

export interface ProfileRec {
  user: string; nick: string; board: string; status: string; statusText: string;
  firstSeen: number; lastSeen: number; idle: number | ''; online: boolean; sharedRooms: string;
}

/** What the server already holds about a user: sessions, events, presence, room membership. Nothing new is stored. */
export function profileOf(db: Database.Database, ctx: ChatCtx, userParam: string): ProfileRec {
  requireSession(ctx);
  const parts = splitUser(userParam);
  if (!parts || !isUserKey(db, userParam)) throw new SurfaceError('bad_request', 400, 'user must be an account handle or handle@BOARD');
  const live = db.prepare('SELECT user, handle, MAX(last_seen) AS last_seen, MIN(created_at) AS created FROM chat_sessions WHERE user = ?').get(userParam) as
    { user: string | null; handle: string | null; last_seen: number | null; created: number | null };
  const ev = db.prepare('SELECT MIN(at) AS first, MAX(at) AS last, MIN(user) AS user FROM chat_events WHERE user = ?').get(userParam) as
    { first: number | null; last: number | null; user: string | null };
  if (live.user === null && ev.user === null) throw new SurfaceError('not_found', 404, 'no such chat user');
  const canonical = live.user ?? ev.user ?? userParam;
  const firsts = [live.created, ev.first].filter((x): x is number => x !== null);
  const lasts = [live.last_seen, ev.last].filter((x): x is number => x !== null);
  const online = live.user !== null;
  const pres = online ? presenceFrom(presenceMap(db), canonical) : { status: 'offline', statusText: '' };
  const shared = db
    .prepare(
      `SELECT DISTINCT r.id FROM chat_members a
         JOIN chat_members b ON b.room_id = a.room_id AND b.user = ?
         JOIN chat_rooms r ON r.id = a.room_id AND r.deleted_at IS NULL
        WHERE a.user = ? ORDER BY r.name_key`
    )
    .all(canonical, ctx.user) as { id: string }[];
  const split = splitUser(canonical)!;
  return {
    user: canonical,
    nick: split.handle,
    board: split.board.toUpperCase(),
    ...pres,
    firstSeen: Math.min(...firsts),
    lastSeen: online ? nowSec() : Math.max(...lasts),
    idle: online ? Math.max(0, nowSec() - (live.last_seen ?? nowSec())) : '',
    online,
    sharedRooms: shared.map((r) => r.id).join(','),
  };
}

// ---- ignore list ----

/** events.ts fetchVisibleEvents drops an ignored user's room lines for the caller, for every poller. */
export function listIgnores(db: Database.Database, ctx: ChatCtx): { user: string; at: number }[] {
  requireSession(ctx);
  return db.prepare('SELECT target AS user, at FROM chat_ignores WHERE owner = ? ORDER BY at, target').all(ctx.user) as { user: string; at: number }[];
}

export function addIgnore(db: Database.Database, ctx: ChatCtx, b: Body): void {
  requireSession(ctx);
  const target = targetUser(db, b);
  if (target.toLowerCase() === ctx.user.toLowerCase()) throw new SurfaceError('bad_request', 400, 'you cannot ignore yourself');
  const have = (db.prepare('SELECT COUNT(*) AS n FROM chat_ignores WHERE owner = ?').get(ctx.user) as { n: number }).n;
  if (have >= CHAT_LIMITS.ignoresPerUser && !db.prepare('SELECT 1 FROM chat_ignores WHERE owner = ? AND target = ?').get(ctx.user, target)) {
    throw new SurfaceError('too_long', 400, `the ignore list is limited to ${CHAT_LIMITS.ignoresPerUser} users`);
  }
  db.prepare('INSERT OR IGNORE INTO chat_ignores (owner, target, at) VALUES (?, ?, ?)').run(ctx.user, target, nowSec());
}

export function removeIgnore(db: Database.Database, ctx: ChatCtx, target: string): void {
  requireSession(ctx);
  db.prepare('DELETE FROM chat_ignores WHERE owner = ? AND target = ?').run(ctx.user, target);
}

/** The door preferences stored for the caller; {} when none. */
export function getPrefs(db: Database.Database, ctx: ChatCtx): Record<string, unknown> {
  requireSession(ctx);
  const r = db.prepare('SELECT json FROM chat_prefs WHERE user = ?').get(ctx.user) as { json: string } | undefined;
  return r ? (JSON.parse(r.json) as Record<string, unknown>) : {};
}

export function setPrefs(db: Database.Database, ctx: ChatCtx, prefs: unknown): void {
  requireSession(ctx);
  const json = JSON.stringify(prefs);
  // 12000: the door keys (~1k) plus a full `mutes` block (mutePrefsOf caps, ~9k).
  if (prefs === null || typeof prefs !== 'object' || Array.isArray(prefs) || json.length > 12000) throw new SurfaceError('bad_request', 400, 'prefs must be an object under 12000 characters');
  db.prepare('INSERT OR REPLACE INTO chat_prefs (user, json, updated_at) VALUES (?, ?, ?)').run(ctx.user, json, nowSec());
}

/** The web chat's Discord-style mutes (sysop 2026-12-01): per account, kept under `mutes` in the caller's prefs. */
export interface MutePrefs { mutedBoards: string[]; mutedRooms: string[]; hideMuted: boolean }

function idList(v: unknown, k: string, max: number): string[] {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && x !== '' && x.length <= 40)) {
    throw new SurfaceError('bad_request', 400, `${k} must be at most ${max} strings of 1-40 characters`);
  }
  return [...new Set(v as string[])];
}

function mutePrefsOf(b: Body): MutePrefs {
  if (typeof b.hideMuted !== 'boolean') throw new SurfaceError('bad_request', 400, 'hideMuted must be a boolean');
  return { mutedBoards: idList(b.mutedBoards, 'mutedBoards', 50), mutedRooms: idList(b.mutedRooms, 'mutedRooms', 150), hideMuted: b.hideMuted };
}

export function getMutePrefs(db: Database.Database, ctx: ChatCtx): MutePrefs {
  const m = getPrefs(db, ctx).mutes;
  try { return mutePrefsOf((m ?? {}) as Body); } catch { return { mutedBoards: [], mutedRooms: [], hideMuted: false }; }
}

export function setMutePrefs(db: Database.Database, ctx: ChatCtx, b: Body): MutePrefs {
  const mutes = mutePrefsOf(b);
  setPrefs(db, ctx, { ...getPrefs(db, ctx), mutes });
  return mutes;
}

// ---- messages ----

interface MsgRow {
  id: string; seq: number; room_id: string; user: string; content: string; client_id: string;
  reply_to: string | null; thread_id: string | null; created_at: number; edited_at: number | null; deleted_at: number | null;
}

function getMessage(db: Database.Database, id: string): MsgRow {
  const m = db.prepare('SELECT * FROM chat_messages WHERE id = ? AND deleted_at IS NULL').get(id) as MsgRow | undefined;
  if (!m) throw new SurfaceError('not_found', 404, 'no such message');
  return m;
}

export function requireMemberOf(db: Database.Database, roomId: string, ctx: ChatCtx): void {
  // A relayed author is never a member itself: the relay session is, and a
  // room ban on the author (which evicts ordinary users) is checked here.
  if (!isMember(db, roomId, ctx.relayOf ?? ctx.user)) throw new SurfaceError('not_member', 403, 'join the room first');
  if (ctx.relayOf && db.prepare('SELECT 1 FROM chat_bans WHERE room_id = ? AND user = ?').get(roomId, ctx.user)) {
    throw new SurfaceError('banned', 403, 'you are banned from this room');
  }
}

export function requireNotMuted(db: Database.Database, roomId: string, user: string): void {
  const m = db.prepare('SELECT until FROM chat_mutes WHERE room_id = ? AND user = ?').get(roomId, user) as { until: number | null } | undefined;
  if (m && (m.until === null || m.until > nowSec())) throw new SurfaceError('muted', 403, 'you are muted in this room');
}

/** +m (moderated): only the room's staff and voiced users may speak. */
export function requireVoice(db: Database.Database, room: RoomRec, ctx: ChatCtx): void {
  if (!room.moderated || isRoomStaff(db, room, ctx)) return;
  if (db.prepare('SELECT 1 FROM chat_room_voices WHERE room_id = ? AND user = ?').get(room.id, ctx.user) !== undefined) return;
  throw new SurfaceError('moderated', 403, 'Room is moderated (+m); you need voice (+v) or op (+o) to speak');
}

export function indexFts(db: Database.Database, id: string): void {
  db.prepare("INSERT INTO chat_messages_fts(rowid, content) SELECT rowid, content FROM chat_messages WHERE id = ?").run(id);
}

function unindexFts(db: Database.Database, id: string): void {
  db.prepare("INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) SELECT 'delete', rowid, content FROM chat_messages WHERE id = ?").run(id);
}

export function postMessage(db: Database.Database, ctx: ChatCtx, roomId: string, b: Body, parent?: MsgRow): PostMessageReply {
  requireSession(ctx);
  const room = getRoom(db, roomId);
  const content = str(b, 'content', CHAT_LIMITS.contentMax);
  const cid = clientId(b);
  const dup = db.prepare('SELECT id, seq, created_at FROM chat_messages WHERE room_id = ? AND user = ? AND client_id = ?').get(roomId, ctx.user, cid) as
    | { id: string; seq: number; created_at: number } | undefined;
  if (dup) return { id: dup.id, seq: dup.seq, at: dup.created_at };
  requireMemberOf(db, roomId, ctx);
  requireNotMuted(db, roomId, ctx.user);
  requireVoice(db, room, ctx);
  let replyTo: string | null = null;
  if (typeof b.replyTo === 'string' && b.replyTo) {
    const target = getMessage(db, b.replyTo);
    if (target.room_id !== roomId) throw new SurfaceError('bad_request', 400, 'replyTo is in another room');
    replyTo = target.id;
  }
  let threadId: string | null = parent ? parent.id : null;
  if (!parent && typeof b.threadId === 'string' && b.threadId) {
    const t = getMessage(db, b.threadId);
    if (t.room_id !== roomId || t.thread_id) throw new SurfaceError('bad_request', 400, 'threadId must be a top-level message of this room');
    threadId = t.id;
  }
  const id = newId('m');
  const at = nowSec();
  db.prepare('INSERT INTO chat_messages (id, seq, room_id, user, content, client_id, reply_to, thread_id, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)').run(
    id, roomId, ctx.user, content, cid, replyTo, threadId, at
  );
  indexFts(db, id);
  touchActivity(db, ctx.user);
  const seq = emitEvent(db, { type: 'message', roomId, label: threadId ? `thread:${threadId}` : room.id, user: ctx.user, ref: id, text: content, originBoard: ctx.boardId });
  db.prepare('UPDATE chat_messages SET seq = ? WHERE id = ?').run(seq, id);
  pushToOffline(db, { kind: 'mention', from: ctx.user, room: room.name, text: content, id }, mentionedMembers(db, roomId, content));
  return { id, seq, at };
}

export function postThread(db: Database.Database, ctx: ChatCtx, messageId: string, b: Body): PostMessageReply {
  const parent = getMessage(db, messageId);
  if (parent.thread_id) throw new SurfaceError('bad_request', 400, 'threads do not nest');
  return postMessage(db, ctx, parent.room_id, b, parent);
}

export function editMessage(db: Database.Database, ctx: ChatCtx, id: string, b: Body): EditMessageReply {
  requireSession(ctx);
  const m = getMessage(db, id);
  if (m.user.toLowerCase() !== ctx.user.toLowerCase()) throw new SurfaceError('forbidden', 403, 'only the author may edit a message');
  requireNotMuted(db, m.room_id, ctx.user);
  const content = str(b, 'content', CHAT_LIMITS.contentMax);
  unindexFts(db, id);
  db.prepare('UPDATE chat_messages SET content = ?, edited_at = ? WHERE id = ?').run(content, nowSec(), id);
  indexFts(db, id);
  const seq = emitEvent(db, { type: 'edit', roomId: m.room_id, label: m.thread_id ? `thread:${m.thread_id}` : m.room_id, user: ctx.user, ref: id, text: content });
  return { id, seq };
}

export function deleteMessage(db: Database.Database, ctx: ChatCtx, id: string): void {
  const m = getMessage(db, id);
  if (m.user.toLowerCase() !== ctx.user.toLowerCase()) requireMod(db, getRoom(db, m.room_id), ctx, 'kick', m.user);
  unindexFts(db, id);
  db.prepare('UPDATE chat_messages SET deleted_at = ? WHERE id = ?').run(nowSec(), id);
  db.prepare('DELETE FROM chat_pins WHERE message_id = ?').run(id);
  emitEvent(db, { type: 'delete', roomId: m.room_id, label: m.thread_id ? `thread:${m.thread_id}` : m.room_id, user: ctx.user, ref: id });
}

export interface HistoryRec { seq: number; id: string; user: string; at: number; replyTo: string; threadId: string; text: string; editedAt: number }

function pageArgs(q: { before?: unknown; limit?: unknown }): { before: number; limit: number } {
  const before = Number(q.before);
  const limit = Number(q.limit);
  return {
    before: Number.isInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER,
    limit: Number.isInteger(limit) && limit >= 1 ? Math.min(limit, CHAT_LIMITS.historyMax) : CHAT_LIMITS.historyDefault,
  };
}

export const HISTORY_AFTER_MAX = 500;

export function roomHistory(db: Database.Database, ctx: ChatCtx, id: string, q: { before?: unknown; limit?: unknown; after?: unknown }): HistoryRec[] {
  const room = getRoom(db, id);
  if (room.visibility === 'private' && !ctx.admin) requireMemberOf(db, id, ctx);
  const after = Number(q.after);
  if (q.after !== undefined && Number.isInteger(after) && after >= 0) {
    // Catch-up read: everything newer than the marker, oldest first.
    const n = Number(q.limit);
    const lim = Number.isInteger(n) && n >= 1 ? Math.min(n, HISTORY_AFTER_MAX) : CHAT_LIMITS.historyDefault;
    return (db
      .prepare(`SELECT * FROM chat_messages WHERE room_id = ? AND thread_id IS NULL AND deleted_at IS NULL AND NOT ${ignoredBySql('user', '?')} AND seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(id, ctx.user, after, lim) as MsgRow[]).map(toHistory);
  }
  const { before, limit } = pageArgs(q);
  const rows = db
    .prepare(`SELECT * FROM chat_messages WHERE room_id = ? AND thread_id IS NULL AND deleted_at IS NULL AND NOT ${ignoredBySql('user', '?')} AND seq < ? ORDER BY seq DESC LIMIT ?`)
    .all(id, ctx.user, before, limit) as MsgRow[];
  return rows.reverse().map(toHistory);
}

/** The newest messages a room entry shows even when nothing is unread (sysop 2026-11-13: the log is there to read on return). */
export const REPLAY_TAIL = 100;

/** Room entry: everything after the caller's marker when that is REPLAY_TAIL or more, else the newest REPLAY_TAIL. Read before markRead. */
export function entryHistory(db: Database.Database, ctx: ChatCtx, id: string, lastRead: number): HistoryRec[] {
  const missed = lastRead > 0 ? roomHistory(db, ctx, id, { after: lastRead, limit: HISTORY_AFTER_MAX }) : [];
  return missed.length >= REPLAY_TAIL ? missed : roomHistory(db, ctx, id, { limit: REPLAY_TAIL });
}

function toHistory(m: MsgRow): HistoryRec {
  return { seq: m.seq, id: m.id, user: m.user, at: m.created_at, replyTo: m.reply_to ?? '', threadId: m.thread_id ?? '', text: m.content, editedAt: m.edited_at ?? 0 };
}

export function threadHistory(db: Database.Database, ctx: ChatCtx, id: string): HistoryRec[] {
  const parent = getMessage(db, id);
  const room = getRoom(db, parent.room_id);
  if (room.visibility === 'private' && !ctx.admin) requireMemberOf(db, room.id, ctx);
  // LIVECHAT /thread n text posts a room line with replyTo (msg-thread.ts, livechat.c reply_typed), so a reply is part of the thread too.
  const rows = db.prepare('SELECT * FROM chat_messages WHERE (thread_id = ? OR reply_to = ?) AND deleted_at IS NULL ORDER BY seq').all(id, id) as MsgRow[];
  return [parent, ...rows].map(toHistory);
}

// ---- reactions ----

function checkEmoji(e: unknown): string {
  if (typeof e !== 'string' || e.length === 0 || Buffer.byteLength(e, 'utf8') > CHAT_LIMITS.emojiMaxBytes || /[|\r\n]/.test(e)) {
    throw new SurfaceError('bad_request', 400, 'emoji must be 1 to 32 bytes');
  }
  return e;
}

export function react(db: Database.Database, ctx: ChatCtx, id: string, b: Body): ReactReply {
  requireSession(ctx);
  const m = getMessage(db, id);
  requireMemberOf(db, m.room_id, ctx);
  requireNotMuted(db, m.room_id, ctx.user);
  const emoji = checkEmoji(b.emoji);
  const res = db.prepare('INSERT OR IGNORE INTO chat_reactions (message_id, user, emoji, at) VALUES (?, ?, ?, ?)').run(id, ctx.user, emoji, nowSec());
  if (res.changes > 0) emitEvent(db, { type: 'react', roomId: m.room_id, user: ctx.user, ref: id, text: emoji });
  return { count: reactionCount(db, id, emoji) };
}

export function unreact(db: Database.Database, ctx: ChatCtx, id: string, emojiParam: string): ReactReply {
  requireSession(ctx);
  const m = getMessage(db, id);
  const emoji = checkEmoji(emojiParam);
  const res = db.prepare('DELETE FROM chat_reactions WHERE message_id = ? AND user = ? AND emoji = ?').run(id, ctx.user, emoji);
  if (res.changes > 0) emitEvent(db, { type: 'unreact', roomId: m.room_id, user: ctx.user, ref: id, text: emoji });
  return { count: reactionCount(db, id, emoji) };
}

function reactionCount(db: Database.Database, id: string, emoji: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM chat_reactions WHERE message_id = ? AND emoji = ?').get(id, emoji) as { n: number }).n;
}

export function reactionRows(db: Database.Database, ctx: ChatCtx, id: string): { emoji: string; count: number; mine: boolean }[] {
  const m = getMessage(db, id);
  const room = getRoom(db, m.room_id);
  if (room.visibility === 'private' && !ctx.admin) requireMemberOf(db, room.id, ctx);
  const rows = db
    .prepare('SELECT emoji, COUNT(*) AS n, MAX(CASE WHEN user = ? THEN 1 ELSE 0 END) AS mine FROM chat_reactions WHERE message_id = ? GROUP BY emoji ORDER BY MIN(at), emoji')
    .all(ctx.user, id) as { emoji: string; n: number; mine: number }[];
  return rows.map((r) => ({ emoji: r.emoji, count: r.n, mine: r.mine === 1 }));
}

/** `emoji:count:mine` items joined by `,` per message id, for the HISTORY reactions column; ids without reactions are absent. Same grouping and order as reactionRows. */
export function reactionSummaries(db: Database.Database, user: string, ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const rows = db
    .prepare(`SELECT message_id, emoji, COUNT(*) AS n, MAX(CASE WHEN user = ? THEN 1 ELSE 0 END) AS mine FROM chat_reactions WHERE message_id IN (${ids.map(() => '?').join(',')}) GROUP BY message_id, emoji ORDER BY MIN(at), emoji`)
    .all(user, ...ids) as { message_id: string; emoji: string; n: number; mine: number }[];
  for (const r of rows) {
    const item = `${r.emoji}:${r.n}:${r.mine}`;
    const prev = out.get(r.message_id);
    out.set(r.message_id, prev === undefined ? item : `${prev},${item}`);
  }
  return out;
}

// ---- direct messages ----

export function dmThreadId(a: string, b: string): string {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()].sort();
  return 'dm' + crypto.createHash('sha1').update(`${x}|${y}`).digest('hex').slice(0, 12);
}

/**
 * A DM target must be a real person: the board is registered and the user has
 * been seen in chat (a session, a room membership, a room message or an earlier DM). Returns the
 * targets that fail, so the caller can name them. Board ids are stored
 * lower-case (splitUser lower-cases them); user columns are COLLATE NOCASE.
 */
function unknownDmTargets(db: Database.Database, ctx: ChatCtx, targets: string[]): string[] {
  const boardOk = db.prepare('SELECT 1 FROM boards WHERE id = ?');
  const isAccount = db.prepare('SELECT 1 FROM players WHERE handle = ? COLLATE NOCASE');
  const userSeen = db.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM chat_sessions WHERE user = @u)
              OR EXISTS (SELECT 1 FROM chat_messages WHERE user = @u)
              OR EXISTS (SELECT 1 FROM chat_dm_messages WHERE sender = @u OR dm_a = @u OR dm_b = @u)
              OR EXISTS (SELECT 1 FROM chat_dm_members WHERE user = @u)
              OR EXISTS (SELECT 1 FROM chat_memberships WHERE user = @u)
              OR EXISTS (SELECT 1 FROM chat_presence WHERE user = @u)`
  );
  return targets.filter((t) => {
    if (t.toLowerCase() === ctx.user.toLowerCase()) return false;
    const parts = splitUser(t)!;
    // An account handle is a real person once registered; `handle@BOARD` once seen on a registered board.
    if (parts.board === '') return !isAccount.get(t);
    return !boardOk.get(parts.board) || !userSeen.get({ u: t });
  });
}

function requireKnownDmTargets(db: Database.Database, ctx: ChatCtx, targets: string[]): void {
  const bad = unknownDmTargets(db, ctx, targets);
  if (bad.length === 0) return;
  throw new SurfaceError('not_found', 404, `unknown user: ${bad.join(', ')}`);
}

export function postDm(db: Database.Database, ctx: ChatCtx, peer: string, b: Body): DmPostReply {
  requireSession(ctx);
  if (!splitUser(peer)) throw new SurfaceError('bad_request', 400, 'peer must be handle@BOARD');
  requireKnownDmTargets(db, ctx, [peer]);
  const content = str(b, 'content', CHAT_LIMITS.contentMax);
  const cid = clientId(b);
  const threadId = dmThreadId(ctx.user, peer);
  const dup = db.prepare('SELECT id, seq, thread_id FROM chat_dm_messages WHERE sender = ? AND client_id = ?').get(ctx.user, cid) as
    | { id: string; seq: number; thread_id: string } | undefined;
  if (dup) return { id: dup.id, seq: dup.seq, threadId: dup.thread_id };
  const [a, c] = [ctx.user, peer].sort((p, q) => p.toLowerCase().localeCompare(q.toLowerCase()));
  const id = newId('d');
  db.prepare('INSERT INTO chat_dm_messages (id, seq, thread_id, dm_a, dm_b, sender, content, client_id, created_at) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)').run(
    id, threadId, a, c, ctx.user, content, cid, nowSec()
  );
  const seq = emitEvent(db, { type: 'dm', label: threadId, user: ctx.user, ref: id, text: content, dmA: a, dmB: c });
  db.prepare('UPDATE chat_dm_messages SET seq = ? WHERE id = ?').run(seq, id);
  pushToOffline(db, { kind: 'dm', from: ctx.user, room: null, text: content, id }, [peer]);
  return { id, seq, threadId };
}

const GROUP_DM_MAX_MEMBERS = 10;

export function dmGroupThreadId(members: string[]): string {
  const key = members.map((m) => m.toLowerCase()).sort().join('|');
  return 'dg' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

export function postDmGroup(db: Database.Database, ctx: ChatCtx, b: Body): DmPostReply {
  requireSession(ctx);
  const raw = (b as { participants?: unknown }).participants;
  if (!Array.isArray(raw) || raw.length < 2) throw new SurfaceError('bad_request', 400, 'participants must be an array of 2 or more');
  for (const x of raw) if (typeof x !== 'string' || !splitUser(x)) throw new SurfaceError('bad_request', 400, 'peer must be handle@BOARD');
  const seen = new Map<string, string>();
  for (const m of [ctx.user, ...(raw as string[])]) if (!seen.has(m.toLowerCase())) seen.set(m.toLowerCase(), m);
  const members = [...seen.values()];
  if (members.length < 3) throw new SurfaceError('bad_request', 400, 'Group DM needs 3+ unique participants (use /msg for 1:1)');
  if (members.length > GROUP_DM_MAX_MEMBERS) throw new SurfaceError('bad_request', 400, `Group DM allows at most ${GROUP_DM_MAX_MEMBERS} members`);
  requireKnownDmTargets(db, ctx, members);
  const content = str(b, 'content', CHAT_LIMITS.contentMax);
  const cid = clientId(b);
  const dup = db.prepare('SELECT id, seq, thread_id FROM chat_dm_messages WHERE sender = ? AND client_id = ?').get(ctx.user, cid) as
    | { id: string; seq: number; thread_id: string } | undefined;
  if (dup) return { id: dup.id, seq: dup.seq, threadId: dup.thread_id };
  const threadId = dmGroupThreadId(members);
  const addMember = db.prepare('INSERT OR IGNORE INTO chat_dm_members (thread_id, user) VALUES (?, ?)');
  for (const m of members) addMember.run(threadId, m);
  const id = newId('d');
  db.prepare("INSERT INTO chat_dm_messages (id, seq, thread_id, dm_a, dm_b, sender, content, client_id, created_at) VALUES (?, 0, ?, '', '', ?, ?, ?, ?)").run(
    id, threadId, ctx.user, content, cid, nowSec()
  );
  const seq = emitEvent(db, { type: 'dm', label: threadId, user: ctx.user, ref: id, text: content });
  db.prepare('UPDATE chat_dm_messages SET seq = ? WHERE id = ?').run(seq, id);
  db.prepare('UPDATE chat_dm_members SET last_read_seq = ? WHERE thread_id = ? AND user = ?').run(seq, threadId, ctx.user);
  pushToOffline(db, { kind: 'dm', from: ctx.user, room: null, text: content, id }, members);
  return { id, seq, threadId };
}

export function dmThreads(db: Database.Database, ctx: ChatCtx): { threadId: string; peer: string; lastAt: number; unread: number }[] {
  const rows = db
    .prepare(
      `SELECT thread_id, CASE WHEN dm_a = ? THEN dm_b ELSE dm_a END AS peer, MAX(created_at) AS last_at,
              SUM(CASE WHEN sender <> ? AND read_at IS NULL THEN 1 ELSE 0 END) AS unread
         FROM chat_dm_messages WHERE dm_a = ? OR dm_b = ? GROUP BY thread_id ORDER BY last_at DESC`
    )
    .all(ctx.user, ctx.user, ctx.user, ctx.user) as { thread_id: string; peer: string; last_at: number; unread: number }[];
  const out = rows.map((r) => ({ threadId: r.thread_id, peer: r.peer, lastAt: r.last_at, unread: r.unread }));
  const groups = db
    .prepare(
      `SELECT mm.thread_id, mm.last_read_seq,
              (SELECT MAX(created_at) FROM chat_dm_messages WHERE thread_id = mm.thread_id) AS last_at,
              (SELECT COUNT(*) FROM chat_dm_messages WHERE thread_id = mm.thread_id AND sender <> ? AND seq > mm.last_read_seq) AS unread
         FROM chat_dm_members mm WHERE mm.user = ?`
    )
    .all(ctx.user, ctx.user) as { thread_id: string; last_at: number | null; unread: number }[];
  for (const g of groups) {
    const peers = (db.prepare('SELECT user FROM chat_dm_members WHERE thread_id = ? AND user <> ?').all(g.thread_id, ctx.user) as { user: string }[])
      .map((r) => r.user)
      .sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase()));
    out.push({ threadId: g.thread_id, peer: peers.join(','), lastAt: g.last_at ?? 0, unread: g.unread });
  }
  return out.sort((x, y) => y.lastAt - x.lastAt);
}

export function dmHistory(db: Database.Database, ctx: ChatCtx, threadId: string, q: { before?: unknown; limit?: unknown }): HistoryRec[] {
  const { before, limit } = pageArgs(q);
  if (threadId.startsWith('dg')) return dmGroupHistory(db, ctx, threadId, before, limit);
  const rows = db
    .prepare('SELECT * FROM chat_dm_messages WHERE thread_id = ? AND (dm_a = ? OR dm_b = ?) AND seq < ? ORDER BY seq DESC LIMIT ?')
    .all(threadId, ctx.user, ctx.user, before, limit) as { id: string; seq: number; sender: string; content: string; created_at: number }[];
  db.prepare('UPDATE chat_dm_messages SET read_at = ? WHERE thread_id = ? AND sender <> ? AND read_at IS NULL AND (dm_a = ? OR dm_b = ?)').run(
    nowSec(), threadId, ctx.user, ctx.user, ctx.user
  );
  return rows.reverse().map((m) => ({ seq: m.seq, id: m.id, user: m.sender, at: m.created_at, replyTo: '', threadId, text: m.content, editedAt: 0 }));
}

/**
 * The full users (user@board) taking part in a DM thread, sorted. A relay board
 * (boards.chat_relay) may read it when the thread holds one of its users; any
 * other session only when its own user is a participant. Else 403, like the
 * group history of a foreign thread.
 */
export function dmParticipants(db: Database.Database, ctx: ChatCtx, threadId: string): string[] {
  let users: string[];
  if (threadId.startsWith('dg')) {
    users = (db.prepare('SELECT user FROM chat_dm_members WHERE thread_id = ?').all(threadId) as { user: string }[]).map((r) => r.user);
  } else {
    const set = new Set<string>();
    for (const r of db.prepare('SELECT DISTINCT dm_a, dm_b FROM chat_dm_messages WHERE thread_id = ?').all(threadId) as { dm_a: string; dm_b: string }[]) {
      if (r.dm_a) set.add(r.dm_a);
      if (r.dm_b) set.add(r.dm_b);
    }
    users = [...set];
  }
  const relay = (db.prepare('SELECT chat_relay FROM boards WHERE id = ?').get(ctx.boardId) as { chat_relay: number } | undefined)?.chat_relay === 1;
  const allowed = relay ? users.some((u) => isBoardUser(db, ctx.boardId, u)) : users.includes(ctx.user);
  if (!allowed) throw new SurfaceError('forbidden', 403, 'not a participant of this thread');
  return users.sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase()));
}

function dmGroupHistory(db: Database.Database, ctx: ChatCtx, threadId: string, before: number, limit: number): HistoryRec[] {
  const member = db.prepare('SELECT 1 FROM chat_dm_members WHERE thread_id = ? AND user = ?').get(threadId, ctx.user);
  if (!member) throw new SurfaceError('forbidden', 403, 'not a member of this group');
  const rows = db
    .prepare('SELECT * FROM chat_dm_messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
    .all(threadId, before, limit) as { id: string; seq: number; sender: string; content: string; created_at: number }[];
  db.prepare('UPDATE chat_dm_members SET last_read_seq = (SELECT COALESCE(MAX(seq), 0) FROM chat_dm_messages WHERE thread_id = ?) WHERE thread_id = ? AND user = ?').run(threadId, threadId, ctx.user);
  return rows.reverse().map((m) => ({ seq: m.seq, id: m.id, user: m.sender, at: m.created_at, replyTo: '', threadId, text: m.content, editedAt: 0 }));
}

// ---- invites and moderation ----

export function invite(db: Database.Database, ctx: ChatCtx, id: string, b: Body, add: boolean, userParam?: string): void {
  const room = getRoom(db, id);
  const user = add ? targetUser(db, b) : userParam ?? '';
  requireMod(db, room, ctx, 'topic');
  if (add) db.prepare('INSERT OR IGNORE INTO chat_invites (room_id, user) VALUES (?, ?)').run(id, user);
  else db.prepare('DELETE FROM chat_invites WHERE room_id = ? AND user = ?').run(id, user);
}

function evict(db: Database.Database, roomId: string, user: string): void {
  db.prepare('DELETE FROM chat_memberships WHERE room_id = ? AND user = ?').run(roomId, user);
  if (db.prepare('DELETE FROM chat_members WHERE room_id = ? AND user = ?').run(roomId, user).changes > 0) {
    emitEvent(db, { type: 'left', roomId, user });
  }
}

function modReason(b: Body): string {
  return typeof b.reason === 'string' ? b.reason.slice(0, 120) : '';
}

export function moderate(db: Database.Database, ctx: ChatCtx, id: string, action: 'kick' | 'ban' | 'unban' | 'mute' | 'unmute', b: Body): void {
  const room = getRoom(db, id);
  const user = targetUser(db, b);
  requireMod(db, room, ctx, action === 'unban' ? 'ban' : action === 'unmute' ? 'mute' : action, user);
  const reason = modReason(b);
  const actor = ctx.user || 'admin';
  switch (action) {
    case 'kick':
      evict(db, id, user);
      emitEvent(db, { type: 'kicked', roomId: id, user, ref: actor, text: reason });
      break;
    case 'ban':
      db.prepare('INSERT OR REPLACE INTO chat_bans (room_id, user, reason, by_user, at) VALUES (?, ?, ?, ?, ?)').run(id, user, reason, actor, nowSec());
      db.prepare('DELETE FROM chat_invites WHERE room_id = ? AND user = ?').run(id, user);
      evict(db, id, user);
      emitEvent(db, { type: 'banned', roomId: id, user, ref: actor, text: reason });
      break;
    case 'unban':
      db.prepare('DELETE FROM chat_bans WHERE room_id = ? AND user = ?').run(id, user);
      break;
    case 'mute': {
      const minutes = b.minutes === undefined ? null : Number(b.minutes);
      if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600)) throw new SurfaceError('bad_request', 400, 'minutes must be 1 to 525600');
      const until = minutes === null ? null : nowSec() + minutes * 60;
      db.prepare('INSERT OR REPLACE INTO chat_mutes (room_id, user, until, by_user, at) VALUES (?, ?, ?, ?, ?)').run(id, user, until, actor, nowSec());
      emitEvent(db, { type: 'muted', roomId: id, user, ref: actor, text: reason });
      break;
    }
    case 'unmute':
      db.prepare('DELETE FROM chat_mutes WHERE room_id = ? AND user = ?').run(id, user);
      emitEvent(db, { type: 'unmuted', roomId: id, user, ref: actor });
      break;
  }
}

/** Seconds left of a timed mute, or null when the mute has no end (or there is none). */
export function muteSecondsLeft(db: Database.Database, roomId: string, user: string): number | null {
  const r = db.prepare('SELECT until FROM chat_mutes WHERE room_id = ? AND user = ?').get(roomId, user) as { until: number | null } | undefined;
  return r?.until ? Math.max(0, r.until - nowSec()) : null;
}

export function setOp(db: Database.Database, ctx: ChatCtx, id: string, b: Body, on: boolean): void {
  const room = getRoom(db, id);
  requireOwner(room, ctx);
  const user = targetUser(db, b);
  if (on) db.prepare('INSERT OR IGNORE INTO chat_room_ops (room_id, user) VALUES (?, ?)').run(id, user);
  else db.prepare('DELETE FROM chat_room_ops WHERE room_id = ? AND user = ?').run(id, user);
  emitEvent(db, { type: on ? 'op' : 'deop', roomId: id, user, ref: ctx.user || 'admin' });
}

/** Mode flags that take a user parameter, as the TS door's parseModeString. */
const MODE_TAKES_USER: Record<string, boolean> = { o: true, v: true, b: true };

/**
 * POST /rooms/:id/mode {modes, params}: the TS door's /mode. Flags apply in
 * order; a bad flag is reported and skipped, the rest still apply.
 *   i  invite-only = private visibility     m  moderated
 *   o  op   v  voice   b  mute (until unmuted), each with a handle@BOARD param
 * Room staff only. One `mode` event carries what was applied.
 */
export function setMode(db: Database.Database, ctx: ChatCtx, id: string, b: Body): { applied: string; errors: string } {
  const room = getRoom(db, id);
  if (!isRoomStaff(db, room, ctx)) throw new SurfaceError('forbidden', 403, 'Only moderators can change modes');
  const modes = str(b, 'modes', 64);
  if (!/^[+\-][a-zA-Z]/.test(modes)) throw new SurfaceError('bad_request', 400, 'Mode string must start with + or -');
  const params = typeof b.params === 'string' ? b.params.split(' ').filter((s) => s !== '') : [];
  const actor = ctx.user || 'admin';
  const applied: string[] = [];
  const errors: string[] = [];
  let sign = '+';
  let p = 0;
  for (const flag of modes) {
    if (flag === '+' || flag === '-') { sign = flag; continue; }
    if (!/[a-zA-Z]/.test(flag)) continue;
    const on = sign === '+';
    const param = MODE_TAKES_USER[flag] && p < params.length ? params[p++] : undefined;
    if (flag === 'i') {
      db.prepare('UPDATE chat_rooms SET visibility = ? WHERE id = ?').run(on ? 'private' : 'public', id);
      applied.push(`${sign}i`);
    } else if (flag === 'm') {
      db.prepare('UPDATE chat_rooms SET moderated = ? WHERE id = ?').run(on ? 1 : 0, id);
      applied.push(`${sign}m`);
    } else if (MODE_TAKES_USER[flag]) {
      if (!param) { errors.push(`Mode ${sign}${flag} requires a username`); continue; }
      const who = splitUser(param);
      // a bare key is a global account handle; it must name a real account
      if (!who || (!who.board && !accountByHandle(db, param))) { errors.push(`User ${param} not found`); continue; }
      if (flag !== 'v' && room.owner_user.toLowerCase() === param.toLowerCase() && !ctx.admin) {
        errors.push(`Mode ${sign}${flag} ${param}: the room owner cannot be moderated`);
        continue;
      }
      const table = flag === 'o' ? 'chat_room_ops' : 'chat_room_voices';
      if (flag === 'b') {
        if (on) db.prepare('INSERT OR REPLACE INTO chat_mutes (room_id, user, until, by_user, at) VALUES (?, ?, NULL, ?, ?)').run(id, param, actor, nowSec());
        else db.prepare('DELETE FROM chat_mutes WHERE room_id = ? AND user = ?').run(id, param);
      } else if (on) db.prepare(`INSERT OR IGNORE INTO ${table} (room_id, user) VALUES (?, ?)`).run(id, param);
      else db.prepare(`DELETE FROM ${table} WHERE room_id = ? AND user = ?`).run(id, param);
      applied.push(`${sign}${flag} ${param}`);
    } else errors.push(`Unknown mode flag: ${flag}`);
  }
  if (applied.length > 0) emitEvent(db, { type: 'mode', roomId: id, user: actor, text: applied.join(' ') });
  return { applied: applied.join(' '), errors: errors.join('|') };
}

export function setTopic(db: Database.Database, ctx: ChatCtx, id: string, b: Body): void {
  const room = getRoom(db, id);
  requireMod(db, room, ctx, 'topic');
  const topic = str(b, 'topic', CHAT_LIMITS.topicMax, { empty: true });
  db.prepare('UPDATE chat_rooms SET topic = ? WHERE id = ?').run(topic, id);
  emitEvent(db, { type: 'topic', roomId: id, user: ctx.user || 'admin', text: topic });
}

/** PUT /rooms/:id/name {name}: a moderator renames the room; the name stays unique. */
export function renameRoom(db: Database.Database, ctx: ChatCtx, id: string, b: Body): void {
  const room = getRoom(db, id);
  requireMod(db, room, ctx, 'topic');
  const name = roomNameOf(b);
  const key = name.toLowerCase();
  const clash = db.prepare('SELECT name FROM chat_rooms WHERE owner_board = ? AND name_key = ? AND id <> ?').get(room.owner_board, key, id) as { name: string } | undefined;
  if (clash) throw new SurfaceError('conflict', 409, `a room named "${clash.name}" exists`);
  db.prepare('UPDATE chat_rooms SET name = ?, name_key = ? WHERE id = ?').run(name, key, id);
  emitEvent(db, { type: 'room_renamed', roomId: id, user: ctx.user || 'admin', text: name });
}

/** POST /rooms/:id/typing {text}: the caller's whole input buffer ('' = stopped). Members only; text is trimmed to 200 characters. */
export const TYPING_TEXT_MAX = 200;
/** Minimum ms between typing previews from one caller: a preview per keystroke fans a repaint out to every room member, so the hub drops an identical repeat (a keepalive) inside the window. A changed buffer always goes through at once; the web client throttles its own sends. */
export const TYPING_PREVIEW_MIN_MS = 2000;
/** Last typing preview per room+user, so repeats inside the window are dropped. */
const typingLast = new Map<string, { text: string; at: number }>();
export function setTyping(db: Database.Database, ctx: ChatCtx, id: string, b: Body): void {
  const room = getRoom(db, id);
  requireMemberOf(db, room.id, ctx);
  const text = str(b, 'text', Number.MAX_SAFE_INTEGER, { empty: true }).slice(0, TYPING_TEXT_MAX);
  if (text !== '') {
    const prev = typingLast.get(`${room.id}\n${ctx.user}`);
    const now = Date.now();
    touchActivity(db, ctx.user);
    if (prev && prev.text === text && now - prev.at < TYPING_PREVIEW_MIN_MS) return;
    typingLast.set(`${room.id}\n${ctx.user}`, { text, at: now });
    if (typingLast.size > 2000) {
      const cutoff = now - 5 * 60 * 1000;
      for (const [k, v] of typingLast) if (v.at < cutoff) typingLast.delete(k);
    }
  } else {
    typingLast.delete(`${room.id}\n${ctx.user}`);
  }
  // `client` (a per-tab id) rides in the event ref, so one user's other tab can tell its own echo apart.
  const client = typeof b.client === 'string' ? b.client.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) : '';
  emitEvent(db, { type: 'typing', roomId: id, user: ctx.user, text, ref: client });
}

/** The room's message of the day (the TS door's /motd): moderators and the owner only, empty clears it. */
export function setRoomMotd(db: Database.Database, ctx: ChatCtx, id: string, b: Body): void {
  const room = getRoom(db, id);
  requireMod(db, room, ctx, 'topic');
  const motd = str(b, 'motd', CHAT_LIMITS.contentMax, { empty: true });
  db.prepare('UPDATE chat_rooms SET motd = ? WHERE id = ?').run(motd, id);
  emitEvent(db, { type: 'room_motd', roomId: id, user: ctx.user || 'admin', text: motd });
}

export function setVisibility(db: Database.Database, ctx: ChatCtx, id: string, b: Body): void {
  const room = getRoom(db, id);
  requireOwner(room, ctx);
  if (b.visibility !== 'public' && b.visibility !== 'private') throw new SurfaceError('bad_request', 400, 'visibility must be public or private');
  db.prepare('UPDATE chat_rooms SET visibility = ? WHERE id = ?').run(b.visibility, id);
}

export function deleteRoom(db: Database.Database, ctx: ChatCtx, id: string, filesDir: string | null = null): void {
  const room = getRoom(db, id);
  requireOwner(room, ctx);
  emitEvent(db, { type: 'room_deleted', roomId: id, user: ctx.user || 'admin', text: room.name });
  db.prepare('UPDATE chat_rooms SET deleted_at = ?, name_key = ? WHERE id = ?').run(nowSec(), `${room.name.toLowerCase()}~deleted~${id}`, id);
  db.prepare('DELETE FROM chat_members WHERE room_id = ?').run(id);
  db.prepare('DELETE FROM chat_memberships WHERE room_id = ?').run(id);
  // The room row is only soft-deleted, so the cascade never fires: the canvas goes with the room here.
  db.prepare('DELETE FROM chat_canvas WHERE room_id = ?').run(id);
  removeRoomFiles(db, filesDir, id, ctx.user || 'admin', false);
}

/**
 * LiveChat's Archive Channel: the room leaves every list and cannot be joined,
 * but its messages, pins, canvas and files stay on the hub. Members hear
 * `room_deleted` (ref `archived`) so every client drops it like a delete.
 */
export function archiveRoom(db: Database.Database, ctx: ChatCtx, id: string): void {
  const room = getRoom(db, id);
  requireOwner(room, ctx);
  emitEvent(db, { type: 'room_deleted', roomId: id, user: ctx.user || 'admin', ref: 'archived', text: room.name });
  const now = nowSec();
  db.prepare('UPDATE chat_rooms SET deleted_at = ?, archived_at = ?, name_key = ? WHERE id = ?').run(now, now, `${room.name.toLowerCase()}~archived~${id}`, id);
  db.prepare('DELETE FROM chat_members WHERE room_id = ?').run(id);
  db.prepare('DELETE FROM chat_memberships WHERE room_id = ?').run(id);
}

export function clearRoom(db: Database.Database, ctx: ChatCtx, id: string, filesDir: string | null = null): void {
  const room = getRoom(db, id);
  requireOwner(room, ctx);
  const ids = db.prepare('SELECT id FROM chat_messages WHERE room_id = ? AND deleted_at IS NULL').all(id) as { id: string }[];
  for (const m of ids) unindexFts(db, m.id);
  db.prepare('UPDATE chat_messages SET deleted_at = ? WHERE room_id = ? AND deleted_at IS NULL').run(nowSec(), id);
  db.prepare('DELETE FROM chat_pins WHERE room_id = ?').run(id);
  emitEvent(db, { type: 'delete', roomId: id, user: ctx.user || 'admin', ref: '*' });
  removeRoomFiles(db, filesDir, id, ctx.user || 'admin', true);
}

// ---- motd, pins, search, emoji ----

export function getMotd(db: Database.Database): string {
  const r = db.prepare('SELECT text FROM chat_motd WHERE id = 1').get() as { text: string } | undefined;
  return r?.text ?? '';
}

export function setMotd(db: Database.Database, ctx: ChatCtx, b: Body): void {
  requireSysop(ctx);
  const text = str(b, 'text', CHAT_LIMITS.contentMax, { empty: true });
  db.prepare('INSERT INTO chat_motd (id, text) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text').run(text);
  emitEvent(db, { type: 'motd', user: ctx.user || 'admin', text });
}

export function listPins(db: Database.Database, ctx: ChatCtx, id: string): PinRow[] {
  const room = getRoom(db, id);
  if (room.visibility === 'private' && !ctx.admin) requireMemberOf(db, id, ctx);
  const rows = db
    .prepare('SELECT p.message_id, m.user, m.content, m.created_at, p.pinned_by, p.at FROM chat_pins p JOIN chat_messages m ON m.id = p.message_id WHERE p.room_id = ? AND m.deleted_at IS NULL ORDER BY p.at')
    .all(id) as { message_id: string; user: string; content: string; created_at: number; pinned_by: string; at: number }[];
  return rows.map((r) => ({ messageId: r.message_id, user: r.user, content: r.content, pinnedBy: r.pinned_by, at: r.at, messageAt: r.created_at }));
}

export function pin(db: Database.Database, ctx: ChatCtx, id: string, b: Body, on: boolean, messageId?: string): void {
  const room = getRoom(db, id);
  requireMod(db, room, ctx, 'topic');
  const mid = on ? (typeof b.messageId === 'string' ? b.messageId : '') : messageId ?? '';
  if (on) {
    const m = getMessage(db, mid);
    if (m.room_id !== id) throw new SurfaceError('bad_request', 400, 'that message is in another room');
    db.prepare('INSERT OR IGNORE INTO chat_pins (room_id, message_id, pinned_by, at) VALUES (?, ?, ?, ?)').run(id, mid, ctx.user || 'admin', nowSec());
  } else {
    db.prepare('DELETE FROM chat_pins WHERE room_id = ? AND message_id = ?').run(id, mid);
  }
  emitEvent(db, { type: 'pin', roomId: id, user: ctx.user || 'admin', ref: mid, text: on ? '1' : '0' });
}

export function search(db: Database.Database, ctx: ChatCtx, q: { q?: unknown; room?: unknown; user?: unknown; limit?: unknown }): SearchHit[] {
  const f = parseSearchQuery(typeof q.q === 'string' ? q.q : '');
  const words = f.text.match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (words.length === 0) throw new SurfaceError('bad_request', 400, 'Add a word to search for, then filters such as from:name in:room has:link');
  const match = words.slice(0, 8).map((w) => `"${w}"`).join(' ');
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), CHAT_LIMITS.historyMax);
  let room = typeof q.room === 'string' ? q.room : '';
  if (f.room !== undefined) {
    const named = findRoom(listRooms(db, ctx), ctx, f.room);
    if (!named) throw new SurfaceError('not_found', 404, `No room named ${f.room}`);
    room = named.id;
  }
  // A handle alone ("spot") matches that handle on every board; "spot@UPROUGH" matches one.
  const user = f.from ?? (typeof q.user === 'string' ? q.user.trim() : '');
  // Date and has: filters run after the FTS match, so fetch the cap and trim to limit after filtering.
  const filtered = f.has.length > 0 || f.after !== undefined || f.before !== undefined;
  const rows = db
    .prepare(
      `SELECT m.id, m.seq, m.room_id, r.name, m.user, m.created_at, m.content
         FROM chat_messages_fts f JOIN chat_messages m ON m.rowid = f.rowid JOIN chat_rooms r ON r.id = m.room_id
        WHERE chat_messages_fts MATCH ? AND m.deleted_at IS NULL AND r.deleted_at IS NULL
          AND (? = '' OR m.room_id = ?)
          AND (? = '' OR lower(m.user) = lower(?) OR lower(substr(m.user, 1, instr(m.user, '@') - 1)) = lower(?))
          AND (r.visibility = 'public' OR ? = 1 OR EXISTS (SELECT 1 FROM chat_members c WHERE c.room_id = r.id AND c.user = ?))
        ORDER BY m.seq DESC LIMIT ?`
    )
    .all(match, room, room, user, user, user, ctx.admin ? 1 : 0, ctx.user, filtered ? CHAT_LIMITS.historyMax : limit) as
    { id: string; seq: number; room_id: string; name: string; user: string; created_at: number; content: string }[];
  return rows.filter((r) =>
    (f.after === undefined || r.created_at >= f.after) &&
    (f.before === undefined || r.created_at < f.before) &&
    f.has.every((k) => SEARCH_HAS[k].test(r.content))).slice(0, limit).map((r) => ({ id: r.id, seq: r.seq, room: r.name, user: r.user, at: r.created_at, content: r.content }));
}

/**
 * The caller's board's custom emoji. putEmoji/deleteEmoji act on one board, so the list must too:
 * a merged list kept a name another board still had after this board removed it. A hub admin
 * session without a board sees every board's rows.
 */
export function listEmoji(db: Database.Database, ctx: ChatCtx): EmojiRow[] {
  const rows = db.prepare(
    "SELECT board_id, name, data_url, display, ascii FROM chat_emoji WHERE (? = '' OR lower(board_id) = lower(?)) ORDER BY board_id, name"
  ).all(ctx.boardId, ctx.boardId) as
    { board_id: string; name: string; data_url: string; display: string; ascii: string }[];
  return rows.map((r) => ({ boardId: r.board_id, name: r.name, dataUrl: r.data_url, display: r.display, ascii: r.ascii }));
}

function checkEmojiText(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length === 0 || Buffer.byteLength(v, 'utf8') > CHAT_LIMITS.emojiMaxBytes || /[|\r\n]/.test(v)) {
    throw new SurfaceError('bad_request', 400, `${what} must be 1 to 32 bytes without | or line breaks`);
  }
  return v;
}

/** Body is {display, ascii} (the LiveChat door's custom emoji) or {dataUrl} (an image). */
export function putEmoji(db: Database.Database, ctx: ChatCtx, name: string, b: Body, boardId: string): void {
  requireSysop(ctx);
  if (!/^[A-Za-z0-9_]{1,32}$/.test(name)) throw new SurfaceError('bad_request', 400, 'emoji name must be 1 to 32 letters, digits or _');
  if (b.dataUrl === undefined && (b.display !== undefined || b.ascii !== undefined)) {
    const display = checkEmojiText(b.display, 'display');
    const ascii = checkEmojiText(b.ascii, 'ascii');
    db.prepare("INSERT OR REPLACE INTO chat_emoji (board_id, name, data_url, display, ascii) VALUES (?, ?, '', ?, ?)").run(boardId, name, display, ascii);
    emitEvent(db, { type: 'emoji', boardId, user: ctx.user, ref: name });
    return;
  }
  const url = b.dataUrl;
  if (typeof url !== 'string' || url.length > 24000 || !/^data:image\/(png|gif|jpeg);base64,[A-Za-z0-9+/=]+$/.test(url)) {
    throw new SurfaceError('bad_request', 400, 'send {display, ascii} or a base64 png, gif or jpeg dataUrl under 24000 characters');
  }
  db.prepare("INSERT OR REPLACE INTO chat_emoji (board_id, name, data_url, display, ascii) VALUES (?, ?, ?, '', '')").run(boardId, name, url);
  emitEvent(db, { type: 'emoji', boardId, user: ctx.user, ref: name });
}

/**
 * A board relays one of its own BBS events (the backend's bbsEventEmitter
 * payload). Only whitelisted data keys are kept, urlencoded into the text
 * field, so the plain-text events feed stays one row per event.
 */
export function relayBbsEvent(db: Database.Database, boardId: string, b: Body): number {
  const type = str(b, 'type', 32);
  if (!(BBS_EVENT_TYPES as readonly string[]).includes(type)) {
    throw new SurfaceError('bad_request', 400, `type must be one of ${BBS_EVENT_TYPES.join(', ')}`);
  }
  // A system notice (the board's SYSTEM UPDATE countdown) belongs to no user.
  const username = str(b, 'username', 64, { empty: type === 'system_notice' });
  const node = b.nodeId;
  if (typeof node !== 'number' || !Number.isInteger(node) || node < 0 || node > 999) {
    throw new SurfaceError('bad_request', 400, 'nodeId must be an integer from 0 to 999');
  }
  const data = (b.data !== null && typeof b.data === 'object' ? b.data : {}) as Body;
  const params = new URLSearchParams();
  for (const k of BBS_EVENT_DATA_KEYS) {
    const v = data[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') params.set(k, String(v).slice(0, 200));
  }
  const seq = emitEvent(db, { type: 'bbs', boardId, label: String(node), user: username, ref: type, text: params.toString() });
  postStatus(db, boardId, { type, username, nodeId: node, data: Object.fromEntries(params) });
  return seq;
}

export function deleteEmoji(db: Database.Database, ctx: ChatCtx, name: string, boardId: string): void {
  requireSysop(ctx);
  db.prepare('DELETE FROM chat_emoji WHERE board_id = ? AND name = ?').run(boardId, name);
  emitEvent(db, { type: 'emoji', boardId, user: ctx.user, ref: name });
}

export { validHandle };

// ---- Discord mirror (per-board opt-in, D2/D5/D6) ----

export function getDiscordMirror(db: Database.Database, ctx: ChatCtx): boolean {
  const r = db.prepare('SELECT discord_mirror FROM boards WHERE id = ?').get(ctx.boardId) as { discord_mirror: number } | undefined;
  return r?.discord_mirror === 1;
}

/** `/discord on|off`: the board's sysop decides whether its callers are copied to Discord. */
export function setDiscordMirror(db: Database.Database, ctx: ChatCtx, b: Body): boolean {
  requireSession(ctx);
  requireSysop(ctx); // a global admin too (sysop 2026-12-01)
  if (typeof b.on !== 'boolean') throw new SurfaceError('bad_request', 400, 'on must be true or false');
  const res = db.prepare('UPDATE boards SET discord_mirror = ? WHERE id = ? AND discord_mirror <> ?').run(b.on ? 1 : 0, ctx.boardId, b.on ? 1 : 0);
  if (res.changes > 0) emitEvent(db, { type: 'discord_mirror', user: ctx.user, ref: ctx.boardId.toUpperCase(), text: b.on ? '1' : '0' });
  return b.on;
}

/**
 * Everyone joined to any of `roomIds`, for the D7 label clash set only. No
 * permission check: the caller already holds rows from these rooms, and the
 * names are used to decide a label, never returned as rows.
 */
/** The room a message lives in; 404 when the message is gone. */
export function roomOfMessage(db: Database.Database, id: string): string {
  return getMessage(db, id).room_id;
}

export function memberUsers(db: Database.Database, roomIds: Iterable<string>): string[] {
  const ids = [...new Set(roomIds)].filter((x) => x);
  if (ids.length === 0) return [];
  const q = db.prepare('SELECT DISTINCT user FROM chat_members WHERE room_id = ?');
  const out = new Set<string>();
  for (const id of ids) for (const r of q.all(id) as { user: string }[]) out.add(r.user);
  return [...out];
}

/** The boards whose callers the bridge may copy to Discord, upper-cased as in user ids. */
export function discordMirrorBoards(db: Database.Database): string[] {
  return (db.prepare('SELECT id FROM boards WHERE discord_mirror = 1 AND chat_relay = 0 AND id <> ? ORDER BY id').all(CHAT_DISCORD_BOARD) as { id: string }[]).map((r) => r.id.toUpperCase());
}

// ---- Discord join: a board sysop links a Discord channel to the shared room ----

export type DiscordJoinRow = { id: number; channelId: string; status: 'linked' | 'failed'; error: string };

const SNOWFLAKE = /^\d{15,22}$/;

/** The Discord bridge's own board (relay), the only one that may publish the application id or report link errors. */
function requireDiscordBoard(ctx: ChatCtx): void {
  requireSession(ctx);
  if (ctx.boardId.toLowerCase() !== CHAT_DISCORD_BOARD.toLowerCase()) throw new SurfaceError('forbidden', 403, 'the Discord bridge only');
}

/** The invite URL for the bridge's bot; 404 bridge_not_ready until the bridge has published its application id. */
export function discordInvite(db: Database.Database, ctx: ChatCtx): { url: string; applicationId: string } {
  requireSession(ctx);
  const r = db.prepare('SELECT application_id FROM discord_app WHERE id = 1').get() as { application_id: string } | undefined;
  if (!r) throw new SurfaceError('not_found', 404, 'bridge_not_ready');
  // permissions: View Channel, Send Messages, Manage Webhooks, Read Message History, Attach Files
  return { applicationId: r.application_id, url: `https://discord.com/oauth2/authorize?client_id=${r.application_id}&scope=bot&permissions=536972288` };
}

/** `/discord join`: link `channelId` to the shared LiveChat room at once (no approval). 409 when already linked. */
export function requestDiscordJoin(db: Database.Database, ctx: ChatCtx, b: Body): { id: number; status: 'linked' } {
  requireSession(ctx);
  requireSysop(ctx); // a global admin too (sysop 2026-12-01)
  const channelId = typeof b.channelId === 'string' ? b.channelId.trim() : '';
  if (!SNOWFLAKE.test(channelId)) throw new SurfaceError('bad_request', 400, 'channelId must be a Discord channel id (15 to 22 digits)');
  const room = db.prepare('SELECT id FROM chat_rooms WHERE owner_board = ? AND name_key = ?').get(CHAT_HUB_BOARD, CHAT_DEFAULT_ROOM_KEY) as { id: string } | undefined;
  if (!room) throw new SurfaceError('not_found', 404, 'no shared room');
  if (db.prepare("SELECT 1 FROM discord_links WHERE channel_id = ? AND status = 'linked'").get(channelId)) {
    throw new SurfaceError('conflict', 409, 'channel already linked');
  }
  const live = (db.prepare("SELECT COUNT(*) AS n FROM discord_links WHERE board_id = ? AND status = 'linked'").get(ctx.boardId) as { n: number }).n;
  if (live >= 5) throw new SurfaceError('conflict', 409, 'this board already has 5 linked channels');
  // A failed row for the same channel is replaced by the new request.
  db.prepare("DELETE FROM discord_links WHERE channel_id = ? AND status = 'failed'").run(channelId);
  const id = Number(
    db.prepare("INSERT INTO discord_links (room, channel_id, board_id, status, requested_by, requested_at) VALUES (?, ?, ?, 'linked', ?, ?)")
      .run(room.id, channelId, ctx.boardId, ctx.user, nowSec()).lastInsertRowid,
  );
  emitEvent(db, { type: 'discord_link', user: ctx.user, ref: String(id), text: 'linked' });
  return { id, status: 'linked' };
}

/** This board's requests, newest first. */
export function listOwnDiscordJoins(db: Database.Database, ctx: ChatCtx): DiscordJoinRow[] {
  requireSession(ctx);
  requireSysop(ctx); // a global admin too (sysop 2026-12-01)
  const rows = db.prepare('SELECT id, channel_id, status, error FROM discord_links WHERE board_id = ? ORDER BY id DESC').all(ctx.boardId) as { id: number; channel_id: string; status: 'linked' | 'failed'; error: string | null }[];
  return rows.map((r) => ({ id: r.id, channelId: r.channel_id, status: r.status, error: r.error ?? '' }));
}

/** The bridge publishes its Discord application id at login (idempotent). */
export function setDiscordApp(db: Database.Database, ctx: ChatCtx, b: Body): void {
  requireDiscordBoard(ctx);
  const id = typeof b.applicationId === 'string' ? b.applicationId.trim() : '';
  if (!SNOWFLAKE.test(id)) throw new SurfaceError('bad_request', 400, 'applicationId must be digits');
  db.prepare('INSERT INTO discord_app (id, application_id, at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET application_id = excluded.application_id, at = excluded.at').run(id, nowSec());
}

/** The bridge could not use a link: status failed plus the reason shown by `/discord status`. */
export function reportDiscordLinkError(db: Database.Database, ctx: ChatCtx, id: number, b: Body): void {
  requireDiscordBoard(ctx);
  const error = typeof b.error === 'string' ? b.error.slice(0, 200) : '';
  const res = db.prepare("UPDATE discord_links SET status = 'failed', error = ? WHERE id = ?").run(error, id);
  if (res.changes === 0) throw new SurfaceError('not_found', 404, 'no such link');
  emitEvent(db, { type: 'discord_link', user: ctx.user, ref: String(id), text: 'failed' });
}

/** Rows for links.txt: the links the bridge must run. */
export function linkedDiscordLinks(db: Database.Database): (string | number)[][] {
  const rows = db.prepare("SELECT id, room, channel_id, board_id FROM discord_links WHERE status = 'linked' ORDER BY id").all() as { id: number; room: string; channel_id: string; board_id: string }[];
  return rows.map((r) => [r.id, r.room, r.channel_id, r.board_id]);
}

/** Admin unlink (`DELETE /admin/discord/links/:id`); false when there was no such link. */
export function deleteDiscordLink(db: Database.Database, id: number): boolean {
  const res = db.prepare('DELETE FROM discord_links WHERE id = ?').run(id);
  if (res.changes > 0) emitEvent(db, { type: 'discord_link', user: '', ref: String(id), text: 'removed' });
  return res.changes > 0;
}

// ---- shared canvas (/draw): art rooms only ----

function canvasRoom(db: Database.Database, ctx: ChatCtx, id: string): RoomRec {
  const room = getRoom(db, id);
  requireMemberOf(db, room.id, ctx);
  if (room.kind !== 'art') throw new SurfaceError('forbidden', 403, 'only an art room has a canvas');
  return room;
}

/** The room's canvas row, created blank on first touch. */
function canvasRow(db: Database.Database, roomId: string): { rev: number; cells: Buffer } {
  db.prepare('INSERT OR IGNORE INTO chat_canvas (room_id, rev, cells, updated_at) VALUES (?, 0, ?, ?)').run(roomId, blankCanvas(), nowSec());
  return db.prepare('SELECT rev, cells FROM chat_canvas WHERE room_id = ?').get(roomId) as { rev: number; cells: Buffer };
}

/** GET canvas.txt: rows `from`..`from+count-1`, stopping early before the reply passes `maxBytes`. */
export function getCanvas(db: Database.Database, ctx: ChatCtx, id: string, q: Record<string, unknown>): { rev: number; rows: [number, string][] } {
  const room = canvasRoom(db, ctx, id);
  const num = (v: unknown, d: number): number => (v === undefined ? d : Math.max(0, Math.floor(Number(v)) || 0));
  const from = Math.min(num(q.from, 0), CANVAS_ROWS);
  const count = Math.min(num(q.count, CANVAS_ROWS), CANVAS_ROWS - from);
  const maxBytes = Math.max(64, Math.min(num(q.maxBytes, CHAT_LIMITS.replyMaxBytes), CHAT_LIMITS.replyMaxBytes));
  const { rev, cells } = canvasRow(db, room.id);
  const rows: [number, string][] = [];
  let used = 32; // header line
  for (let y = from; y < from + count; y++) {
    const enc = encodeRow(cells, y);
    used += String(y).length + 1 + enc.length + 2;
    if (used > maxBytes && rows.length > 0) break;
    rows.push([y, enc]);
  }
  return { rev, rows };
}

/** POST canvas {base, ops}: apply in arrival order (last writer wins per cell), rev + 1, emit one `canvas` event. */
export function applyCanvasOps(db: Database.Database, ctx: ChatCtx, id: string, b: Body): { rev: number } {
  const room = canvasRoom(db, ctx, id);
  charge([{ key: `chat:canvas:${ctx.sid ?? ctx.user}`, limit: { max: CHAT_LIMITS.canvasPostsPerSession, windowSeconds: CHAT_LIMITS.canvasWindowMs / 1000 } }]);
  const ops = b.ops;
  if (typeof ops !== 'string' || ops.length === 0) throw new SurfaceError('bad_request', 422, 'ops must be a non-empty string');
  if (ops.length > CHAT_LIMITS.canvasOpsMax) throw new SurfaceError('too_long', 413, `ops is longer than ${CHAT_LIMITS.canvasOpsMax} bytes`);
  let parsed;
  try {
    parsed = parseOps(ops, CHAT_LIMITS.canvasCellsMax);
  } catch (err) {
    if (err instanceof CanvasGrammarError) throw new SurfaceError('bad_request', 422, `bad ops at byte ${err.offset}: ${err.message}`);
    throw err;
  }
  if (parsed.clear) requireCanvasClear(db, room, ctx);
  const row = canvasRow(db, room.id);
  applyParsed(row.cells, parsed);
  const rev = row.rev + 1;
  db.prepare('UPDATE chat_canvas SET rev = ?, cells = ?, updated_at = ? WHERE room_id = ?').run(rev, row.cells, nowSec(), room.id);
  emitEvent(db, { type: 'canvas', roomId: room.id, user: ctx.user, ref: String(rev), text: ops });
  return { rev };
}
