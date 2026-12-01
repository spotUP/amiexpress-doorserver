/**
 * Boards: the only identity that may report an event.
 *
 * A board key is `Board <id>.<secret>` (D1). The id rides in the key because
 * verifyPassword (src/auth.ts) is a deliberate ~50 ms scrypt: with an opaque
 * key the server would have to hash the presented secret against every board
 * row on every request - O(boards) x 50 ms on the hottest write path in the
 * system. Naming the row makes it exactly one lookup and exactly one hash.
 * The board id is not a secret; it is already the prefix of every `ref` the
 * board sends.
 *
 * Even one hash per POST /events is 5 s of CPU per hundred flushes, so a
 * verified key is remembered for five minutes (D2). The row is STILL read on
 * every request - the cache saves the scrypt, never the SELECT - and the
 * entry is honoured only while that row's key hash is unchanged. A rotation
 * therefore bites on the very next request with nothing to flush and no
 * window to wait out.
 */
import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { NextFunction, Request, Response } from 'express';
import { hashPassword, verifyPassword } from '../auth';
import { withAchievementsDb } from './db';
import { SurfaceError } from './errors';
import { ensureBoardRooms, setChatChannel } from '../chat/board-rooms';
import { USER_COLUMNS, rekeyUserColumns, rethreadDms } from '../chat/accounts';
import type { AchievementsConfig } from './config';

/** The same slug shape the ref prefix and the URL segment use. */
export const BOARD_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;

/** 24 random bytes, base64url: no '.', so the key splits at its first one. */
const SECRET_BYTES = 24;

/** How long a verified key is trusted without a second scrypt (D2). */
const KEY_CACHE_TTL_MS = 5 * 60 * 1000;

export interface BoardRow {
  id: string;
  name: string;
  contact: string | null;
  key_hash: string;
  created_at: number;
  suspended_at: number | null;
  /** 1 = a relay board: its chat session may speak `as` its own users (Discord bridge). Admin-set. */
  chat_relay: number;
  /** 1 = the board's sysop opted its callers into the Discord mirror. */
  discord_mirror: number;
  /** PLP/1 login key, plpKeyOf(secret); null until the board's next verified request. */
  plp_key: string | null;
}

/** The board a request proved it is, attached by requireBoard. */
export interface BoardRequest extends Request {
  board?: { id: string; name: string; suspended: boolean };
}

/**
 * The PLP/1 login key (migration 15): derived from the secret so the board can
 * compute it and the hub can store it without storing the secret itself.
 */
export function plpKeyOf(secret: string): string {
  return crypto.createHmac('sha256', secret).update('PLP/1 board key').digest('hex');
}

function newSecret(): string {
  return crypto.randomBytes(SECRET_BYTES).toString('base64url');
}

