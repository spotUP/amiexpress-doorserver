/**
 * One PLP/1 connection: login, then the live loop with one `D` frame in flight.
 *
 * The chat session behind it is an ordinary chat_sessions row made by the same
 * createSession /chat/v1 uses, in the same achievements.db: one store, so a
 * Partyline caller is in /chat/v1's who list and rooms like any other session.
 * The resume token IS that sid. It is only honoured after a good AUTH for the
 * same board and handle, so on a plain link it is worth nothing without the key.
 */
import type { Duplex } from 'stream';
import { PLP_CLIENT, PLP_HUB, PLP_LIMITS, PLP_MAX_PAYLOAD, PLP_MINOR } from '../../contract/partyline-types';
import type { PlpFrame, PlpHello, PlpRefusal } from '../../contract/partyline-types';
import { withAchievementsDb } from '../achievements/db';
import type { AchievementsConfig } from '../achievements/config';
import { SurfaceError } from '../achievements/errors';
import type { ChatConfig } from '../chat/config';
import { expireSession, loginSession, newId, resolveSession } from '../chat/sessions';
import { linkedAccount, LOGIN_REFUSED } from '../chat/accounts';
import type { NeedsAccountReply } from '../../contract/chat-types';
import { encodeFrame, FrameDecoder, FrameError, kvPayload, readAck, seqPayload } from './frames';
import { AccountForm, isNeedsAccount } from './account-form';
import { MOUSE_OFF } from './ui/keys';
import type { AccountGateway } from './account-form';
import { newNonce, parseHello, pickVersion, verifyAuth } from './auth';

/**
 * What the hub engine (P2, src/partyline/ui/) implements. P1 ships a stub.
 * render(full) returns the bytes that bring the caller's terminal from the
 * last render to now; full = redraw everything (login, resize, resume).
 */
export interface PartylineScreen {
  resize(cols: number, rows: number): void;
  input(bytes: Buffer): void;
  render(full: boolean): Buffer | RenderPart[];
  /** A `U` frame from the relay: `ok <fileId>` or `fail <reason>`. */
  upload?(payload: Buffer): void;
  /** An `M` frame from the caller's board (voice/video); present only for media=1 callers' screens. */
  media?(payload: Buffer): void;
  /** A status line drawn by the screen itself (the restart notice), not raw bytes over its cells. */
  notice?(text: string): void;
  /** The connection is gone: drop subscriptions. */
  close?(): void;
}

/** Ordered output: `D` terminal bytes, `G` kitty APC bytes (only for a kitty=1 caller). */
export interface RenderPart { type: 'D' | 'G'; bytes: Buffer }

/** A render as parts: a bare Buffer is one D part. */
export function renderParts(out: Buffer | RenderPart[]): RenderPart[] {
  return Buffer.isBuffer(out) ? [{ type: 'D', bytes: out }] : out;
}

export interface ScreenInfo {
  sid: string;
  user: string;
  /** The authenticated board's id (resolveSession needs it). */
  boardId: string;
  hello: PlpHello;
  /** The screen made a fresh chat session (its row was gone): keepalive and BYE follow the new sid. */
  renewed?: (sid: string) => void;
  /** Call when the model changed; the session coalesces and flushes. */
  markDirty: () => void;
  /** /quit: end the connection the way a BYE does (no resume). */
  quit?: () => void;
  /** Send a `T` frame (host action) to the client. */
  ctrl?: (text: string) => void;
  /** Send an `S` frame: a notification sound cue for the caller's board to play. */
  sound?: (cue: string) => void;
  /** Send an `M` frame (voice/video), only when the caller said media=1; dropped when the socket is backed up. */
  media?: (payload: Buffer) => void;
}
export type ScreenFactory = (info: ScreenInfo) => PartylineScreen;

export const OLD_CLIENT_SCREEN = 'This board runs an old Partyline client. Ask the sysop to update.';
const DRAIN_TEXT = 'Partyline is restarting, reconnecting...';

/** The line a session ended by fail() shows before its X quit. */
export const SESSION_FAILED = 'Partyline hit an error and closed this session. Try again in a moment.';

