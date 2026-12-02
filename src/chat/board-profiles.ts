/**
 * Board profiles: the Discord-style "server" look of a board in web chat (sysop 2026-12-01).
 * Per owner board: display name, description, a square icon and a wide banner (both stored
 * as PNG). Anyone with a chat session reads them; the board's sysop chat account (the hub
 * account linked to the board's user slot 1, sent by the board as `board_sysop` when it opens
 * a session), a sysop session of that board, or a global admin edits them.
 */
import express, { Request, Response, Router } from 'express';
import type Database from 'better-sqlite3';
import { PNG } from 'pngjs';
import { SurfaceError } from '../achievements/errors';
import { CHAT_HUB_BOARD } from '../../contract/chat-types';
import { linkedAccount, validBbsUser } from './accounts';
import { emitEvent } from './events';
import { decodeImage, resample } from './image-decode';
import type { Rgb } from './image-decode';
import type { ChatCtx } from './sessions';

export const PROFILE_NAME_MAX = 32;
/** Discord's server description limit. */
export const PROFILE_DESCRIPTION_MAX = 190;
export const PROFILE_ICON_SIZE = 128;
export const PROFILE_BANNER_W = 960;
export const PROFILE_BANNER_H = 540;
/** The board proxy forwards at most 2 MB; the hub accepts a little more for direct callers. */
export const PROFILE_UPLOAD_MAX = 4 * 1024 * 1024;

export type ProfileImage = 'icon' | 'banner';

export interface BoardProfile {
  board: string;
  name: string;
  description: string;
  hasIcon: boolean;
  hasBanner: boolean;
  rev: number;
  canEdit: boolean;
}

interface ProfileRow {
  owner_board: string;
  name: string;
  description: string;
  has_icon: number;
  has_banner: number;
  sysop_bbs_user: string;
  rev: number;
}