function requireBoardId(id: string): void {
  if (!BOARD_ID.test(id)) {
    throw new SurfaceError(
      'bad_request',
      400,
      `board id "${id}" is not a lowercase slug of 2 to 32 characters`
    );
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Mint a board. Returns the ONE-TIME plaintext key: only the scrypt hash of
 * its secret half is stored, so a leaked database yields no usable key.
 */
export function createBoard(
  db: Database.Database,
  id: string,
  name: string,
  contact: string | null
): { id: string; key: string } {
  requireBoardId(id);
  if (db.prepare('SELECT id FROM boards WHERE id = ?').get(id)) {
    // Checked before the hash, not after: a duplicate must not cost 50 ms,
    // and the stored hash of the EXISTING board is never touched.
    throw new SurfaceError('board_exists', 409, `board "${id}" already exists`);
  }
  const secret = newSecret();
  // discord_mirror starts on (owner ruling 2026-11-11): a new board's chat
  // reaches the shared Discord channel until its sysop types /discord off.
  // The column DEFAULT stays 0 from migration 11; SQLite cannot change it
  // without rebuilding the table, so the insert names the value.
  db.prepare(
    'INSERT INTO boards (id, name, contact, key_hash, created_at, discord_mirror, plp_key) VALUES (?, ?, ?, ?, ?, 1, ?)'
  ).run(id, name, contact, hashPassword(secret), nowSeconds(), plpKeyOf(secret));
  ensureBoardRooms(db, id);
  return { id, key: `${id}.${secret}` };
}

/** Printable ASCII only: the name is shown in every chat log via board_joined. */
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;
const NAME_MAX = 40;
const CONTACT_MAX = 80;
const SLUG_MAX = 32;
const SUFFIX_MAX = 99;

export interface BoardRegistration {
  name: string;
  sysop: string;
  /** What lands in boards.contact: "<sysop>" or "<sysop> <contact>". */
  contact: string;
}

function badRegistration(detail: string): SurfaceError {
  return new SurfaceError('bad_request', 400, detail);
}

/**
 * Validate a self-service registration body. Pure. name and sysop are 1-40
 * printable ASCII characters (no control characters, no high bytes), contact
 * is optional and at most 80 printable ASCII characters.
 */
export function validateRegistration(body: unknown): BoardRegistration {
  const b = (body ?? {}) as { name?: unknown; sysop?: unknown; contact?: unknown };
  const field = (label: string, v: unknown, max: number, required: boolean): string => {
    if (v === undefined || v === null || v === '') {
      if (required) throw badRegistration(`${label} is required`);
      return '';
    }
    if (typeof v !== 'string') throw badRegistration(`${label} must be a string`);
    const t = v.trim();
    if (t.length === 0 && required) throw badRegistration(`${label} is required`);
    if (t.length > max) throw badRegistration(`${label} is at most ${max} characters`);
    if (t.length > 0 && !PRINTABLE_ASCII.test(t)) {
      throw badRegistration(`${label} must be printable ASCII (no control characters)`);
    }
    return t;
  };
  const name = field('name', b.name, NAME_MAX, true);
  const sysop = field('sysop', b.sysop, NAME_MAX, true);
  const contact = field('contact', b.contact, CONTACT_MAX, false);
  return { name, sysop, contact: contact ? `${sysop} ${contact}` : sysop };
}

/** Lowercase, non [a-z0-9] -> '-', collapsed and trimmed, max 32; under 2 chars -> 'board'. */
export function deriveBoardSlug(name: string, maxLen: number = SLUG_MAX): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug.length < 2 ? 'board' : slug;
}

/** The base slug, then base-2 .. base-99, each kept within 32 characters. */
export function slugCandidates(name: string): string[] {
  const base = deriveBoardSlug(name);
  const out = [base];
  for (let n = 2; n <= SUFFIX_MAX; n += 1) {
    const suffix = `-${n}`;
    out.push(base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '') + suffix);
  }
  return out;
}

/** Mint a board for a validated registration, retrying the slug on collision. */
export function registerBoard(
  db: Database.Database,
  reg: BoardRegistration
): { id: string; key: string } {
  for (const id of slugCandidates(reg.name)) {
    try {
      const minted = createBoard(db, id, reg.name, reg.contact);
      auditBoard(db, minted.id, 'board:register', 1);
      return minted;
    } catch (e) {
      if (e instanceof SurfaceError && e.code === 'board_exists') continue;
      throw e;
    }
  }
  throw new SurfaceError('board_exists', 409, 'no free board id for that name');
}

/** A fresh secret for an existing board. The old key stops on the next request. */
export function rotateBoardKey(db: Database.Database, id: string): { id: string; key: string } {
  const secret = newSecret();
  const res = db.prepare('UPDATE boards SET key_hash = ?, plp_key = ? WHERE id = ?').run(hashPassword(secret), plpKeyOf(secret), id);
  if (res.changes === 0) {
    throw new SurfaceError('bad_request', 400, `board "${id}" does not exist`);
  }
  return { id, key: `${id}.${secret}` };
}

