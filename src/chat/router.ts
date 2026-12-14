/**
 * The federated live-chat surface, mounted at /chat/v1.
 *
 * Auth: a board key (`Authorization: Board <id>.<secret>`) or an account token
 * (`Authorization: Account <token>`) on everything but /health and the public
 * /accounts calls, then `X-Chat-Session: <sid>` on everything but POST /sessions. A
 * server admin may add `X-Admin-Token: Bearer <jwt>`. Handlers here are glue:
 * the rules live in store.ts, permissions.ts and roles.ts.
 */
import { eventSentence, MOD_EVENTS } from './event-text';
import express, { NextFunction, Request, Response } from 'express';
import { CHAT_CONTRACT_VERSION, CHAT_LIMITS, type AccountAuthReply } from '../../contract/chat-types';
import { verifyToken } from '../auth';
import type { ServerConfig } from '../config';
import { openDb } from '../db';
import { withAchievementsDb } from '../achievements/db';
import type { AchievementsConfig } from '../achievements/config';
import { requireBoard } from '../achievements/boards';
import { setBoardNotifyUrl } from './push-callback';
import type { BoardRequest } from '../achievements/boards';
import { SurfaceError } from '../achievements/errors';
import type Database from 'better-sqlite3';
import { loadChatConfig } from './config';
import { fetchVisibleEvents, headSeq, heldPollCount, waitForEvents } from './events';
import type { EventRec } from './events';
import { clampMaxBytes, displayLabels, fitRows, markOrigin, renderText, sendText } from './render';
import * as roles from './roles';
import { accountSession, actingCtx, boardSession, botUsers, expireSession, sessionViaBoard, resolveSession, startSweeper } from './sessions';
import * as accounts from './accounts';
import { boardProfilesRouter } from './board-profiles';
import { serversRouter } from './servers';
import { charge } from '../achievements/ratelimit';
import type { ChatCtx } from './sessions';
import * as files from './files';
import * as fs from 'fs';
import * as store from './store';
import * as notes from './notes';
import * as voice from './voice';
import { RELAY_MAX_BYTES } from './voice-relay';
import { setChatChannel } from './board-rooms';
import { runHubCommand, type CommandRef } from './command';
import type { Body } from './store';
import { requireSysop } from './permissions';
import { builtinRows } from './emoji-table';
import { DISCORD_INVITE_LINE } from '../partyline/ui/overlays';

interface AccountRequest extends BoardRequest {
  account?: accounts.AccountRow;
}

const ADMIN_CTX: ChatCtx = { sid: null, boardId: '', handle: 'admin', user: '', sysop: false, admin: true };

