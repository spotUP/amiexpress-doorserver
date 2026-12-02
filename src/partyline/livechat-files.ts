/**
 * LIVECHAT door events for shared files, picture upload and the /draw canvas, answered from the hub
 * store (src/chat/files.ts, store.ts canvas). Kept apart from livechat-host.ts so the handler map there
 * only merges `handlers` and forwards store events to `onEvent`. Reply shapes follow
 * chat-session-bridge.ts on the board.
 *
 * Uploads: the hub never receives file bytes over the Partyline socket. It sends `T upload <room>
 * <maxBytes> <types> <mode>`; the relay gets the picture from the caller and stores it through the
 * chat HTTP API as the caller's session (the finished upload raises file_shared, which reaches the
 * door as file:shared), then answers `U ok <fileId>` or `U fail <reason>`. The `any` type takes
 * any file; <maxBytes> is CHAT_LIMITS.videoMaxBytes (the hub still refuses a non-video over fileMaxBytes at finish); the board still sniffs pictures and paints those.
 *
 * Share Files (LC's file manager): every finished upload is also copied into the caller's own
 * directory on the hub (userDir, keyed by handle); the panel lists it and Share File posts the
 * chosen file into the caller's room through the store's upload calls, as a fresh upload.
 */
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type Database from 'better-sqlite3';
import { CHAT_LIMITS } from '../../contract/chat-types';
import { SurfaceError } from '../achievements/errors';
import type { ChatCtx } from '../chat/sessions';
import { beginUpload, finishUpload, openDownload, openPreview, uploadChunk } from '../chat/files';
import { applyCanvasOps, getCanvas } from '../chat/store';

type Payload = Record<string, unknown>;

export interface FilesHost {
  store: <T>(write: boolean, fn: (db: Database.Database, ctx: ChatCtx) => T) => T;
  reply: (ev: string, data: Payload) => void;
  str: (d: Payload, ...keys: string[]) => string;
  short: (user: string) => string;
  room: () => { id: string; name: string } | null;
  /** chatFilesDir; null = file sharing off on this hub. */
  filesDir: string | null;
  /** The hello's `upload=` value. */
  uploadMode: 'none' | 'zmodem' | 'web' | 'aew';
  /** The hello's `conn=`; picks the preview quality as the board's previewQuality does. */
  conn: 'web' | 'telnet' | 'ssh';
  /** Send a `T` frame to the relay; absent when the session cannot. */
  ctrl?: (text: string) => void;
}

export const UPLOAD_NOT_HERE = 'Upload is not available from this client.';
/** The board's wait for the caller's file (PICTURE_REQUEST_TIMEOUT_MS). */
const UPLOAD_WAIT_MS = 5 * 60 * 1000;
const PREVIEW_REASON: Record<number, string> = { 403: 'not_member', 415: 'not_image', 503: 'files_disabled' };
const DRAW_REFUSALS = [403, 413, 422, 429];

/**
 * The board's LC path asks the hub for 'full' on a web caller and 'pal' on telnet
 * (amiexpress-web chat-session-bridge.ts previewQuality); Partyline asks the same.
 */
export function previewQuality(conn: FilesHost['conn']): 'full' | 'pal' {
  return conn === 'web' ? 'full' : 'pal';
}

/** The caller's Share Files directory: hex of the lower-cased handle, so no handle can name a path. */
export function userDir(filesDir: string, user: string): string {
  return path.join(filesDir, 'partyline-users', Buffer.from(user.toLowerCase(), 'utf8').toString('hex'));
}

/** A plain file name: no directory part, no dot entries, no control characters. Trust boundary for file:share. */
export function plainName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' && !/[/\\\x00-\x1f\x7f]/.test(name);
}