/**
 * Every column that holds a board id (findings 2026-12-01-board-id-rename.md section 3).
 * chat_sessions is not here: a rename ends the board's sessions and its callers re-join.
 * events.ref keeps its old `<old>:` prefix as history; the PK is (board_id, ref) so new refs never clash.
 */
export const BOARD_COLUMNS: readonly { table: string; col: string }[] = [
  { table: 'links', col: 'board_id' },
  { table: 'events', col: 'board_id' },
  { table: 'unlocks', col: 'board_id' },
  { table: 'board_audit', col: 'board_id' },
  { table: 'requests', col: 'board_id' },
  { table: 'requests', col: 'claim_board_id' },
  { table: 'request_votes', col: 'board_id' },
  { table: 'chat_rooms', col: 'owner_board' },
  { table: 'chat_events', col: 'board_id' },
  { table: 'chat_events', col: 'origin_board' },
  { table: 'chat_files', col: 'board_id' },
  { table: 'account_links', col: 'board_id' },
  { table: 'chat_roles', col: 'board_id' },
  { table: 'chat_role_assignments', col: 'board_id' },
  { table: 'chat_emoji', col: 'board_id' },
  { table: 'chat_user_notes', col: 'board_id' },
  { table: 'discord_links', col: 'board_id' },
  { table: 'board_members', col: 'board_id' },
  { table: 'board_invites', col: 'board_id' },
  { table: 'chat_board_profiles', col: 'owner_board' }, // created lazily (board-profiles.ts): skipped when absent
];

/**
 * Rename a board id in one transaction: the boards row, every BOARD_COLUMNS row, the board's
 * `dim='board'` counters, every `<user>@<OLD>` user key (to `<user>@<NEW>`, DM threads rehashed),
 * and its two rooms (renamed to `channel`, or to the new id when none). key_hash is scrypt of the
 * secret alone, so the board's key becomes `<newId>.<same secret>`. Throws on a bad or taken id.
 */
export function renameBoard(
  db: Database.Database,
  oldId: string,
  newId: string,
  opts: { name?: string; channel?: string | null } = {}
): { id: string; moved: number; users: number } {
  requireBoardId(newId);
  if (opts.name !== undefined && (!PRINTABLE_ASCII.test(opts.name) || opts.name.length > NAME_MAX)) {
    throw new SurfaceError('bad_request', 400, `name must be 1 to ${NAME_MAX} printable ASCII characters`);
  }
  const old = db.prepare('SELECT id, chat_channel FROM boards WHERE id = ?').get(oldId) as { id: string; chat_channel: string | null } | undefined;
  if (!old) throw new SurfaceError('bad_request', 400, `board "${oldId}" does not exist`);
  if (db.prepare('SELECT 1 FROM boards WHERE lower(id) = lower(?)').get(newId)) {
    throw new SurfaceError('board_exists', 409, `board "${newId}" already exists`);
  }
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
  const result = db.transaction(() => {
    // New row first and old row last, so links/requests (REFERENCES boards ON DELETE CASCADE) never point nowhere.
    const cols = (db.prepare('PRAGMA table_info(boards)').all() as { name: string }[]).map((c) => c.name);
    const rest = cols.filter((c) => c !== 'id');
    db.prepare(`INSERT INTO boards (id, ${rest.join(', ')}) SELECT @new, ${rest.join(', ')} FROM boards WHERE id = @old`).run({ old: oldId, new: newId });
    // The rooms keep their names until setChatChannel below renames them from this channel.
    if (old.chat_channel === null) db.prepare('UPDATE boards SET chat_channel = ? WHERE id = ?').run(oldId, newId);
    if (opts.name !== undefined) db.prepare('UPDATE boards SET name = ? WHERE id = ?').run(opts.name, newId);

    const args = { old: oldId.toLowerCase(), new: newId };
    let moved = 0;
    for (const c of BOARD_COLUMNS) {
      if (!tables.has(c.table)) continue;
      moved += db.prepare(`UPDATE ${c.table} SET ${c.col} = @new WHERE lower(${c.col}) = @old`).run(args).changes;
    }
    moved += db.prepare("UPDATE counter_dims SET dim_value = @new WHERE dim = 'board' AND lower(dim_value) = @old").run(args).changes;
    moved += db.prepare('UPDATE counter_dims SET grp = @new WHERE lower(grp) = @old').run(args).changes;
    db.prepare('DELETE FROM chat_sessions WHERE lower(board_id) = @old').run({ old: args.old });

    // Legacy user keys `<user>@<OLD>` (and status@<OLD>) become `<user>@<NEW>`.
    const suffix = `@${oldId.toLowerCase()}`;
    const users = new Set<string>();
    for (const c of USER_COLUMNS) {
      if (!tables.has(c.table)) continue;
      const rows = db.prepare(`SELECT DISTINCT ${c.col} AS u FROM ${c.table} WHERE lower(substr(${c.col}, -length(@s))) = @s`).all({ s: suffix }) as { u: string }[];
      for (const r of rows) users.add(r.u.slice(0, -suffix.length).toLowerCase());
    }
    for (const handle of users) {
      const to = `${handle}@${newId.toUpperCase()}`;
      moved += rekeyUserColumns(db, `${handle}${suffix}`, to);
      rethreadDms(db, to);
    }

    db.prepare('DELETE FROM boards WHERE id = ?').run(oldId);
    setChatChannel(db, newId, opts.channel ?? null);
    return { id: newId, moved, users: users.size };
  })();
  dropBoardKeyCache(oldId);
  return result;
}

