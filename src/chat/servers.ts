/**
 * Web chat "servers": a user sees only the boards (servers) they are in. The Hub
 * and the user's own boards are implicit; other boards are joined explicitly
 * (board_members), freely for a public board or with an invite code.
 */
import * as crypto from 'crypto';
import express, { Request, Response, Router } from 'express';
import type Database from 'better-sqlite3';
import { SurfaceError } from '../achievements/errors';
import { CHAT_DISCORD_BOARD, CHAT_HUB_BOARD } from '../../contract/chat-types';
import type { ChatServer, ChatServerInvite, ChatServerJoinPolicy } from '../../contract/chat-types';
import { boardId, canEditProfile, listProfiles } from './board-profiles';
import type { Run } from './board-profiles';
import { emitEvent } from './events';
import { splitUser } from './sessions';
import type { ChatCtx } from './sessions';

const now = (): number => Math.floor(Date.now() / 1000);

/** The Hub, the session's board, a legacy user's board and the boards the account is linked to: never left. */
function homeBoards(db: Database.Database, ctx: ChatCtx): Set<string> {
  const out = new Set<string>([CHAT_HUB_BOARD]);
  if (ctx.boardId) out.add(ctx.boardId.toLowerCase());
  const who = splitUser(ctx.user);
  if (who?.board) out.add(who.board);
  if (who && who.board === '') {
    const rows = db.prepare('SELECT l.board_id AS b FROM account_links l JOIN players p ON p.id = l.account_id WHERE p.handle = ? COLLATE NOCASE').all(who.handle) as { b: string }[];
    for (const r of rows) out.add(r.b.toLowerCase());
  }
  return out;
}

function joinedBoards(db: Database.Database, ctx: ChatCtx): Set<string> {
  const out = homeBoards(db, ctx);
  for (const r of db.prepare('SELECT board_id AS b FROM board_members WHERE user = ?').all(ctx.user) as { b: string }[]) out.add(r.b.toLowerCase());
  return out;
}

/** Boards whose rooms the caller may see; null = all (global admin, relay board, the discord bridge). */
export function visibleBoards(db: Database.Database, ctx: ChatCtx): Set<string> | null {
  if (ctx.admin || ctx.relayOf || ctx.boardId.toLowerCase() === CHAT_DISCORD_BOARD) return null;
  if (ctx.boardId && (db.prepare('SELECT chat_relay AS r FROM boards WHERE id = ? COLLATE NOCASE').get(ctx.boardId) as { r: number } | undefined)?.r === 1) return null;
  return joinedBoards(db, ctx);
}

export function canSeeBoard(visible: Set<string> | null, board: string): boolean {
  return visible === null || visible.has((board || CHAT_HUB_BOARD).toLowerCase());
}

function policyOf(db: Database.Database, board: string): ChatServerJoinPolicy {
  const row = db.prepare('SELECT join_policy AS p FROM boards WHERE id = ? COLLATE NOCASE').get(board) as { p: string } | undefined;
  return row?.p === 'invite' ? 'invite' : 'public';
}

function servers(db: Database.Database, ctx: ChatCtx): ChatServer[] {
  const home = homeBoards(db, ctx);
  return listProfiles(db, ctx).map((p) => ({ ...p, joinPolicy: policyOf(db, p.board), home: home.has(p.board.toLowerCase()) }));
}

export function listServers(db: Database.Database, ctx: ChatCtx): ChatServer[] {
  const joined = joinedBoards(db, ctx);
  return servers(db, ctx).filter((s) => joined.has(s.board.toLowerCase()));
}

export function discoverServers(db: Database.Database, ctx: ChatCtx): ChatServer[] {
  const joined = joinedBoards(db, ctx);
  return servers(db, ctx).filter((s) => !joined.has(s.board.toLowerCase()) && s.joinPolicy === 'public');
}

function one(db: Database.Database, ctx: ChatCtx, board: string): ChatServer {
  return servers(db, ctx).find((s) => s.board === board) as ChatServer;
}

export function joinServer(db: Database.Database, ctx: ChatCtx, raw: string, invite: unknown): ChatServer {
  const board = boardId(db, raw);
  if (joinedBoards(db, ctx).has(board.toLowerCase())) return one(db, ctx, board);
  if (policyOf(db, board) === 'invite' && !ctx.admin) {
    const code = typeof invite === 'string' ? invite.trim() : '';
    const row = db.prepare('SELECT expires_at AS e, max_uses AS m, uses AS u FROM board_invites WHERE code = ? AND board_id = ? COLLATE NOCASE').get(code, board) as { e: number | null; m: number | null; u: number } | undefined;
    if (!row || (row.e !== null && row.e <= now()) || (row.m !== null && row.u >= row.m)) throw new SurfaceError('invite_required', 403, 'this board is invite-only; ask for an invite code');
    db.prepare('UPDATE board_invites SET uses = uses + 1 WHERE code = ?').run(code);
  }
  db.prepare('INSERT OR IGNORE INTO board_members (user, board_id, joined_at) VALUES (?, ?, ?)').run(ctx.user, board, now());
  emitEvent(db, { type: 'server_membership', user: ctx.user, ref: board, text: 'joined' });
  return one(db, ctx, board);
}