const REFUSAL_TEXT: Record<PlpRefusal, string> = {
  old_client: OLD_CLIENT_SCREEN,
  bad_hello: 'Partyline could not read this board\'s login. Ask the sysop to check the door setup.',
  unauthenticated: 'Partyline does not know this board key. Ask the sysop to check the door setup.',
  board_suspended: 'This board is suspended from Partyline.',
  account_locked: LOGIN_REFUSED,
  rate_limited: 'Partyline is full for this board right now. Try again in a minute.',
  draining: 'Partyline is restarting. Try again in a moment.',
  login_timeout: 'Partyline login timed out.',
};

/** The P1 placeholder screen: a banner and the input line, repainted whole. */
export const stubScreen: ScreenFactory = (info) => {
  let cols = info.hello.cols;
  let rows = info.hello.rows;
  let line = '';
  return {
    resize(c, r) { cols = c; rows = r; },
    input(bytes) {
      for (const b of bytes) {
        if (b === 0x0d) line = '';
        else if (b === 0x08 || b === 0x7f) line = line.slice(0, -1);
        else if (b >= 0x20) line += String.fromCharCode(b);
      }
      info.markDirty();
    },
    render() {
      return Buffer.from(`\x1b[H\x1b[2JPartyline ${info.user} ${cols}x${rows}\r\n> ${line}`, 'latin1');
    },
  };
};

export interface SessionDeps {
  ach: AchievementsConfig;
  chat: ChatConfig;
  screen: ScreenFactory;
  tls: boolean;
  isDraining: () => boolean;
  onClose: (s: PartylineSession) => void;
  /** Another live connection resumed the same chat session (a second tab). */
  sidHeldElsewhere: (sid: string, self: PartylineSession) => boolean;
  log: (line: string) => void;
  /**
   * The global-account endpoints (POST /sessions, register-via-board, link-via-board) in process.
   * Absent: every board caller gets a session under its board handle, as before accounts.
   */
  accounts?: AccountGateway;
}

const PLP_MEDIA_BACKLOG = 256 * 1024;
type State = 'hello' | 'auth' | 'live' | 'closed';

/** How long the first paint waits for the board's new size after `terminal-mode wide` (telnet/ssh boards may send none). */
export const START_HOLD_MS = 1000;

const biggerThanFixed = (cols: number, rows: number): boolean => cols > 80 || rows > 25;

/**
 * Matrix row 14: the one start-mode policy for every board door (PL and PLAMIGA only apply the T line).
 * /chat opens responsive whatever the board default (sysop 2026-12-02); then this door's Responsive Doors
 * override, the call's Alt+Enter choice or the board setting; left alone, a web caller or a terminal bigger
 * than 80x25 opens responsive. `forced`: asked for, so a small web window does not fall back to 80x25.
 */
export function startMode(h: PlpHello): { wide: boolean; forced: boolean } {
  const door = h.responsive?.choice;
  if (h.chatOnly || door === 'on') return { wide: true, forced: true };
  if (door === 'off') return { wide: false, forced: true };
  if (h.wide === true || h.responsive?.board === 'on') return { wide: true, forced: true };
  if (h.wide === false) return { wide: false, forced: true };
  return { wide: h.conn === 'web' || biggerThanFixed(h.wireCols ?? h.cols, h.wireRows ?? h.rows), forced: false };
}

/** The first paint held while the board switches the caller's terminal to responsive (sysop 2026-11-19: no 80x25 flash). */
interface StartHold { timer: NodeJS.Timeout; user: string; boardId: string; hello: PlpHello; forced: boolean; keys: Buffer[] }

export class PartylineSession {
  readonly id = newId('pl');
  sid: string | null = null;
  private state: State = 'hello';
  private quitting = false;
  private hello: PlpHello | null = null;
  private nonce = '';
  private decoder = new FrameDecoder();
  private screen: PartylineScreen | null = null;
  private seq = 0;
  private inFlight: number | null = null;
  private queue: RenderPart[] = [];
  private dirty = false;
  private full = false;
  private lastFlush = 0;
  private timer: NodeJS.Timeout | null = null;
  private loginTimer: NodeJS.Timeout | null;
  private hold: StartHold | null = null;