export function setBoardSuspended(db: Database.Database, id: string, suspended: boolean): void {
  const res = db
    .prepare('UPDATE boards SET suspended_at = ? WHERE id = ?')
    .run(suspended ? nowSeconds() : null, id);
  if (res.changes === 0) {
    throw new SurfaceError('bad_request', 400, `board "${id}" does not exist`);
  }
}

export function setBoardRelay(db: Database.Database, id: string, relay: boolean): void {
  const res = db.prepare('UPDATE boards SET chat_relay = ? WHERE id = ?').run(relay ? 1 : 0, id);
  if (res.changes === 0) {
    throw new SurfaceError('bad_request', 400, `board "${id}" does not exist`);
  }
}

export function getBoard(db: Database.Database, id: string): BoardRow | null {
  const row = db
    .prepare('SELECT id, name, contact, key_hash, created_at, suspended_at, chat_relay, discord_mirror, plp_key FROM boards WHERE id = ?')
    .get(id) as BoardRow | undefined;
  return row ?? null;
}

export function listBoards(db: Database.Database): BoardRow[] {
  return db
    .prepare(
      'SELECT id, name, contact, key_hash, created_at, suspended_at, chat_relay, discord_mirror, plp_key FROM boards ORDER BY id'
    )
    .all() as BoardRow[];
}

/**
 * `<board-id> <action> <count>` on every accepted write (spec, Component 1).
 * One row per request, not one per event: the count is what makes a runaway
 * board visible without a row per message it ever reported.
 */
export function auditBoard(
  db: Database.Database,
  boardId: string | null,
  action: string,
  count: number,
  now: number = nowSeconds()
): void {
  db.prepare('INSERT INTO board_audit (board_id, action, count, at) VALUES (?, ?, ?, ?)').run(
    boardId,
    action,
    count,
    now
  );
}

interface VerifiedKey {
  boardId: string;
  /** The row's hash AT THE MOMENT of verification; a rotation changes it. */
  keyHash: string;
  verifiedAt: number;
}

/** sha256(presented key) -> what verifying it proved. Never the key itself. */
const verifiedKeys = new Map<string, VerifiedKey>();