/** Leaving a board also leaves every room of it (mute prefs are kept). */
export function leaveServer(db: Database.Database, ctx: ChatCtx, raw: string): { ok: true; leftRooms: string[] } {
  const board = boardId(db, raw);
  if (homeBoards(db, ctx).has(board.toLowerCase())) throw new SurfaceError('conflict', 409, 'you cannot leave the Hub or your own board');
  const rooms = (db.prepare(
    `SELECT DISTINCT r.id FROM chat_rooms r WHERE r.owner_board = ? COLLATE NOCASE AND (
       EXISTS (SELECT 1 FROM chat_memberships m WHERE m.room_id = r.id AND m.user = ?)
       OR EXISTS (SELECT 1 FROM chat_members c WHERE c.room_id = r.id AND c.user = ?))`
  ).all(board, ctx.user, ctx.user) as { id: string }[]).map((r) => r.id);
  for (const id of rooms) {
    db.prepare('DELETE FROM chat_members WHERE room_id = ? AND user = ?').run(id, ctx.user);
    db.prepare('DELETE FROM chat_memberships WHERE room_id = ? AND user = ?').run(id, ctx.user);
    emitEvent(db, { type: 'left', roomId: id, user: ctx.user });
  }
  db.prepare('DELETE FROM board_members WHERE user = ? AND board_id = ? COLLATE NOCASE').run(ctx.user, board);
  emitEvent(db, { type: 'server_membership', user: ctx.user, ref: board, text: 'left' });
  return { ok: true, leftRooms: rooms };
}

function requireEditor(db: Database.Database, ctx: ChatCtx, raw: string): string {
  const board = boardId(db, raw);
  if (!canEditProfile(db, ctx, board)) throw new SurfaceError('forbidden', 403, "only the board's sysop or a global admin may manage its membership");
  return board;
}

export function setJoinPolicy(db: Database.Database, ctx: ChatCtx, raw: string, policy: unknown): ChatServer {
  const board = requireEditor(db, ctx, raw);
  if (policy !== 'public' && policy !== 'invite') throw new SurfaceError('bad_request', 400, "joinPolicy must be 'public' or 'invite'");
  if (board === CHAT_HUB_BOARD) throw new SurfaceError('bad_request', 400, 'the Hub is always open');
  db.prepare('UPDATE boards SET join_policy = ? WHERE id = ?').run(policy, board);
  emitEvent(db, { type: 'board_profile', user: ctx.user, ref: board });
  return one(db, ctx, board);
}

type InviteRow = { code: string; board_id: string; created_by: string; created_at: number; expires_at: number | null; max_uses: number | null; uses: number };
const toInvite = (r: InviteRow): ChatServerInvite => ({ code: r.code, board: r.board_id, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at, maxUses: r.max_uses, uses: r.uses });

function positiveInt(v: unknown, field: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new SurfaceError('bad_request', 400, `${field} must be a positive integer`);
  return v;
}

export function createInvite(db: Database.Database, ctx: ChatCtx, raw: string, body: Record<string, unknown>): ChatServerInvite {
  const board = requireEditor(db, ctx, raw);
  const ttl = positiveInt(body.expiresInSeconds, 'expiresInSeconds');
  const maxUses = positiveInt(body.maxUses, 'maxUses');
  const code = crypto.randomBytes(6).toString('base64url');
  db.prepare('INSERT INTO board_invites (code, board_id, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?)').run(code, board, ctx.user, now(), ttl === null ? null : now() + ttl, maxUses);
  return toInvite(db.prepare('SELECT * FROM board_invites WHERE code = ?').get(code) as InviteRow);
}

export function listInvites(db: Database.Database, ctx: ChatCtx, raw: string): ChatServerInvite[] {
  const board = requireEditor(db, ctx, raw);
  return (db.prepare('SELECT * FROM board_invites WHERE board_id = ? ORDER BY created_at DESC').all(board) as InviteRow[]).map(toInvite);
}

export function revokeInvite(db: Database.Database, ctx: ChatCtx, raw: string, code: string): { ok: true } {
  const board = requireEditor(db, ctx, raw);
  if (db.prepare('DELETE FROM board_invites WHERE code = ? AND board_id = ?').run(code, board).changes === 0) throw new SurfaceError('not_found', 404, 'no such invite');
  return { ok: true };
}

export function serversRouter(run: Run): Router {
  const r = express.Router();
  const body = (req: Request): Record<string, unknown> => (req.body ?? {}) as Record<string, unknown>;
  const b = (req: Request): string => String(req.params.board);
  r.get('/servers', (req: Request, res: Response) => { res.json(run(req, false, (db, ctx) => listServers(db, ctx))); });
  r.get('/servers/discover', (req: Request, res: Response) => { res.json(run(req, false, (db, ctx) => discoverServers(db, ctx))); });
  r.post('/servers/:board/join', (req: Request, res: Response) => { res.json(run(req, true, (db, ctx) => joinServer(db, ctx, b(req), body(req).invite))); });
  r.post('/servers/:board/leave', (req: Request, res: Response) => { res.json(run(req, true, (db, ctx) => leaveServer(db, ctx, b(req)))); });
  r.put('/servers/:board/policy', (req: Request, res: Response) => { res.json(run(req, true, (db, ctx) => setJoinPolicy(db, ctx, b(req), body(req).joinPolicy))); });
  r.post('/servers/:board/invites', (req: Request, res: Response) => { res.status(201).json(run(req, true, (db, ctx) => createInvite(db, ctx, b(req), body(req)))); });
  r.get('/servers/:board/invites', (req: Request, res: Response) => { res.json(run(req, false, (db, ctx) => listInvites(db, ctx, b(req)))); });
  r.delete('/servers/:board/invites/:code', (req: Request, res: Response) => { res.json(run(req, true, (db, ctx) => revokeInvite(db, ctx, b(req), String(req.params.code)))); });
  return r;
}