const ensured = new WeakSet<Database.Database>();
function ensureTable(db: Database.Database): void {
  if (ensured.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS chat_board_profiles (
    owner_board TEXT PRIMARY KEY COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    icon BLOB,
    banner BLOB,
    sysop_bbs_user TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER
  )`);
  ensured.add(db);
}

const ROW_SQL = `SELECT owner_board, name, description, icon IS NOT NULL AS has_icon, banner IS NOT NULL AS has_banner, sysop_bbs_user, rev
  FROM chat_board_profiles`;

function rowOf(db: Database.Database, board: string): ProfileRow | undefined {
  ensureTable(db);
  return db.prepare(`${ROW_SQL} WHERE owner_board = ?`).get(board) as ProfileRow | undefined;
}

/** The canonical owner-board id (as chat_rooms stores it), or 404. */
export function boardId(db: Database.Database, raw: string): string {
  const want = raw.trim().toLowerCase();
  if (want === CHAT_HUB_BOARD) return CHAT_HUB_BOARD;
  const row = db.prepare('SELECT id FROM boards WHERE id = ? COLLATE NOCASE').get(want) as { id: string } | undefined;
  if (!row) throw new SurfaceError('not_found', 404, 'no such board');
  return row.id;
}

function upsert(db: Database.Database, board: string): void {
  ensureTable(db);
  db.prepare('INSERT INTO chat_board_profiles (owner_board) VALUES (?) ON CONFLICT(owner_board) DO NOTHING').run(board);
}

/** Called when a board opens a session: remember which BBS user is the board's sysop (user slot 1). */
export function recordBoardSysop(db: Database.Database, board: string, bbsUser: unknown): void {
  if (!validBbsUser(bbsUser)) return;
  upsert(db, board);
  db.prepare('UPDATE chat_board_profiles SET sysop_bbs_user = ? WHERE owner_board = ? AND sysop_bbs_user <> ?').run(bbsUser.trim(), board, bbsUser.trim());
}

/**
 * Accounts (lower-case handles) linked to a board's recorded sysop BBS user. A board-less
 * account session (web /chat login) carries sysop=0, so this is how it still reads as a sysop
 * (sysop 2026-12-02: spot listed under USERS).
 */
export function boardSysopHandles(db: Database.Database): Set<string> {
  ensureTable(db);
  const rows = db.prepare("SELECT owner_board, sysop_bbs_user FROM chat_board_profiles WHERE sysop_bbs_user <> ''").all() as { owner_board: string; sysop_bbs_user: string }[];
  const out = new Set<string>();
  for (const r of rows) {
    const acct = linkedAccount(db, r.owner_board, r.sysop_bbs_user);
    if (acct) out.add(acct.handle.toLowerCase());
  }
  return out;
}

/** A global admin edits any board; the hub board is admin-only; else the board's sysop account or a sysop session of the board. */
export function canEditProfile(db: Database.Database, ctx: ChatCtx, board: string): boolean {
  if (ctx.admin) return true;
  if (board.toLowerCase() === CHAT_HUB_BOARD) return false;
  if (ctx.sysop && ctx.boardId.toLowerCase() === board.toLowerCase()) return true;
  const sysop = rowOf(db, board)?.sysop_bbs_user ?? '';
  if (sysop === '') return false;
  const acct = linkedAccount(db, board, sysop);
  return acct !== null && acct.handle.toLowerCase() === ctx.user.toLowerCase();
}

function toProfile(db: Database.Database, ctx: ChatCtx, board: string, r: ProfileRow | undefined): BoardProfile {
  return {
    board,
    name: r?.name ?? '',
    description: r?.description ?? '',
    hasIcon: (r?.has_icon ?? 0) === 1,
    hasBanner: (r?.has_banner ?? 0) === 1,
    rev: r?.rev ?? 0,
    canEdit: canEditProfile(db, ctx, board),
  };
}

/** Every board's profile (the hub board first), defaults for boards that never set one. */
export function listProfiles(db: Database.Database, ctx: ChatCtx): BoardProfile[] {
  ensureTable(db);
  const rows = new Map((db.prepare(ROW_SQL).all() as ProfileRow[]).map((r) => [r.owner_board.toLowerCase(), r]));
  const boards = [CHAT_HUB_BOARD, ...(db.prepare('SELECT id FROM boards ORDER BY id').all() as { id: string }[]).map((b) => b.id)];
  return boards.map((b) => toProfile(db, ctx, b, rows.get(b.toLowerCase())));
}

function requireEdit(db: Database.Database, ctx: ChatCtx, raw: string): string {
  const board = boardId(db, raw);
  if (!canEditProfile(db, ctx, board)) throw new SurfaceError('forbidden', 403, "only the board's sysop or a global admin may edit its profile");
  upsert(db, board);
  return board;
}

function changed(db: Database.Database, ctx: ChatCtx, board: string): BoardProfile {
  db.prepare('UPDATE chat_board_profiles SET rev = rev + 1, updated_at = ? WHERE owner_board = ?').run(Math.floor(Date.now() / 1000), board);
  emitEvent(db, { type: 'board_profile', user: ctx.user, ref: board });
  return toProfile(db, ctx, board, rowOf(db, board));
}

function text(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new SurfaceError('bad_request', 400, `${field} must be a string`);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (s.length > max) throw new SurfaceError('bad_request', 400, `${field} is longer than ${max} characters`);
  return s;
}

export function setProfileText(db: Database.Database, ctx: ChatCtx, raw: string, body: Record<string, unknown>): BoardProfile {
  const board = requireEdit(db, ctx, raw);
  const name = text(body.name, 'name', PROFILE_NAME_MAX);
  const description = text(body.description, 'description', PROFILE_DESCRIPTION_MAX);
  if (name !== undefined) db.prepare('UPDATE chat_board_profiles SET name = ? WHERE owner_board = ?').run(name, board);
  if (description !== undefined) db.prepare('UPDATE chat_board_profiles SET description = ? WHERE owner_board = ?').run(description, board);
  return changed(db, ctx, board);
}

function crop(src: Rgb, x: number, y: number, w: number, h: number): Rgb {
  const out = Buffer.alloc(w * h * 3);
  for (let row = 0; row < h; row += 1) src.rgb.copy(out, row * w * 3, ((y + row) * src.w + x) * 3, ((y + row) * src.w + x + w) * 3);
  return { w, h, rgb: out };
}

function encodePng(img: Rgb): Buffer {
  const png = new PNG({ width: img.w, height: img.h, colorType: 2, inputHasAlpha: false });
  png.data = img.rgb;
  return PNG.sync.write(png, { colorType: 2, inputHasAlpha: false });
}

/** Icon: centre-cropped square, scaled to 128. Banner: centre-cropped to 16:9, scaled down to fit 960x540. */
export function processProfileImage(kind: ProfileImage, buf: Buffer): Buffer {
  const img = decodeImage(buf);
  if (!img) throw new SurfaceError('bad_request', 400, 'not a PNG, JPEG, GIF or IFF picture, or too large');
  if (kind === 'icon') {
    const side = Math.min(img.w, img.h);
    const sq = crop(img, Math.floor((img.w - side) / 2), Math.floor((img.h - side) / 2), side, side);
    return encodePng(resample(sq, PROFILE_ICON_SIZE, PROFILE_ICON_SIZE));
  }
  const ratio = PROFILE_BANNER_W / PROFILE_BANNER_H;
  const w = Math.min(img.w, Math.round(img.h * ratio));
  const h = Math.min(img.h, Math.round(w / ratio));
  const cut = crop(img, Math.floor((img.w - w) / 2), Math.floor((img.h - h) / 2), w, h);
  const scale = Math.min(1, PROFILE_BANNER_W / w);
  return encodePng(resample(cut, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))));
}

export function setProfileImage(db: Database.Database, ctx: ChatCtx, raw: string, kind: ProfileImage, buf: Buffer | null): BoardProfile {
  const board = requireEdit(db, ctx, raw);
  const png = buf === null ? null : processProfileImage(kind, buf);
  db.prepare(`UPDATE chat_board_profiles SET ${kind} = ? WHERE owner_board = ?`).run(png, board);
  return changed(db, ctx, board);
}

export function profileImage(db: Database.Database, raw: string, kind: ProfileImage): Buffer {
  ensureTable(db);
  const row = db.prepare(`SELECT ${kind} AS img FROM chat_board_profiles WHERE owner_board = ?`).get(raw.trim().toLowerCase()) as { img: Buffer | null } | undefined;
  if (!row?.img) throw new SurfaceError('not_found', 404, `no ${kind} set`);
  return row.img;
}

export type Run = <T>(req: Request, write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T) => T;

/** Routes under /chat/v1, mounted after the chat auth middleware. */
export function boardProfilesRouter(run: Run): Router {
  const r = express.Router();
  const kindOf = (req: Request): ProfileImage => {
    const k = String(req.params.kind);
    if (k !== 'icon' && k !== 'banner') throw new SurfaceError('not_found', 404, 'no such profile image');
    return k;
  };
  const raw = express.raw({ type: () => true, limit: PROFILE_UPLOAD_MAX });

  r.get('/board-profiles', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => listProfiles(db, ctx)));
  });
  r.put('/board-profiles/:board', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(run(req, true, (db, ctx) => setProfileText(db, ctx, String(req.params.board), body)));
  });
  r.get('/board-profiles/:board/:kind.png', (req: Request, res: Response) => {
    const img = run(req, false, (db) => profileImage(db, String(req.params.board), kindOf(req)));
    res.set('Content-Type', 'image/png').set('Cache-Control', 'private, max-age=60').send(img);
  });
  r.put('/board-profiles/:board/:kind', raw, (req: Request, res: Response) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.json(run(req, true, (db, ctx) => setProfileImage(db, ctx, String(req.params.board), kindOf(req), buf)));
  });
  r.delete('/board-profiles/:board/:kind', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => setProfileImage(db, ctx, String(req.params.board), kindOf(req), null)));
  });
  return r;
}