/** How many scrypt verifications this process has run for board keys. */
let verifyCount = 0;

/** Forget every verified key of a board (a rename: the old id must re-verify, and has no row to verify against). */
function dropBoardKeyCache(boardId: string): void {
  for (const [fp, v] of verifiedKeys) if (v.boardId === boardId) verifiedKeys.delete(fp);
}

/** The cache is process-local state; a suite that counts hashes clears it. */
export function _clearBoardKeyCacheForTests(): void {
  verifiedKeys.clear();
  verifyCount = 0;
}

/** The instrument AC-20's R4 row reads: 0 more hashes means the cache held. */
export function _boardKeyVerifyCountForTests(): number {
  return verifyCount;
}

export interface PresentedKey {
  boardId: string;
  secret: string;
  fingerprint: string;
}

/**
 * `Authorization: Board <id>.<secret>`, or null for anything else. The split
 * is at the FIRST '.', which is unambiguous: a board id cannot contain one
 * and base64url never produces one.
 */
export function parseBoardKey(header: string | undefined): PresentedKey | null {
  if (!header) return null;
  const space = header.indexOf(' ');
  if (space <= 0) return null;
  if (header.slice(0, space).toLowerCase() !== 'board') return null;
  const key = header.slice(space + 1).trim();
  const dot = key.indexOf('.');
  if (dot <= 0 || dot === key.length - 1) return null;
  const boardId = key.slice(0, dot);
  if (!BOARD_ID.test(boardId)) return null;
  return {
    boardId,
    secret: key.slice(dot + 1),
    fingerprint: crypto.createHash('sha256').update(key).digest('hex'),
  };
}

/** GET and HEAD read; everything else is a write a suspension must stop. */
function isRead(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

/**
 * Gate for every board-facing route under /achievements/v1.
 *
 * 401 for a missing, malformed or wrong key, and the three cases are
 * deliberately indistinguishable: the refusal never says which half of
 * `<id>.<secret>` was wrong, and never echoes either half.
 *
 * 403 for a suspended board's WRITES. Its reads still work: suspension is
 * how a sysop stops a board reporting, not how a door's catalog display is
 * broken for its callers, and everything a read returns is data that board
 * could already see.
 */
export function requireBoard(ach: AchievementsConfig) {
  return (req: BoardRequest, res: Response, next: NextFunction): void => {
    const presented = parseBoardKey(req.get('authorization') ?? undefined);
    if (!presented) {
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }
    const row = withAchievementsDb(ach, (db) => getBoard(db, presented.boardId), {
      readonly: true,
    });
    if (!row) {
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }

    const cached = verifiedKeys.get(presented.fingerprint);
    const cacheHolds =
      cached !== undefined &&
      cached.boardId === row.id &&
      cached.keyHash === row.key_hash &&
      Date.now() - cached.verifiedAt < KEY_CACHE_TTL_MS;

    if (!cacheHolds) {
      verifyCount += 1;
      if (!verifyPassword(presented.secret, row.key_hash)) {
        verifiedKeys.delete(presented.fingerprint);
        res.status(401).json({ error: 'unauthenticated' });
        return;
      }
      // Boards minted before migration 15 get their PLP/1 key on their first verified request.
      const plpKey = plpKeyOf(presented.secret);
      if (row.plp_key !== plpKey) {
        withAchievementsDb(ach, (db) => db.prepare('UPDATE boards SET plp_key = ? WHERE id = ? AND key_hash = ?').run(plpKey, row.id, row.key_hash));
      }
      verifiedKeys.set(presented.fingerprint, {
        boardId: row.id,
        keyHash: row.key_hash,
        verifiedAt: Date.now(),
      });
    }

    const suspended = row.suspended_at !== null;
    if (suspended && !isRead(req.method)) {
      res.status(403).json({ error: 'board_suspended' });
      return;
    }

    req.board = { id: row.id, name: row.name, suspended };
    next();
  };
}