export function createChatRouter(cfg: ServerConfig, ach: AchievementsConfig): express.Router {
  const chat = loadChatConfig();
  const router = express.Router();
  const filesDir = cfg.chatFilesDir ?? null;
  startSweeper(ach, chat, filesDir);

  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.set('X-Chat-Contract', CHAT_CONTRACT_VERSION);
    next();
  });
  // File chunks are raw bytes, capped at one chunk; every JSON route stays at 32 KB.
  router.use('/files/:id/chunk', express.raw({ type: 'application/octet-stream', limit: CHAT_LIMITS.fileChunkMax }));
  router.use('/rooms/:id/voice/audio', express.raw({ type: 'application/octet-stream', limit: RELAY_MAX_BYTES }));
  router.use(express.json({ limit: '32kb' }));

  router.get('/health', (_req: Request, res: Response) => {
    const sessions = withAchievementsDb(ach, (db) => (db.prepare('SELECT COUNT(*) AS n FROM chat_sessions').get() as { n: number }).n, { readonly: true });
    res.json({ status: 'ok', contractVersion: CHAT_CONTRACT_VERSION, sessions, heldPolls: heldPollCount() });
  });

  const body = (req: Request): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
  /** The account an `Authorization: Account <token>` header proves, null for a bad token, undefined for no such header. */
  const accountOf = (req: Request): accounts.AccountRow | null | undefined => {
    const m = /^Account\s+(\S+)$/i.exec(req.header('authorization') ?? '');
    return m ? withAchievementsDb(ach, (db) => accounts.accountByToken(db, m[1])) : undefined;
  };

  // ---- accounts: the calls a person makes with no key ----
  router.post('/accounts/register', (req: Request, res: Response) => {
    charge([{ key: `acct:reg:${req.ip}`, limit: { max: 10, windowSeconds: 3600 } }]);
    // No transaction: an account claim's mailed code and a wrong code's counted attempt must stay.
    const out = withAchievementsDb(ach, (db) => {
      const a = accounts.registerAccount(db, body(req));
      return { account: accounts.toAccount(chat, a), token: accounts.issueToken(db, a.id) };
    });
    res.status(201).json(out);
  });
  router.post('/accounts/login', (req: Request, res: Response) => {
    res.json(withAchievementsDb(ach, (db) => {
      const a = accounts.loginAccount(db, body(req).handle, body(req).password);
      return { account: accounts.toAccount(chat, a), token: accounts.issueToken(db, a.id) };
    }));
  });
  router.post('/accounts/password-reset/request', (req: Request, res: Response) => {
    charge([{ key: `acct:reset:${req.ip}`, limit: { max: 10, windowSeconds: 3600 } }]);
    withAchievementsDb(ach, (db) => accounts.requestPasswordReset(db, body(req).email));
    res.status(204).end();
  });
  // No transaction: a wrong code must keep its counted attempt.
  router.post('/accounts/password-reset/confirm', (req: Request, res: Response) => {
    withAchievementsDb(ach, (db) => accounts.confirmPasswordReset(db, body(req).email, body(req).code, body(req).password));
    res.status(204).end();
  });
  // D8: an account without email is reset by a global admin (or the hub's own admin token).
  router.post('/accounts/:id/password', (req: Request, res: Response, next: NextFunction) => {
    if (req.params.id === 'me') return next(); // the self-service change below, after the auth middleware
    const caller = accountOf(req);
    if (!isAdmin(req) && !(caller && accounts.isGlobalAdmin(chat, caller.handle))) {
      throw new SurfaceError('forbidden', 403, 'global admin only');
    }
    withAchievementsDb(ach, (db) => db.transaction(() => accounts.setPassword(db, Number(req.params.id), body(req).password))());
    res.status(204).end();
  });

  // An account token stands where the board key does; its sessions belong to no board (board id '').
  const boardAuth = requireBoard(ach);
  router.use((req: AccountRequest, res: Response, next: NextFunction) => {
    const account = accountOf(req);
    if (account === undefined) return boardAuth(req, res, next);
    if (!account) {
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }
    req.account = account;
    req.board = { id: '', name: '', suspended: false };
    next();
  });
  // Self-service change: an Account token, or a board session of a linked BBS user (its user key is the bare account handle; the /api/chat gateway).
  router.post('/accounts/me/password', (req: AccountRequest, res: Response) => {
    const change = (db: Database.Database, account: accounts.AccountRow | null): AccountAuthReply => {
      if (!account) throw new SurfaceError('not_found', 404, 'this BBS user has no Up Rough account');
      charge([{ key: `acct:pwchange:${account.id}`, limit: { max: 10, windowSeconds: 3600 } }]);
      const token = accounts.changePassword(db, account, body(req).oldPassword, body(req).newPassword);
      return { account: accounts.toAccount(chat, account), token };
    };
    const account = req.account;
    res.json(account
      ? withAchievementsDb(ach, (db) => db.transaction(() => change(db, account))())
      : run(req, true, (db, ctx) => change(db, ctx.user.includes('@') ? null : accounts.accountByHandle(db, ctx.user))));
  });
  /** The board a board-only call came from; an account token is not a board. */
  const boardOf = (req: Request): string => {
    const id = (req as BoardRequest).board?.id ?? '';
    if (!id) throw new SurfaceError('forbidden', 403, 'a board key is required');
    return id;
  };

  function isAdmin(req: Request): boolean {
    const raw = req.header('x-admin-token');
    if (!raw || !cfg.jwtSecret) return false;
    const token = raw.replace(/^Bearer\s+/i, '');
    const payload = verifyToken(token, cfg.jwtSecret);
    if (!payload) return false;
    const db = openDb(cfg, { readonly: true });
    try {
      const row = db.prepare('SELECT id, username FROM admin_users WHERE id = ?').get(payload.id) as { id: number; username: string } | undefined;
      return row !== undefined && row.username === payload.username;
    } catch {
      return false;
    } finally {
      db.close();
    }
  }

  function context(db: Database.Database, req: Request, admin: boolean): ChatCtx {
    const sid = req.header('x-chat-session');
    if (!sid) {
      if (admin) return ADMIN_CTX;
      throw new SurfaceError('unauthorized', 401, 'X-Chat-Session is required');
    }
    const boardId = (req as BoardRequest).board?.id ?? '';
    const ctx = resolveSession(db, chat, sid, boardId);
    // A board-less session is its account's alone: another account's token does not open it.
    const account = (req as AccountRequest).account;
    if (account && ctx.user.toLowerCase() !== account.handle.toLowerCase()) throw new SurfaceError('unauthorized', 401, 'chat session expired');
    return admin ? { ...ctx, admin: true } : ctx;
  }

  /** Resolve the session (committed on its own), then run `fn`, in one transaction when it writes. */
  function run<T>(req: Request, write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T): T {
    const admin = isAdmin(req);
    return withAchievementsDb(ach, (db) => {
      const ctx = context(db, req, admin);
      return write ? db.transaction(() => fn(db, ctx))() : fn(db, ctx);
    });
  }

  /**
   * `run` for the message verbs a relay board may perform for its users:
   * `as` (body, or query on DELETE) swaps in the relayed author (actingCtx).
   */
  function runAs<T>(req: Request, fn: (db: Database.Database, ctx: ChatCtx) => T): T {
    const as = body(req).as ?? req.query.as;
    return run(req, true, (db, ctx) => fn(db, actingCtx(db, ctx, as)));
  }

  const p = (req: Request, k: string): string => String(req.params[k] ?? '');
  const roleColor = (db: Database.Database, cache: Map<string, string>, user: string): string => {
    let c = cache.get(user);
    if (c === undefined) {
      c = roles.roleOf(db, user)?.colorHex ?? '';
      cache.set(user, c);
    }
    return c;
  };

  // ---- sessions ----
  router.post('/sessions', (req: BoardRequest, res: Response) => {
    const account = (req as AccountRequest).account;
    const out = withAchievementsDb(ach, (db) => db.transaction(() =>
      account ? accountSession(db, chat, account, body(req)) : boardSession(db, chat, req.board!.id, body(req)))());
    res.status('needs_account' in out ? 200 : 201).json(out);
  });
  // ---- accounts through a board: the user types the password, the board only carries it ----
  // `outside` runs before the transaction: a refused password keeps its counted failure (loginAccount),
  // an account claim keeps its mailed code and counted code attempt (registerAccount).
  const viaBoard = (req: Request, res: Response, account: (db: Database.Database) => accounts.AccountRow, outside = false): void => {
    const boardId = boardOf(req);
    if (!accounts.validBbsUser(body(req).bbs_user)) throw new SurfaceError('bad_request', 400, 'bbs_user is required');
    const out = withAchievementsDb(ach, (db) => {
      const checked = outside ? account(db) : null;
      return db.transaction(() => sessionViaBoard(db, chat, boardId, body(req), checked ?? account(db)))();
    });
    res.status(201).json(out);
  };
  router.post('/accounts/register-via-board', (req: Request, res: Response) => viaBoard(req, res, (db) => accounts.registerAccount(db, body(req)), true));
  // Invariant 3: the link is made with the account's own password, whatever the board says.
  router.post('/accounts/link-via-board', (req: Request, res: Response) => viaBoard(req, res, (db) => accounts.loginAccount(db, body(req).handle, body(req).password), true));
  // The board asks which of ITS users a PL account it holds the token of is linked to (the board's socket-token
  // and notes gates). Board key only (boardOf); the token proves the account, so a board cannot ask about a stranger.
  router.post('/accounts/board-link', (req: Request, res: Response) => {
    const boardId = boardOf(req);
    const token = body(req).token;
    if (typeof token !== 'string' || !token) throw new SurfaceError('bad_request', 400, 'token is required');
    const out = withAchievementsDb(ach, (db) => {
      const account = accounts.accountByToken(db, token);
      if (!account) throw new SurfaceError('unauthorized', 401, 'unknown or expired account token');
      return { bbs_user: accounts.linkedBbsUser(db, boardId, account.id) };
    });
    res.json(out);
  });
  router.delete('/sessions/current', (req: Request, res: Response) => {
    const sid = req.header('x-chat-session') ?? '';
    run(req, true, (db, ctx) => {
      if (ctx.sid) expireSession(db, ctx.sid);
    });
    res.json({ ok: true, sid });
  });

  // ---- rooms ----
  router.get('/rooms.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.listRooms(db, ctx) }));
    sendText(res, renderText('ROOMS', out.rev, out.rows.map((r) => [r.id, r.name, r.topic, r.visibility, r.members, r.owner, r.kind])));
  });
  // Board profiles (Discord-style server name, description, icon, banner): board-profiles.ts.
  router.use(boardProfilesRouter(run));
  router.use(serversRouter(run));
  router.get('/rooms', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => store.listRooms(db, ctx)));
  });
  router.post('/rooms', (req: Request, res: Response) => {
    res.status(201).json(run(req, true, (db, ctx) => store.createRoom(db, ctx, body(req))));
  });
  // ---- one slash-command parser for every client (partyline/commands.ts on a headless screen) ----
  const command = (req: Request) => {
    const b = body(req) as { line?: unknown; refs?: unknown };
    const refs = Array.isArray(b.refs) ? (b.refs as CommandRef[]).filter((r) => r && typeof r.id === 'string').map((r) => ({ id: r.id, user: String(r.user ?? ''), ...(Number.isInteger(r.n) && Number(r.n) > 0 ? { n: Number(r.n) } : {}) })) : [];
    return runHubCommand((write, fn) => run(req, write, fn), p(req, 'id'), String(b.line ?? ''), refs, filesDir);
  };
  router.post('/rooms/:id/command', (req: Request, res: Response) => { res.json(command(req)); });
  // Native: L|line rows, then A|action rows (render.ts escapes the pipes).
  router.post('/rooms/:id/command.txt', (req: Request, res: Response) => {
    const out = command(req);
    sendText(res, renderText('COMMAND', 0, [...out.lines.map((l) => ['L', l]), ...out.actions.map((a) => ['A', a])]));
  });
  router.post('/rooms/:id/join', (req: Request, res: Response) => {
    res.json({ ...run(req, true, (db, ctx) => store.joinRoom(db, ctx, p(req, 'id'))), invite: DISCORD_INVITE_LINE });
  });
  router.post('/rooms/:id/leave', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.leaveRoom(db, ctx, p(req, 'id')));
    res.json({ ok: true });
  });
  router.get('/memberships.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.listMemberships(db, ctx) }));
    sendText(res, renderText('MEMBERSHIPS', out.rev, out.rows.map((r) => [r.roomId, r.name, r.lastRead, r.unread])));
  });
  router.put('/rooms/:id/read', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => store.markRead(db, ctx, p(req, 'id'), body(req))));
  });
  router.get('/rooms/:id/members.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => {
      const cache = new Map<string, string>();
      const members = store.roomMembers(db, ctx, p(req, 'id'));
      const labels = displayLabels(members.map((m) => m.user), botUsers(db));
      // rolePosition and online (appended) let the web member column group by role, Discord order, offline last (sysop 2026-12-02).
      const rows = members.map((m) => {
        const role = roles.roleOf(db, m.user);
        return [m.user, m.sysop ? 1 : 0, m.op ? 1 : 0, roleColor(db, cache, m.user), role?.name ?? '', m.status, m.statusText, labels.get(m.user) ?? m.user, m.active ? 1 : 0, m.lastActive, role?.position ?? 0, m.online ? 1 : 0];
      });
      return { rev: headSeq(db), rows };
    });
    sendText(res, renderText('MEMBERS', out.rev, out.rows));
  });
  /** HISTORY rows with the D7 label column, ` [Discord]` marker and trailing `edited` (epoch second of the last edit, 0 = never) and `reactions` (`emoji:count:mine` items joined by `,`, seen from `user`) columns; `present` adds the room's members to the clash set. */
  const historyRows = (db: Database.Database, user: string, recs: store.HistoryRec[], present: string[]): (string | number)[][] => {
    const reacts = store.reactionSummaries(db, user, recs.map((h) => h.id));
    const cache = new Map<string, string>();
    const labels = displayLabels([...recs.map((h) => h.user), ...present], botUsers(db));
    return recs.map((h) => [h.seq, h.id, h.user, h.at, h.replyTo, h.threadId, roleColor(db, cache, h.user), markOrigin(h.user, h.text), labels.get(h.user) ?? h.user, h.editedAt, reacts.get(h.id) ?? '']);
  };
  const historyText = (fetch: (db: Database.Database, ctx: ChatCtx) => { recs: store.HistoryRec[]; rooms: string[] }) => (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => {
      const got = fetch(db, ctx);
      return { rev: headSeq(db), rows: historyRows(db, ctx.user, got.recs, store.memberUsers(db, got.rooms)) };
    });
    sendText(res, renderText('HISTORY', out.rev, out.rows));
  };
  router.get('/rooms/:id/history.txt', (req: Request, res: Response) =>
    historyText((db, ctx) => ({ recs: store.roomHistory(db, ctx, p(req, 'id'), req.query), rooms: [p(req, 'id')] }))(req, res));
  router.post('/rooms/:id/messages', (req: Request, res: Response) => {
    res.status(201).json(runAs(req, (db, ctx) => store.postMessage(db, ctx, p(req, 'id'), body(req))));
  });

  // ---- messages ----
  router.put('/messages/:id', (req: Request, res: Response) => {
    res.json(runAs(req, (db, ctx) => store.editMessage(db, ctx, p(req, 'id'), body(req))));
  });
  router.delete('/messages/:id', (req: Request, res: Response) => {
    runAs(req, (db, ctx) => store.deleteMessage(db, ctx, p(req, 'id')));
    res.json({ ok: true });
  });
  router.post('/messages/:id/react', (req: Request, res: Response) => {
    res.json(runAs(req, (db, ctx) => store.react(db, ctx, p(req, 'id'), body(req))));
  });
  router.delete('/messages/:id/react/:emoji', (req: Request, res: Response) => {
    res.json(runAs(req, (db, ctx) => store.unreact(db, ctx, p(req, 'id'), p(req, 'emoji'))));
  });
  router.get('/messages/:id/reactions.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.reactionRows(db, ctx, p(req, 'id')) }));
    sendText(res, renderText('REACTIONS', out.rev, out.rows.map((r) => [r.emoji, r.count, r.mine ? 1 : 0])));
  });
  router.post('/messages/:id/thread', (req: Request, res: Response) => {
    res.status(201).json(runAs(req, (db, ctx) => store.postThread(db, ctx, p(req, 'id'), body(req))));
  });
  router.get('/threads/:id.txt', (req: Request, res: Response) =>
    historyText((db, ctx) => ({ recs: store.threadHistory(db, ctx, p(req, 'id')), rooms: [store.roomOfMessage(db, p(req, 'id'))] }))(req, res));

  router.get('/who.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => {
      const cache = new Map<string, string>();
      const who = store.whoRows(db, ctx);
      const labels = displayLabels(who.map((w) => w.user), botUsers(db));
      return { rev: headSeq(db), rows: who.map((w) => [w.user, w.room, w.sysop ? 1 : 0, roleColor(db, cache, w.user), w.idle, w.status, w.statusText, labels.get(w.user) ?? w.user]) };
    });
    sendText(res, renderText('WHO', out.rev, out.rows));
  });

  // ---- presence, profile, ignore list ----
  router.put('/presence', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => store.setPresence(db, ctx, body(req))));
  });
  router.delete('/presence', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => store.clearPresence(db, ctx)));
  });
  router.get('/users/:user/profile.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), pr: store.profileOf(db, ctx, p(req, 'user')) }));
    const x = out.pr;
    sendText(res, renderText('PROFILE', out.rev, [[x.user, x.nick, x.board, x.status, x.statusText, x.firstSeen, x.lastSeen, x.idle, x.online ? 1 : 0, x.sharedRooms]]));
  });
  router.get('/ignores.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.listIgnores(db, ctx) }));
    sendText(res, renderText('IGNORES', out.rev, out.rows.map((r) => [r.user, r.at])));
  });
  router.post('/ignores', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.addIgnore(db, ctx, body(req)));
    res.status(201).json({ ok: true });
  });
  router.delete('/ignores/:user', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.removeIgnore(db, ctx, p(req, 'user')));
    res.json({ ok: true });
  });
  // Web chat mutes (sysop 2026-12-01): stored on the account so they follow it to every browser.
  router.get('/prefs/mutes', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => store.getMutePrefs(db, ctx)));
  });
  router.put('/prefs/mutes', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => store.setMutePrefs(db, ctx, body(req))));
  });

  // ---- invites ----
  router.post('/rooms/:id/invites', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.invite(db, ctx, p(req, 'id'), body(req), true));
    res.status(201).json({ ok: true });
  });
  router.delete('/rooms/:id/invites/:user', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.invite(db, ctx, p(req, 'id'), {}, false, p(req, 'user')));
    res.json({ ok: true });
  });

  // ---- direct messages ----
  router.get('/dm.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.dmThreads(db, ctx) }));
    sendText(res, renderText('DM', out.rev, out.rows.map((r) => [r.threadId, r.peer, r.lastAt, r.unread])));
  });
  router.post('/dm/:peer', (req: Request, res: Response) => {
    res.status(201).json(runAs(req, (db, ctx) => store.postDm(db, ctx, p(req, 'peer'), body(req))));
  });
  router.post('/dm-group', (req: Request, res: Response) => {
    res.status(201).json(runAs(req, (db, ctx) => store.postDmGroup(db, ctx, body(req))));
  });
  router.get('/dm/:threadId/history.txt', (req: Request, res: Response) => {
    const out = runAs(req, (db, ctx) => ({ rev: headSeq(db), rows: historyRows(db, ctx.user, store.dmHistory(db, ctx, p(req, 'threadId'), req.query), []) }));
    sendText(res, renderText('HISTORY', out.rev, out.rows));
  });

  router.get('/dm/:threadId/participants.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), users: store.dmParticipants(db, ctx, p(req, 'threadId')) }));
    sendText(res, renderText('PARTICIPANTS', out.rev, out.users.map((u) => [u])));
  });

  // ---- events: the long poll ----
  router.get('/events.txt', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sid = req.header('x-chat-session') ?? '';
      const board = (req as BoardRequest).board?.id ?? '';
      const wanted = req.query.wait === undefined ? chat.pollDefaultWaitSeconds : Number(req.query.wait);
      const waitSec = Number.isFinite(wanted) ? Math.min(Math.max(Math.floor(wanted), 0), chat.pollMaxWaitSeconds) : chat.pollDefaultWaitSeconds;
      const user = run(req, false, (_db, ctx) => ctx.user);
      // Parity row 29: fetchVisibleEvents applies the caller's ignore list, so every client hides the same room lines.
      const since = req.query.since === undefined
        ? withAchievementsDb(ach, (db) => headSeq(db), { readonly: true })
        : Math.max(0, Math.floor(Number(req.query.since)) || 0);
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      const events: EventRec[] = await waitForEvents({
        sid, board, waitMs: waitSec * 1000, maxHeldPerBoard: chat.heldPollsPerBoard, signal: abort.signal,
        fetch: () => withAchievementsDb(ach, (db) => fetchVisibleEvents(db, sid, user, since, board), { readonly: true }),
      });
      if (abort.signal.aborted) return;
      const out = withAchievementsDb(ach, (db) => {
        // The session may have been replaced or have expired while held; touch it again.
        context(db, req, false);
        const cache = new Map<string, string>();
        const labels = displayLabels([...events.map((e) => e.user), ...events.filter((e) => MOD_EVENTS.has(e.type)).map((e) => e.ref), ...store.memberUsers(db, events.map((e) => e.room_id ?? ''))], botUsers(db));
        const label = (u: string): string => (u ? labels.get(u) ?? u : '');
        const text = (e: EventRec): string => (e.type === 'message' || e.type === 'edit' ? markOrigin(e.user, e.text) : e.text);
        return events.map((e) => [e.seq, e.type, e.label, e.user, e.ref, e.at, roleColor(db, cache, e.user), text(e), e.reply_to, label(e.user), e.origin_board.toUpperCase(), eventSentence(e, label(e.user) || 'Someone', label(e.ref) || 'a moderator')]);
      });
      // A 68K reply buffer is 8 KB: stop before the reply passes maxBytes and let the client poll on from the last seq.
      const fitted = fitRows(out, clampMaxBytes(req.query.maxBytes));
      const last = fitted.length > 0 ? events[fitted.length - 1].seq : since;
      sendText(res, renderText('EVENTS', last, fitted));
    } catch (err) {
      next(err);
    }
  });

  // ---- moderation ----
  for (const action of ['kick', 'ban', 'unban', 'mute', 'unmute'] as const) {
    router.post(`/rooms/:id/${action}`, (req: Request, res: Response) => {
      run(req, true, (db, ctx) => store.moderate(db, ctx, p(req, 'id'), action, body(req)));
      res.json({ ok: true });
    });
  }
  router.post('/rooms/:id/op', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setOp(db, ctx, p(req, 'id'), body(req), true));
    res.json({ ok: true });
  });
  router.post('/rooms/:id/deop', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setOp(db, ctx, p(req, 'id'), body(req), false));
    res.json({ ok: true });
  });
  router.post('/rooms/:id/mode', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => store.setMode(db, ctx, p(req, 'id'), body(req))));
  });
  router.post('/rooms/:id/unread', (req: Request, res: Response) => {
    res.json({ marked: run(req, true, (db, ctx) => store.markUnread(db, ctx, p(req, 'id'))) });
  });
  router.post('/rooms/:id/typing', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setTyping(db, ctx, p(req, 'id'), body(req)));
    res.json({ ok: true });
  });
  router.get('/rooms/:id/voice', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => voice.voiceMembers(db, ctx, p(req, 'id'))));
  });
  router.post('/rooms/:id/voice/join', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => voice.joinVoice(db, ctx, p(req, 'id'), body(req))));
  });
  router.post('/rooms/:id/voice/leave', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => voice.leaveVoice(db, ctx, p(req, 'id'))));
  });
  router.put('/rooms/:id/voice', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => voice.setVoiceState(db, ctx, p(req, 'id'), body(req))));
  });
  router.put('/rooms/:id/voice/audio', (req: Request, res: Response) => {
    const ulaw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const mix = run(req, false, (db, ctx) => voice.exchangeAudio(db, ctx, p(req, 'id'), ulaw, req.query.mesh === '1'));
    res.type('application/octet-stream').set('Content-Length', String(mix.length)).end(mix);
  });
  router.post('/rooms/:id/voice/signal', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => voice.relaySignal(db, ctx, p(req, 'id'), body(req))));
  });
  router.get('/rooms/:id/canvas.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => store.getCanvas(db, ctx, p(req, 'id'), req.query));
    sendText(res, renderText('CANVAS', out.rev, out.rows));
  });
  router.post('/rooms/:id/canvas', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => store.applyCanvasOps(db, ctx, p(req, 'id'), body(req))));
  });
  router.put('/rooms/:id/motd', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setRoomMotd(db, ctx, p(req, 'id'), body(req)));
    res.json({ ok: true });
  });
  router.put('/rooms/:id/topic', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setTopic(db, ctx, p(req, 'id'), body(req)));
    res.json({ ok: true });
  });
  router.put('/rooms/:id/name', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.renameRoom(db, ctx, p(req, 'id'), body(req)));
    res.json({ ok: true });
  });
  router.put('/rooms/:id/visibility', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setVisibility(db, ctx, p(req, 'id'), body(req)));
    res.json({ ok: true });
  });
  router.delete('/rooms/:id', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.deleteRoom(db, ctx, p(req, 'id'), filesDir));
    res.json({ ok: true });
  });
  router.post('/rooms/:id/archive', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.archiveRoom(db, ctx, p(req, 'id')));
    res.json({ ok: true });
  });
  router.post('/rooms/:id/clear', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.clearRoom(db, ctx, p(req, 'id'), filesDir));
    res.json({ ok: true });
  });

  // ---- files ----
  router.post('/rooms/:id/files', (req: Request, res: Response) => {
    res.json(runAs(req, (db, ctx) => files.beginUpload(db, filesDir, ctx, p(req, 'id'), body(req))));
  });
  router.post('/dm/:threadId/files', (req: Request, res: Response) => {
    res.json(runAs(req, (db, ctx) => files.beginDmUpload(db, filesDir, ctx, p(req, 'threadId'), body(req))));
  });
  router.put('/files/:id/chunk', (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const offset = req.query.offset === undefined ? undefined : Number(req.query.offset);
    const out = runAs(req, (db, ctx) => files.uploadChunk(db, filesDir, ctx, p(req, 'id'), offset, raw));
    if (out.ok) res.json({ received: out.received });
    else if ('conflict' in out) res.status(409).json({ error: 'conflict', detail: 'offset does not match what was received', received: out.received });
    else res.status(507).json({ error: 'quota', detail: 'Partyline could not store the chunk; the upload was cancelled' });
  });
  router.post('/files/:id/finish', (req: Request, res: Response) => {
    try {
      res.json(runAs(req, (db, ctx) => files.finishUpload(db, filesDir, ctx, p(req, 'id'))));
    } catch (err) {
      // A body over the file cap that is not a video: drop the upload so it frees its quota and the room slot.
      if (err instanceof SurfaceError && err.code === 'too_large') runAs(req, (db, ctx) => files.deleteFile(db, filesDir, ctx, p(req, 'id')));
      throw err;
    }
  });
  router.delete('/files/:id', (req: Request, res: Response) => {
    runAs(req, (db, ctx) => files.deleteFile(db, filesDir, ctx, p(req, 'id')));
    res.json({ ok: true });
  });
  router.get('/rooms/:id/files.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rows: files.listFiles(db, ctx, p(req, 'id'), filesDir !== null), rev: headSeq(db) }));
    sendText(res, renderText('FILES', out.rev, out.rows.map((r) => [r.id, r.name, r.size, r.uploader, r.created_at, r.label, r.kind ?? '', r.img_w ?? 0, r.img_h ?? 0])));
  });
  router.get('/rooms/:id/files', (req: Request, res: Response) => {
    const rows = run(req, false, (db, ctx) => files.listFiles(db, ctx, p(req, 'id'), filesDir !== null));
    res.json({
      files: rows.map((r) => ({ id: r.id, name: r.name, size: r.size, uploader: r.uploader, at: r.created_at, label: r.label, kind: r.kind, sha256: r.sha256, imgW: r.img_w, imgH: r.img_h })),
    });
  });
  for (const fmt of ['png', 'rgb'] as const) {
    router.get(`/files/:id/preview.${fmt}`, (req: Request, res: Response, next: NextFunction) => {
      let pv: files.Preview;
      try {
        pv = run(req, false, (db, ctx) => files.openPreview(db, filesDir, ctx, p(req, 'id'), fmt, req.query.cols, req.query.rows, req.query.q));
      } catch (err) {
        next(err);
        return;
      }
      res.status(200);
      res.set('Content-Type', pv.contentType);
      res.set('Content-Length', String(pv.size));
      res.set('X-Cells', pv.cells);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Connection', 'close');
      const stream = fs.createReadStream(pv.path);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    });
  }
  router.get('/admin/files', (req: Request, res: Response) => {
    if (!isAdmin(req)) throw new SurfaceError('forbidden', 403, 'admin token required');
    const q = (k: string): string | undefined => (typeof req.query[k] === 'string' && req.query[k] !== '' ? String(req.query[k]) : undefined);
    const rows = withAchievementsDb(ach, (db) => files.adminListFiles(db, { room: q('room'), board: q('board'), uploader: q('uploader') }), { readonly: true });
    res.json({
      files: rows.map((r) => ({ id: r.id, room: r.room_id, board: r.board_id, name: r.name, size: r.size, uploader: r.uploader, at: r.created_at, kind: r.kind, imgW: r.img_w, imgH: r.img_h, sha256: r.sha256 })),
    });
  });
  router.delete('/admin/files/:id', (req: Request, res: Response) => {
    if (!isAdmin(req)) throw new SurfaceError('forbidden', 403, 'admin token required');
    run(req, true, (db, ctx) => files.deleteFile(db, filesDir, ctx, p(req, 'id')));
    res.json({ ok: true });
  });
  router.get('/files/:id', (req: Request, res: Response, next: NextFunction) => {
    let dl: files.Download;
    try {
      dl = run(req, false, (db, ctx) => files.openDownload(db, filesDir, ctx, p(req, 'id')));
    } catch (err) {
      next(err);
      return;
    }
    let start = 0;
    let end = dl.size - 1;
    let status = 200;
    // RFC 9110 14.1.2: a-b, a- and suffix -n; a malformed or a>b header is ignored (full 200), only an
    // unsatisfiable one (a >= size, -0) is 416. Multi-range lists are ignored too.
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    const valid = m !== null && (m[1] !== '' || m[2] !== '') && (m[1] === '' || m[2] === '' || Number(m[1]) <= Number(m[2]));
    if (m && valid) {
      if (m[1] === '') {
        start = Math.max(0, dl.size - Number(m[2]));
      } else {
        start = Number(m[1]);
        if (m[2]) end = Math.min(Number(m[2]), dl.size - 1);
      }
      if (start >= dl.size || (m[1] === '' && Number(m[2]) === 0)) {
        res.status(416).set('Content-Range', `bytes */${dl.size}`).json({ error: 'bad_request', detail: 'range not satisfiable' });
        return;
      }
      status = 206;
      res.set('Content-Range', `bytes ${start}-${end}/${dl.size}`);
    }
    res.status(status);
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${dl.name}"`);
    res.set('Content-Length', String(end - start + 1));
    res.set('Accept-Ranges', 'bytes');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Connection', 'close');
    const stream = fs.createReadStream(dl.path, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });

  // ---- motd ----
  router.get('/motd', (req: Request, res: Response) => {
    res.json({ text: run(req, false, (db) => store.getMotd(db)) });
  });
  router.put('/motd', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setMotd(db, ctx, body(req)));
    res.json({ ok: true });
  });

  // ---- Discord mirror: the board sysop's /discord on|off; the bridge reads the board list ----
  router.get('/discord', (req: Request, res: Response) => {
    res.json({ on: run(req, false, (db, ctx) => store.getDiscordMirror(db, ctx)) });
  });
  router.put('/discord', (req: Request, res: Response) => {
    res.json({ on: run(req, true, (db, ctx) => store.setDiscordMirror(db, ctx, body(req))) });
  });
  router.get('/discord/boards.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db) => ({ rev: headSeq(db), rows: store.discordMirrorBoards(db).map((b) => [b]) }));
    sendText(res, renderText('DISCORD', out.rev, out.rows));
  });

  router.get('/discord/invite', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => store.discordInvite(db, ctx)));
  });
  router.post('/discord/join', (req: Request, res: Response) => {
    res.status(201).json(run(req, true, (db, ctx) => store.requestDiscordJoin(db, ctx, body(req))));
  });
  router.get('/discord/join', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => store.listOwnDiscordJoins(db, ctx)));
  });
  router.put('/discord/app', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.setDiscordApp(db, ctx, body(req)));
    res.json({ ok: true });
  });
  router.post('/discord/links/:id/error', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.reportDiscordLinkError(db, ctx, Number(req.params.id), body(req)));
    res.json({ ok: true });
  });
  router.get('/discord/links.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db) => ({ rev: headSeq(db), rows: store.linkedDiscordLinks(db) }));
    sendText(res, renderText('DISCORD_LINKS', out.rev, out.rows));
  });

  // ---- roles: the sysop of a board manages that board's roles; an admin names ?board= ----
  const roleBoard = (req: Request, ctx: ChatCtx): string => {
    requireSysop(ctx);
    const b = ctx.admin && !ctx.boardId ? String(req.query.board ?? '').toLowerCase() : ctx.boardId;
    if (!b) throw new SurfaceError('bad_request', 400, 'board is required');
    return b;
  };
  router.get('/roles', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => roles.listRoles(db, roleBoard(req, ctx))));
  });
  router.post('/roles', (req: Request, res: Response) => {
    res.status(201).json(run(req, true, (db, ctx) => roles.createRole(db, roleBoard(req, ctx), body(req))));
  });
  router.get('/roles/assignments', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => roles.listAssignments(db, roleBoard(req, ctx))));
  });
  router.put('/roles/assignments/:handle', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => roles.setAssignments(db, roleBoard(req, ctx), p(req, 'handle'), body(req).roleIds));
    res.json({ ok: true });
  });
  router.put('/roles/:id', (req: Request, res: Response) => {
    res.json(run(req, true, (db, ctx) => roles.updateRole(db, roleBoard(req, ctx), p(req, 'id'), body(req))));
  });
  router.delete('/roles/:id', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => roles.deleteRole(db, roleBoard(req, ctx), p(req, 'id')));
    res.json({ ok: true });
  });

  // ---- optional: pins, search, emoji ----
  router.get('/rooms/:id/pins', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => store.listPins(db, ctx, p(req, 'id'))));
  });
  router.post('/rooms/:id/pins', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.pin(db, ctx, p(req, 'id'), body(req), true));
    res.status(201).json({ ok: true });
  });
  router.delete('/rooms/:id/pins/:messageId', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.pin(db, ctx, p(req, 'id'), {}, false, p(req, 'messageId')));
    res.json({ ok: true });
  });
  router.get('/search', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => store.search(db, ctx, req.query)));
  });
  // The native client's search: the same hub parse (from: in: has: before: after:), one row per hit.
  router.get('/search.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.search(db, ctx, req.query) }));
    sendText(res, renderText('SEARCH', out.rev, out.rows.map((h) => ['#' + h.room, h.user, new Date(h.at).toISOString().slice(0, 16).replace('T', ' '), h.content])));
  });
  // ---- user notes and per-user history (Partyline Add Note / View History) ----
  router.post('/users/:user/notes', (req: Request, res: Response) => {
    res.status(201).json(run(req, true, (db, ctx) => notes.addNote(db, ctx, p(req, 'user'), body(req).text)));
  });
  router.get('/users/:user/notes', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => notes.listNotes(db, ctx, p(req, 'user'))));
  });
  router.get('/users/:user/notes.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: notes.listNotes(db, ctx, p(req, 'user')) }));
    sendText(res, renderText('NOTES', out.rev, out.rows.map((n) => [n.id, n.target, n.author, n.at, n.text])));
  });
  router.get('/users/:user/history', (req: Request, res: Response) => {
    res.json(run(req, false, (db, ctx) => notes.userHistory(db, ctx, p(req, 'user'), req.query)));
  });
  router.get('/users/:user/history.txt', (req: Request, res: Response) =>
    historyText((db, ctx) => {
      const recs = notes.userHistory(db, ctx, p(req, 'user'), req.query);
      return { recs, rooms: typeof req.query.room === 'string' ? [req.query.room] : [] };
    })(req, res));
  router.get('/emoji', (req: Request, res: Response) => {
    // ?builtin=1 appends the hub shortcode table (emoji-table.ts), the one table every client renders from.
    const rows = run(req, false, (db, ctx) => store.listEmoji(db, ctx));
    res.json(req.query.builtin === '1' ? [...rows, ...builtinRows()] : rows);
  });
  // The 68K door's list: image data URLs do not fit its reply buffer, so the text form carries only the text fields.
  router.get('/emoji.txt', (req: Request, res: Response) => {
    const out = run(req, false, (db, ctx) => ({ rev: headSeq(db), rows: store.listEmoji(db, ctx) }));
    const builtin = req.query.builtin === '1';
    const rows = builtin ? [...out.rows, ...builtinRows()] : out.rows;
    // The builtin table's reader (native client pl_emoji_load) takes the ascii column as the rest of the line,
    // so faces like |---| (-_-) keep their '|'. The plain list stays fully escaped for ae_chat_next_row readers.
    sendText(res, renderText('EMOJI', out.rev, rows.map((r) => [r.name, r.display, r.ascii]), builtin));
  });
  // A board relays its own BBS activity; board auth only, no chat session.
  router.post('/bbs-events', (req: Request, res: Response) => {
    const boardId = boardOf(req);
    withAchievementsDb(ach, (db) => db.transaction(() => store.relayBbsEvent(db, boardId, body(req)))());
    res.status(204).end();
  });
  // A board names its own channel; its two rooms are renamed in place. null or "" goes back to the board id.
  router.put('/board-channel', (req: Request, res: Response) => {
    const boardId = (req as BoardRequest).board!.id;
    const channel = withAchievementsDb(ach, (db) => setChatChannel(db, boardId, body(req).channel));
    res.json({ channel });
  });
  // A board names where the hub posts offline DM/mention pushes (push-callback.ts). null or "" clears it.
  router.put('/board-notify-url', (req: Request, res: Response) => {
    const boardId = (req as BoardRequest).board!.id;
    res.json({ url: withAchievementsDb(ach, (db) => setBoardNotifyUrl(db, boardId, body(req).url)) });
  });
  router.put('/emoji/:name', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.putEmoji(db, ctx, p(req, 'name'), body(req), roleBoard(req, ctx)));
    res.json({ ok: true });
  });
  router.delete('/emoji/:name', (req: Request, res: Response) => {
    run(req, true, (db, ctx) => store.deleteEmoji(db, ctx, p(req, 'name'), roleBoard(req, ctx)));
    res.json({ ok: true });
  });

  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found', detail: 'no such chat endpoint' });
  });

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof SurfaceError) {
      if (err.retryAfter !== undefined) res.set('Retry-After', String(err.retryAfter));
      res.status(err.status).json({ error: err.code, detail: err.message, ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}) });
      return;
    }
    if ((err as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ error: 'too_large', detail: 'request body is too large' });
      return;
    }
    const status = (err as { status?: number }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(400).json({ error: 'bad_request', detail: (err as Error).message });
      return;
    }
    console.error(`[ERROR] chat: ${(err as Error).message}`);
    res.status(500).json({ error: 'internal_error' });
  });

  return router;
}

export { CHAT_LIMITS };
