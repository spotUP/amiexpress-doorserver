/**
 * Hub callback for offline push (sysop 2026-12-14: "Hub callback"). When a DM
 * or an @mention reaches a `handle@BOARD` user with no chat session, the hub
 * POSTs it to that board's notify URL (boards.notify_url, set by the board
 * through PUT /chat/v1/board-notify-url) and the board raises its own push
 * (notifyChat, opt-in per user). Online users are skipped: their client shows it.
 *
 * Signed: X-Hub-Signature = hex HMAC-SHA256 of the exact JSON body under the
 * board's plp_key (plpKeyOf(secret)), which the board derives from its own key;
 * the hub never holds the secret. Fire-and-forget: a dead board never fails a post.
 */
import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import { SurfaceError } from '../achievements/errors';
import { splitUser } from './sessions';

export interface ChatPush { kind: 'dm' | 'mention'; from: string; room: string | null; text: string; id: string }

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<unknown>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
/** Tests swap the transport; pass null to restore fetch. */
export function setPushFetchForTests(f: FetchLike | null): void { fetchImpl = f ?? ((url, init) => fetch(url, init)); }

export function signPushBody(plpKey: string, body: string): string {
  return crypto.createHmac('sha256', plpKey).update(body).digest('hex');
}

/** Tell each offline target's board about `push`. Returns how many callbacks were sent. */
export function pushToOffline(db: Database.Database, push: ChatPush, targets: string[]): number {
  let sent = 0;
  const seen = new Set<string>();
  const online = db.prepare('SELECT 1 FROM chat_sessions WHERE user = ? COLLATE NOCASE LIMIT 1');
  const board = db.prepare('SELECT notify_url, plp_key FROM boards WHERE id = ? AND suspended_at IS NULL');
  for (const target of targets) {
    const key = target.toLowerCase();
    if (seen.has(key) || key === push.from.toLowerCase()) continue;
    seen.add(key);
    const parts = splitUser(target);
    // shortcut: account users (bare handle) have no home board here; they get no offline push until accounts carry one.
    if (!parts || !parts.board || online.get(target)) continue;
    const b = board.get(parts.board) as { notify_url: string | null; plp_key: string | null } | undefined;
    if (!b?.notify_url || !b.plp_key) continue;
    const body = JSON.stringify({ ...push, user: parts.handle });
    fetchImpl(b.notify_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature': signPushBody(b.plp_key, body) },
      body,
      signal: AbortSignal.timeout(10_000),
    }).catch((e: unknown) => console.warn(`[WARN] chat push to ${parts.board} failed: ${e instanceof Error ? e.message : String(e)}`));
    sent++;
  }
  return sent;
}

/** The room members an `@handle` (or `@handle@BOARD`) in `content` names. */
export function mentionedMembers(db: Database.Database, roomId: string, content: string): string[] {
  const names = [...content.matchAll(/@([A-Za-z0-9_.-]+(?:@[A-Za-z0-9-]+)?)/g)].map((m) => m[1].toLowerCase());
  if (names.length === 0) return [];
  const members = (db.prepare('SELECT user FROM chat_memberships WHERE room_id = ?').all(roomId) as { user: string }[]).map((r) => r.user);
  return members.filter((u) => {
    const lu = u.toLowerCase();
    const handle = splitUser(u)?.handle.toLowerCase();
    return names.some((n) => n === lu || n === handle);
  });
}

/** A notify URL the board may set: http(s) only, or null to clear. */
export function setBoardNotifyUrl(db: Database.Database, boardId: string, url: unknown): string | null {
  const v = typeof url === 'string' ? url.trim() : '';
  if (v !== '' && (!/^https?:\/\/[^\s]+$/i.test(v) || v.length > 300)) throw new SurfaceError('bad_request', 400, 'url must be http(s)');
  db.prepare('UPDATE boards SET notify_url = ? WHERE id = ?').run(v || null, boardId);
  return v || null;
}
