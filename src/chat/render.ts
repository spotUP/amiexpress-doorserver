/**
 * The chat plain-text variants, byte for byte. Same house format and the same
 * escaper as leaderboard.txt and the requests surface: a header line
 * `NAME|1|<revision>|<count>`, one row per line, CRLF after every line
 * including the last, Latin-1.
 */
import type { Response } from 'express';
import { CHAT_DISCORD_BOARD, CHAT_LIMITS, CHAT_DISCORD_MARKER, CHAT_TEXT_VERSION } from '../../contract/chat-types';
import { esc, oneLine, toLatin1Safe } from '../text-format';
import { foldToLatin1 } from '../discord-bridge/text';

export function f(v: string | number | null | undefined): string {
  // A web or app client may post a raw emoji; fold it to its `:name:` so text clients read it, not `?`.
  return toLatin1Safe(esc(oneLine(foldToLatin1(String(v ?? '')))));
}

/**
 * keepTail: the last field keeps a literal '|' (no '!' escape). Only for a reader that splits the
 * first fields and takes the rest of the line whole (the native client's emoji.txt?builtin=1 table).
 */
export function renderText(name: string, revision: number | string, rows: (string | number)[][], keepTail = false): Buffer {
  const lines = [`${name}|${CHAT_TEXT_VERSION}|${revision}|${rows.length}`];
  const last = (x: string | number): string => toLatin1Safe(oneLine(foldToLatin1(String(x ?? ''))));
  for (const r of rows) lines.push(r.map((x, i) => (keepTail && i === r.length - 1 ? last(x) : f(x))).join('|'));
  return Buffer.from(lines.map((l) => l + '\r\n').join(''), 'latin1');
}

/** The byte size of one rendered row line including CRLF (rows are Latin-1, one byte per character). */
function rowBytes(r: (string | number)[]): number {
  return r.map((x) => f(x)).join('|').length + 2;
}

/** `?maxBytes=` clamped to 64..replyMaxBytes; missing or junk means replyMaxBytes. */
export function clampMaxBytes(q: unknown): number {
  const n = Math.floor(Number(q));
  return Number.isFinite(n) && n > 0 ? Math.max(64, Math.min(n, CHAT_LIMITS.replyMaxBytes)) : CHAT_LIMITS.replyMaxBytes;
}

/** The leading rows whose reply (header included) stays within maxBytes; always at least one row so a poll makes progress. */
export function fitRows<T extends (string | number)[]>(rows: T[], maxBytes: number): T[] {
  let used = 40; // header line
  const out: T[] = [];
  for (const r of rows) {
    used += rowBytes(r);
    if (used > maxBytes && out.length > 0) break;
    out.push(r);
  }
  return out;
}

/** Send a text body with an exact Content-Length and no keep-alive, never chunked. */
export function sendText(res: Response, body: Buffer): void {
  res.status(200);
  res.set('Content-Type', 'text/plain; charset=ISO-8859-1');
  res.set('Content-Length', String(body.length));
  res.set('Connection', 'close');
  res.end(body);
}

/** What every client prints before a bot's name (sessions.ts botUsers). */
export const BOT_PREFIX = '[BOT] ';

/**
 * D7 display labels. A user in `bots` gets BOT_PREFIX in front. Every user shows as the bare handle; when two different
 * users in `users` share a handle (case-insensitive) those two, and only
 * those, keep `@BOARD`. `users` is everyone present in what the caller
 * renders: the rows themselves plus the room's members.
 */
export function displayLabels(users: Iterable<string>, bots: ReadonlySet<string> = new Set()): Map<string, string> {
  const byHandle = new Map<string, Set<string>>();
  const all = new Set<string>();
  for (const u of users) {
    if (!u) continue;
    all.add(u);
    const at = u.lastIndexOf('@');
    const h = (at > 0 ? u.slice(0, at) : u).toLowerCase();
    const set = byHandle.get(h) ?? new Set<string>();
    set.add(u.toLowerCase());
    byHandle.set(h, set);
  }
  const out = new Map<string, string>();
  for (const u of all) {
    const at = u.lastIndexOf('@');
    const handle = at > 0 ? u.slice(0, at) : u;
    out.set(u, (bots.has(u) ? BOT_PREFIX : '') + ((byHandle.get(handle.toLowerCase())?.size ?? 0) > 1 ? u : handle));
  }
  return out;
}

const DISCORD_SUFFIX = '@' + CHAT_DISCORD_BOARD.toUpperCase();

/** D7: a Discord-origin message's text, as callers see it, ends in ` [Discord]`. */
export function markOrigin(user: string, text: string): string {
  return user.toUpperCase().endsWith(DISCORD_SUFFIX) ? text + CHAT_DISCORD_MARKER : text;
}