  constructor(private readonly sock: Duplex, private readonly deps: SessionDeps) {
    sock.on('data', (chunk: Buffer) => this.onData(chunk));
    sock.on('close', () => this.closed());
    sock.on('error', () => this.closed());
    this.loginTimer = setTimeout(() => this.refuse('login_timeout'), PLP_LIMITS.loginTimeoutMs);
  }

  get live(): boolean {
    return this.state === 'live';
  }

  private send(type: string, payload?: Buffer | string): void {
    if (this.state !== 'closed' && !this.sock.destroyed) this.sock.write(encodeFrame(type, payload));
  }

  /** M frames are lossy: over 256 KB buffered, drop them so terminal output always wins. */
  private sendMedia(payload: Buffer): void {
    if (this.sock.writableLength > PLP_MEDIA_BACKLOG) return;
    this.send(PLP_HUB.MEDIA, payload);
  }

  private onData(chunk: Buffer): void {
    let frames: PlpFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      if (err instanceof FrameError) this.deps.log(`[WARN] partyline ${this.id} dropped: ${err.message}`);
      this.sock.destroy();
      return;
    }
    for (const f of frames) {
      if (this.state === 'closed') return;
      try {
        this.onFrame(f);
      } catch (err) {
        this.fail(err);
        return;
      }
    }
  }

  /**
   * This caller's screen threw something no refusal covers (its store could not be opened, a
   * bug): end this one session with a line and X quit. Rethrown from the socket's data
   * callback it is an uncaught exception, and the hub process dies for every caller.
   */
  private fail(err: unknown): void {
    this.deps.log(`[ERROR] partyline ${this.id} ended: ${(err as Error)?.message ?? String(err)}`);
    if (this.state === 'closed') return;
    this.send(PLP_HUB.OUTPUT, seqPayload(++this.seq, Buffer.from(`${this.hello?.mouse ? MOUSE_OFF : ''}\r\n${SESSION_FAILED}\r\n`, 'latin1')));
    this.bye('quit');
  }

  private onFrame(f: PlpFrame): void {
    if (this.state === 'hello') {
      if (f.type === PLP_CLIENT.HELLO) this.onHello(f.payload);
      return;
    }
    if (this.state === 'auth') {
      if (f.type === PLP_CLIENT.AUTH) this.onAuth(f.payload);
      return;
    }
    switch (f.type) {
      case PLP_CLIENT.INPUT:
        if (this.hold) this.hold.keys.push(f.payload);
        else this.screen!.input(f.payload);
        return;
      case PLP_CLIENT.RESIZE: {
        const m = /^(\d+)\s*x\s*(\d+)$/.exec(f.payload.toString('latin1').trim());
        if (m && this.hold) {
          const size: [number, number] = [Math.min(Number(m[1]), 255) || 80, Math.min(Number(m[2]), 255) || 25];
          // A web board's first resize still carries the old size; the switched terminal's own size follows it.
          const h = this.hold.hello;
          if (h.conn !== 'web' || size[0] !== h.cols || size[1] !== h.rows) this.releaseHold(size);
        } else if (m) {
          this.screen!.resize(Math.min(Number(m[1]), 255) || 80, Math.min(Number(m[2]), 255) || 25);
          this.markDirty(true);
        }
        return;
      }
      case PLP_CLIENT.ACK: {
        const seq = readAck(f.payload);
        if (seq !== null && this.inFlight !== null && seq >= this.inFlight) {
          this.inFlight = null;
          if (this.queue.length > 0) this.flush();
          else this.schedule();
          this.settleQuit();
        }
        return;
      }
      case PLP_CLIENT.UPLOAD:
        this.screen?.upload?.(f.payload);
        // The relay's ZModem receive wrote its prompt and headers straight to the caller's terminal, outside this
        // screen (the scroll put them over the status bar): repaint every cell, as LIVECHAT68's upload_finished does.
        this.markDirty(true);
        return;
      case PLP_CLIENT.MEDIA:
        if (this.hello?.media) this.screen?.media?.(f.payload);
        return;
      case PLP_CLIENT.PING:
        this.send(PLP_HUB.PONG, f.payload);
        return;
      case PLP_CLIENT.BYE:
        this.bye(f.payload.toString('latin1').trim());
        return;
      default:
        // Unknown types are skipped (forward compatibility).
        return;
    }
  }

  private onHello(payload: Buffer): void {
    const hello = parseHello(payload);
    this.deps.log(`[INFO] partyline hello client=${hello.client || '?'} proto=${hello.proto || '?'} board=${hello.board || '?'} ${this.deps.tls ? 'tls' : 'plain'}`);
    if (this.deps.isDraining()) return this.refuse('draining');
    if (pickVersion(hello.proto) === null) return this.refuse('old_client');
    // No board: a direct client logging into its account (auth.ts).
    if (!hello.handle) return this.refuse('bad_hello');
    this.hello = hello;
    this.nonce = newNonce();
    this.state = 'auth';
    this.send(PLP_HUB.CHALLENGE, this.nonce);
  }

  private onAuth(mac: Buffer): void {
    const hello = this.hello!;
    let sid: string;
    let user: string;
    let boardId: string;
    let needs: NeedsAccountReply | undefined;
    try {
      const out = withAchievementsDb(this.deps.ach, (db) => {
        const auth = verifyAuth(db, hello, this.nonce, mac);
        if (!auth.ok) return auth;
        return db.transaction(() => ({ ok: true as const, boardId: auth.boardId, ...this.openChatSession(db, auth.boardId, hello) }))();
      });
      if (!out.ok) return this.refuse(out.reason);
      ({ sid, user, boardId, needs } = out);
    } catch (err) {
      if (err instanceof SurfaceError && err.status === 429) return this.refuse('rate_limited');
      this.deps.log(`[ERROR] partyline ${this.id} login failed: ${(err as Error).message}`);
      return this.refuse('unauthenticated');
    }
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.loginTimer = null;
    this.state = 'live';
    const features = [hello.kitty ? 'kitty' : '', hello.media ? 'media' : ''].filter(Boolean).join(',');
    // No account link yet: no chat session and no resume token until the form registers or links one.
    this.send(PLP_HUB.WELCOME, kvPayload({ proto: `1.${pickVersion(hello.proto) ?? PLP_MINOR}`, features, session: this.id, resume: needs ? '' : sid }));
    if (needs) {
      this.screen = new AccountForm({
        bbsUser: hello.handle, reply: needs, hello,
        // No transaction here: register and link count wrong codes/passwords and open their own (server.ts).
        register: (req) => withAchievementsDb(this.deps.ach, (db) => this.deps.accounts!.register(db, boardId, req)),
        link: (req) => withAchievementsDb(this.deps.ach, (db) => this.deps.accounts!.link(db, boardId, req)),
        markDirty: () => this.markDirty(), quit: () => this.quitAfterOutput(),
        done: (r) => { this.deps.log(`[INFO] partyline ${this.id} account ${r.user} linked`); this.enterChat(r.sid, r.user, boardId, hello); },
      });
      this.markDirty(true);
      return;
    }
    this.enterChat(sid, user, boardId, hello);
  }

  private enterChat(sid: string, user: string, boardId: string, hello: PlpHello): void {
    this.sid = sid;
    // A direct client (no board) has no board terminal to switch.
    const mode = hello.board ? startMode(hello) : { wide: hello.wide === true, forced: true };
    if (!hello.board || !mode.wide) return this.openScreen(user, boardId, { ...hello, wide: mode.wide });
    this.send(PLP_HUB.CTRL, 'terminal-mode wide');
    const timer = setTimeout(() => this.releaseHold(null), START_HOLD_MS);
    timer.unref?.();
    this.hold = { timer, user, boardId, hello: { ...hello, wide: true }, forced: mode.forced, keys: [] };
  }

  /** The board's new size came back (or the wait ran out): open the screen at its real size and paint once. */
  private releaseHold(size: [number, number] | null): void {
    const h = this.hold;
    if (!h) return;
    this.hold = null;
    clearTimeout(h.timer);
    if (this.state !== 'live') return;
    // A web window no bigger than 80x25 keeps the board's 80x25 unless responsive was asked for.
    const fall = !h.forced && !biggerThanFixed(...(size ?? [h.hello.wireCols ?? h.hello.cols, h.hello.wireRows ?? h.hello.rows]));
    if (fall) this.send(PLP_HUB.CTRL, 'terminal-mode fixed');
    this.openScreen(h.user, h.boardId, { ...h.hello, wide: !fall, ...(size && !fall ? { cols: size[0], rows: size[1] } : {}) });
    for (const k of h.keys) this.screen?.input(k);
  }

  private openScreen(user: string, boardId: string, hello: PlpHello): void {
    const sid = this.sid!;
    try {
      this.screen = this.deps.screen({ sid, user, boardId, hello, renewed: (fresh) => { if (this.state === 'live') this.sid = fresh; }, markDirty: () => this.markDirty(), quit: () => this.quitAfterOutput(), ctrl: (t) => this.send(PLP_HUB.CTRL, t), sound: (c) => this.send(PLP_HUB.SOUND, c), media: hello.media ? (p) => this.sendMedia(p) : undefined });
    } catch (err) {
      this.fail(err);
      return;
    }
    this.markDirty(true);
  }

  /** Resume the chat session the token names when it is still this caller's; else a fresh one. */
  private openChatSession(db: Parameters<typeof loginSession>[0], boardId: string, hello: PlpHello): { sid: string; user: string; needs?: NeedsAccountReply } {
    // A board caller goes through the account gateway; a direct account login (board '') already gave its password.
    const gate = boardId !== '' ? this.deps.accounts : undefined;
    if (hello.resume) {
      try {
        const ctx = resolveSession(db, this.deps.chat, hello.resume, boardId);
        // The session's handle is the account handle, which need not be the board's name for this caller.
        // With the gateway on, an unlinked caller's old handle@BOARD session is not resumed: the form comes first.
        const mine = (gate ? linkedAccount(db, boardId, hello.handle)?.handle : hello.handle)?.toLowerCase();
        if (ctx.handle.toLowerCase() === mine && ctx.sid) return { sid: ctx.sid, user: ctx.user };
      } catch {
        // stale or foreign token: fall through to a fresh session
      }
    }
    if (gate) {
      const prefill = { handle: hello.handle, realname: hello.realname, location: hello.location, email: hello.email };
      const r = gate.open(db, boardId, { bbs_user: hello.handle, prefill, sysop: hello.sysop, client: hello.client });
      return isNeedsAccount(r) ? { sid: '', user: '', needs: r } : { sid: r.sid, user: r.user };
    }
    const s = loginSession(db, this.deps.chat, boardId, { handle: hello.handle, sysop: hello.sysop, client: hello.client });
    return { sid: s.sid, user: s.user };
  }

  markDirty(full = false): void {
    // Quitting: the screen marked its last frame (the clear) before quit; a later tick or chat event re-dirtying it
    // after each render kept the quit from ever settling on a link slower than one tick (Strawa, 2026-12-20).
    if (this.quitting) return;
    this.dirty = true;
    this.full = this.full || full;
    this.schedule();
  }

  /** At most one flush per flushIntervalMs, and none while a frame is unacked. */
  private schedule(): void {
    if (this.timer || this.inFlight !== null || !this.dirty || this.state !== 'live') return;
    const wait = Math.max(0, this.lastFlush + PLP_LIMITS.flushIntervalMs - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    if (this.inFlight !== null || this.state !== 'live') return;
    if (this.queue.length === 0 && this.dirty) {
      // Render only now, so everything that changed while waiting is one latest diff, never a backlog.
      this.queueRender();
    }
    const next = this.queue.shift();
    if (!next) { this.settleQuit(); return; }
    this.seq += 1;
    this.inFlight = this.seq;
    this.lastFlush = Date.now();
    this.send(next.type === 'G' ? PLP_HUB.GRAPHICS : PLP_HUB.OUTPUT, seqPayload(this.seq, next.bytes));
  }

  private queueRender(): void {
    const out = this.screen!.render(this.full);
    this.dirty = false;
    this.full = false;
    for (const { type, bytes } of renderParts(out)) {
      for (let i = 0; i < bytes.length; i += PLP_MAX_PAYLOAD - 4) this.queue.push({ type, bytes: bytes.subarray(i, i + PLP_MAX_PAYLOAD - 4) });
    }
  }

  /** One D with the refusal screen, then X; the chat session (if any) is untouched. */
  private refuse(reason: PlpRefusal): void {
    this.send(PLP_HUB.OUTPUT, seqPayload(++this.seq, Buffer.from(`\r\n${REFUSAL_TEXT[reason]}\r\n`, 'latin1')));
    this.send(PLP_HUB.EXIT, reason);
    this.end();
  }

  /**
   * The door quit (LIVECHAT /quit): its last writes - the clear that wipes the chat screen
   * off the caller's terminal - are still to render, so send them and their C first, then
   * BYE. Ending at once left the wide chat screen above the board prompt (sysop, 2026-11-16).
   */
  private quitAfterOutput(): void {
    if (this.state !== 'live') { this.bye('quit'); return; }
    this.quitting = true;
    this.schedule();
    this.settleQuit();
  }

  private settleQuit(): void {
    if (this.quitting && this.inFlight === null && this.queue.length === 0 && !this.dirty && !this.timer) this.bye('quit');
  }

  /** Caller left on purpose: the chat session goes with it, no resume. */
  private bye(reason: string): void {
    this.deps.log(`[INFO] partyline ${this.id} bye ${reason || '?'}`);
    const sid = this.sid;
    // A resumed tab shares the sid: expiring it would strip the live tab of its rooms and events.
    // A store that cannot be opened must not stop the goodbye: the sweeper expires the row later.
    try {
      if (sid && !this.deps.sidHeldElsewhere(sid, this)) withAchievementsDb(this.deps.ach, (db) => db.transaction(() => expireSession(db, sid))());
    } catch (err) {
      this.deps.log(`[ERROR] partyline ${this.id} expire on bye: ${(err as Error)?.message ?? String(err)}`);
    }
    this.sid = null;
    // X tells the client this is a quit: a bare close after W reads as a hub restart, and the relay resumes (sysop 2026-11-25: "pl just redraws when i quit").
    this.send(PLP_HUB.EXIT, reason || 'quit');
    this.end();
  }

  /**
   * SIGTERM: one status line, then close; the chat session stays so the client can resume.
   * The line goes into the chat log through the screen, as LC's addSystemMessage: raw bytes landed at
   * the cursor and stayed on row 23 under the relay's Connection Error dialog (telnet run 7).
   */
  drain(): void {
    if (this.state === 'live' && this.screen?.notice) {
      this.screen.notice(DRAIN_TEXT);
      this.queueRender(); // after any unsent parts of the last render, so the diff applies in order
      for (const p of this.queue.splice(0)) this.send(p.type === 'G' ? PLP_HUB.GRAPHICS : PLP_HUB.OUTPUT, seqPayload(++this.seq, p.bytes));
    } else if (this.state === 'live') this.send(PLP_HUB.OUTPUT, seqPayload(++this.seq, Buffer.from(`\r\n${DRAIN_TEXT}\r\n`, 'latin1')));
    this.end();
  }

  private end(): void {
    if (!this.sock.destroyed) this.sock.end();
    this.closed();
  }

  private closed(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.timer) clearTimeout(this.timer);
    if (this.loginTimer) clearTimeout(this.loginTimer);
    if (this.hold) clearTimeout(this.hold.timer);
    this.timer = null;
    this.loginTimer = null;
    this.hold = null;
    this.screen?.close?.();
    this.deps.onClose(this);
  }
}