export function filesAndDrawing(h: FilesHost): {
  handlers: Record<string, (d: Payload) => void>;
  /** A `U` frame payload: `ok <fileId>` or `fail <reason>`, or `request` (the caller dropped or pasted a picture: run /upload). */
  onUploadResult: (payload: string) => void;
  /** A visible store event for the caller's room; true when it was a file or canvas event. */
  onEvent: (e: { type: string; room_id: string | null; user: string; ref: string | null; text: string | null }) => boolean;
} {
  let waitingSince = 0;
  const refuse = (error: string): void => h.reply('room:error', { error });
  const roomOf = (d: Payload): string => h.str(d, 'roomId') || h.room()?.id || '';
  const needRoom = (d: Payload): string => { const id = roomOf(d); if (!id) throw new SurfaceError('bad_request', 400, 'not in a room'); return id; };

  const handlers: Record<string, (d: Payload) => void> = {
    // The door's file manager lists the caller's own directory: the files they uploaded through Partyline.
    'file:list': (d) => {
      let names: string[] = [];
      const dir = h.filesDir;
      if (dir) {
        const mine = h.store(false, (_db, ctx) => userDir(dir, ctx.user));
        try { names = fs.readdirSync(mine, { withFileTypes: true }).filter((e) => e.isFile() && plainName(e.name)).map((e) => e.name).sort(); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      }
      h.reply('file:list', { path: h.str(d, 'path') || '/uploads', files: names, directories: [] });
    },
    // LC's Share File: the path is the file manager's pick; only its base name counts, and only inside the caller's directory.
    'file:share': (d) => {
      const dir = h.filesDir;
      if (!dir) return refuse('File sharing is not enabled on this Partyline.');
      const room = h.room();
      if (!room) return refuse('Join a chat room first.');
      const name = path.posix.basename(h.str(d, 'path'));
      if (!plainName(name)) return refuse('Select a file first');
      try {
        h.store(true, (db, ctx) => {
          const file = path.join(userDir(dir, ctx.user), name);
          let st: fs.Stats;
          try { st = fs.lstatSync(file); } catch { throw new SurfaceError('file_gone', 404, 'That file is gone.'); }
          if (!st.isFile()) throw new SurfaceError('file_gone', 404, 'That file is gone.');
          const bytes = fs.readFileSync(file);
          const up = beginUpload(db, dir, ctx, room.id, { name, size: bytes.length, clientId: randomUUID() });
          for (let off = up.received; off < bytes.length;) {
            const r = uploadChunk(db, dir, ctx, up.id, off, bytes.subarray(off, off + up.chunkMax));
            if (!r.ok) throw new SurfaceError('conflict', 409, 'File share failed.');
            off = r.received;
          }
          // Raises file_shared, which the door shows as "<user> shared a file".
          finishUpload(db, dir, ctx, up.id);
        });
      } catch (e) {
        if (e instanceof SurfaceError) return refuse(e.message);
        throw e;
      }
    },
    'file:preview': (d) => {
      const fileId = h.str(d, 'fileId');
      const fmt = d.fmt === 'rgb' ? 'rgb' : 'png';
      try {
        const pv = h.store(false, (db, ctx) => openPreview(db, h.filesDir, ctx, fileId, fmt, d.cols, d.rows, previewQuality(h.conn)));
        const [c, r] = pv.cells.split('x').map(Number);
        h.reply('file:preview', { fileId, fmt, cols: c, rows: r, data: fs.readFileSync(pv.path).toString('base64') });
      } catch (e) {
        const reason = e instanceof SurfaceError ? PREVIEW_REASON[e.status] : undefined;
        if (!reason) throw e;
        h.reply('file:preview', { fileId, fmt, error: reason });
      }
    },
    'file:upload': () => {
      const room = h.room();
      if (!room) return refuse('Join a chat room first.');
      if (h.uploadMode === 'none' || !h.ctrl) return refuse(UPLOAD_NOT_HERE);
      if (!h.filesDir) return refuse('File sharing is not enabled on this Partyline.');
      if (waitingSince && Date.now() - waitingSince < UPLOAD_WAIT_MS) return refuse('An upload is already waiting.');
      waitingSince = Date.now();
      h.ctrl(`upload ${room.id} ${CHAT_LIMITS.videoMaxBytes} any ${h.uploadMode}`);
    },
    'draw:get': (d) => {
      const roomId = needRoom(d);
      const snap = h.store(false, (db, ctx) => getCanvas(db, ctx, roomId, { from: d.from, count: d.count, maxBytes: d.maxBytes }));
      h.reply('draw:snapshot', { roomId, rev: snap.rev, rows: snap.rows.map(([y, cells]) => ({ y, cells })) });
    },
    'draw:ops': (d) => {
      const roomId = needRoom(d);
      try {
        // The new revision comes back as the canvas event (own echo); nothing to reply on success.
        h.store(true, (db, ctx) => applyCanvasOps(db, ctx, roomId, { base: d.base, ops: String(d.ops ?? '') }));
      } catch (e) {
        if (e instanceof SurfaceError && DRAW_REFUSALS.includes(e.status)) h.reply('draw:error', { roomId, status: e.status, error: e.message });
        else throw e;
      }
    },
  };

  return {
    handlers,
    onUploadResult(payload) {
      // A browser drop or paste reaches the board, not the door: the relay asks here, as LC's drop did through its bridge.
      if (payload.trim() === 'request') { handlers['file:upload']!({}); return; }
      const m = /^(ok|fail)\s*(.*)$/.exec(payload.trim());
      if (!m) return;
      waitingSince = 0;
      if (m[1] === 'fail') return refuse(m[2] || 'Upload failed.');
      const dir = h.filesDir;
      if (!dir) return;
      // Copy the upload into the caller's Share Files directory; the room post already succeeded, so a miss only skips the copy.
      try {
        h.store(false, (db, ctx) => {
          const dl = openDownload(db, dir, ctx, m[2]!.trim());
          if (!plainName(dl.name)) return;
          const mine = userDir(dir, ctx.user);
          fs.mkdirSync(mine, { recursive: true });
          fs.copyFileSync(dl.path, path.join(mine, dl.name));
        });
      } catch (e) {
        if (!(e instanceof SurfaceError)) console.error('[partyline] Share Files copy failed:', e);
      }
    },
    onEvent(e) {
      if (e.type === 'canvas') h.reply('draw:ops', { roomId: e.room_id ?? '', rev: Number(e.ref) || 0, user: h.short(e.user), ops: e.text ?? '' });
      else if (e.type === 'file_shared') {
        const [filename = '', size = '0', kind = ''] = (e.text ?? '').split('|');
        h.reply('file:shared', { id: e.ref ?? '', roomId: e.room_id ?? '', username: h.short(e.user), filename, size: Number(size) || 0, kind });
      } else return false;
      return true;
    },
  };
}
