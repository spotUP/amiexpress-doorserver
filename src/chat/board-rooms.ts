/**
 * A board's own Partyline rooms: `#<chan>` (chat) and `#<chan>/status` (its BBS
 * events, posted as `status@<BOARDID>`). <chan> is boards.chat_channel, or the
 * board id while that is NULL. A rename moves the rows, so ids and history stay.
 */
import type Database from 'better-sqlite3';
import { CHAT_HUB_BOARD, CHAT_LIMITS } from '../../contract/chat-types';
import { SurfaceError } from '../achievements/errors';
import { nowSec } from './config';
import { emitEvent } from './events';
import { newId } from './sessions';
import { indexFts } from './store';

const STATUS_SUFFIX = '/status';
/** A board's status feed: nobody chats in it, so pick lists leave it out (sysop 2026-12-02). */
export const isStatusRoom = (name: string): boolean => name.endsWith(STATUS_SUFFIX);
const CHANNEL_MAX = CHAT_LIMITS.roomNameMax - 1 - STATUS_SUFFIX.length; // '#' + chan + '/status' must fit a room name

function channelOf(db: Database.Database, boardId: string): string {
  const r = db.prepare('SELECT chat_channel FROM boards WHERE id = ?').get(boardId) as { chat_channel: string | null } | undefined;
  return r?.chat_channel ?? boardId;
}

function ensureRoom(db: Database.Database, boardId: string, name: string, topic: string): string {
  const key = name.toLowerCase();
  const row = db.prepare('SELECT id FROM chat_rooms WHERE owner_board = ? AND name_key = ? AND deleted_at IS NULL').get(boardId, key) as { id: string } | undefined;
  if (row) return row.id;
  const id = newId('room');
  const owner = `status@${boardId.toUpperCase()}`;
  db.prepare('INSERT INTO chat_rooms (id, name, name_key, owner_board, owner_user, topic, visibility, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, name, key, boardId, owner, topic, 'public', 'text', nowSec()
  );
  emitEvent(db, { type: 'room_created', roomId: id, user: owner, text: name });
  return id;
}

/** Create `#<chan>` and `#<chan>/status` when missing; returns both ids. Idempotent. */
export function ensureBoardRooms(db: Database.Database, boardId: string): { chat: string; status: string } {
  const chan = channelOf(db, boardId);
  return {
    chat: ensureRoom(db, boardId, `#${chan}`, `Chat of ${boardId}`),
    status: ensureRoom(db, boardId, `#${chan}${STATUS_SUFFIX}`, `What is happening on ${boardId}`),
  };
}

/** The hub start: every board that joined before this existed gets its rooms. */
export function ensureAllBoardRooms(db: Database.Database): void {
  const ids = db.prepare('SELECT id FROM boards').all() as { id: string }[];
  for (const { id } of ids) ensureBoardRooms(db, id);
}

/** Set (or, with null, clear) a board's channel; renames its two rooms in place. Returns the channel now in force. */
export function setChatChannel(db: Database.Database, boardId: string, value: unknown): string {
  let chan = boardId;
  if (value !== null && value !== undefined && value !== '') {
    if (typeof value !== 'string') throw new SurfaceError('bad_request', 400, 'channel must be a string');
    chan = value.trim().replace(/^#/, '');
    if (!/^[A-Za-z0-9_.-]+$/.test(chan) || chan.length > CHANNEL_MAX) {
      throw new SurfaceError('bad_request', 400, `channel must be 1 to ${CHANNEL_MAX} characters of A-Z a-z 0-9 _ . -`);
    }
  }
  return db.transaction(() => {
    const old = channelOf(db, boardId);
    if (!db.prepare('SELECT 1 FROM boards WHERE id = ?').get(boardId)) throw new SurfaceError('bad_request', 400, `board "${boardId}" does not exist`);
    const oldKey = `#${old}`.toLowerCase();
    const key = `#${chan}`.toLowerCase();
    if (key === oldKey) {
      db.prepare('UPDATE boards SET chat_channel = ? WHERE id = ?').run(chan === boardId ? null : chan, boardId);
      ensureBoardRooms(db, boardId);
      return chan;
    }
    // Another board's channel, another board's default (its id) or any other room: refused.
    const taken = db.prepare('SELECT 1 FROM boards WHERE id <> ? AND (lower(chat_channel) = ? OR (chat_channel IS NULL AND lower(id) = ?))').get(boardId, chan.toLowerCase(), chan.toLowerCase());
    const inUse = db.prepare('SELECT 1 FROM chat_rooms WHERE owner_board IN (?, ?) AND deleted_at IS NULL AND (name_key = ? OR name_key = ?)').all(boardId, CHAT_HUB_BOARD, key, key + STATUS_SUFFIX); // names are per board, the Hub's stay reserved (sysop 2026-12-01)
    const mine = db.prepare('SELECT name_key FROM chat_rooms WHERE owner_board = ? AND deleted_at IS NULL AND name_key IN (?, ?)').all(boardId, oldKey, oldKey + STATUS_SUFFIX) as { name_key: string }[];
    if (taken || inUse.length > 0) throw new SurfaceError('conflict', 409, `channel "${chan}" is already in use`);
    const rename = db.prepare('UPDATE chat_rooms SET name = ?, name_key = ? WHERE owner_board = ? AND name_key = ? AND deleted_at IS NULL');
    for (const m of mine) {
      const suffix = m.name_key.slice(oldKey.length);
      rename.run(`#${chan}${suffix}`, key + suffix, boardId, m.name_key);
    }
    db.prepare('UPDATE boards SET chat_channel = ? WHERE id = ?').run(chan === boardId ? null : chan, boardId);
    ensureBoardRooms(db, boardId);
    return chan;
  })();
}

interface StatusEvent { type: string; username: string; nodeId: number; data: Record<string, string> }

/** The line a board's BBS event becomes in #<chan>/status, worded as the LIVECHAT door's getEventMessage; null = no status line. */
export function statusLine(e: StatusEvent): string | null {
  const d = e.data;
  const from = (w: string): string => (d.conferenceName ? ` ${w} ${d.conferenceName}` : '');
  switch (e.type) {
    case 'user_login': return `${e.username} has logged in (Node ${e.nodeId})`;
    case 'user_logout': return `${e.username} has logged off`;
    case 'upload': return `${e.username} uploaded "${d.fileName}"${from('to')}`;
    case 'download': return `${e.username} downloaded "${d.fileName}"${from('from')}`;
    case 'system_notice': return d.message ? d.message : null;
    default: return null; // door_activity, custom_door_event, command: the door has no getEventMessage line either
  }
}

/** Post one event line to the board's status room as status@<BOARDID>. */
export function postStatus(db: Database.Database, boardId: string, e: StatusEvent): void {
  if (e.username === 'Guest') return; // the door skips pre-login Guest activity too
  const line = statusLine(e);
  if (line === null) return;
  const roomId = ensureBoardRooms(db, boardId).status;
  const user = `status@${boardId.toUpperCase()}`;
  const id = newId('m');
  db.prepare('INSERT INTO chat_messages (id, seq, room_id, user, content, client_id, reply_to, thread_id, created_at) VALUES (?, 0, ?, ?, ?, ?, NULL, NULL, ?)').run(id, roomId, user, line, `status-${id}`, nowSec());
  indexFts(db, id);
  const seq = emitEvent(db, { type: 'message', roomId, label: roomId, user, ref: id, text: line });
  db.prepare('UPDATE chat_messages SET seq = ? WHERE id = ?').run(seq, id);
}
