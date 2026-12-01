/**
 * LIVECHAT's call view for the Partyline cell screen: the voice roster with its
 * speaking marks (features/voice-roster.ts) and the video grid
 * (voice-channel-ux.ts ensureCellHandler, video-grid.ts, video-layout.ts).
 *
 * The roster and layout rules and the frame codec are LIVECHAT's and the SDK's own
 * compiled code, loaded from the LIVECHAT door as livechat-child.ts loads the SDK's
 * media classes - one copy of each rule, not a port. The tiles are drawn in the
 * viewer's render mode (video-cells.ts richToTags: ascii, color, halfblock, braille);
 * the screen only asks for halfblock or braille from a UTF-8 caller.
 */
import path from 'path';
import { GLYPH_HALF, type Cells } from './ui/cells';
import type { Rect } from './ui/overlays';

export interface RichFrame { dots: Uint8Array; colors: Uint8Array }
export interface VoiceParticipantEntry { userId: number | string; username: string; isSpeaking: boolean }
interface VoiceChannelRoster { id: string; name: string; participants: VoiceParticipantEntry[] }
export interface Livechat {
  decodeRichFrame(b: Uint8Array, prev?: RichFrame | null): { width: number; height: number; frame: RichFrame } | null;
  seedRoster(id: string, ps: Array<{ userId: string; username?: string }>, self: { userId: string; username: string }): VoiceChannelRoster;
  addParticipant(r: VoiceChannelRoster, u: { userId: string; username?: string }): boolean;
  removeParticipant(r: VoiceChannelRoster, userId: string): boolean;
  setSpeaking(rs: Iterable<VoiceChannelRoster>, userId: string, on: boolean): boolean;
  bestColumns(n: number, w: number, h: number): number;
  pickSpeaker<T extends { userId: number | string }>(ps: T[], active: number | string | undefined, self: number | string): T | undefined;
  autoViewMode(n: number, chosen: boolean, current: ViewMode): ViewMode;
  fitRichToTile(f: RichFrame, sw: number, sh: number, dw: number, dh: number): RichFrame;
  modeCode(mode: string, colored: boolean): number;
  MODE_HALFBLOCK: number; MODE_ASCII_COLOR: number; MODE_BRAILLE: number; ASCII_RAMP: string;
}
export type RenderMode = 'ascii' | 'color' | 'halfblock' | 'braille';
export type ViewMode = 'speaker' | 'grid';

/* eslint-disable @typescript-eslint/no-require-imports */
export function loadLivechat(doorDir: string): Livechat | null {
  try {
    const sdk = path.dirname(require.resolve('@amiexpress/bbs-door-sdk', { paths: [doorDir] }));
    return {
      ...(require(path.join(sdk, 'media/ascii/video-codec.js')) as Pick<Livechat, 'decodeRichFrame'>),
      ...(require(path.join(doorDir, 'dist/features/voice-roster.js')) as Pick<Livechat, 'seedRoster' | 'addParticipant' | 'removeParticipant' | 'setSpeaking'>),
      ...(require(path.join(doorDir, 'dist/features/video-layout.js')) as Pick<Livechat, 'bestColumns' | 'pickSpeaker' | 'autoViewMode'>),
      ...(require(path.join(doorDir, 'dist/video-cells.js')) as Pick<Livechat, 'fitRichToTile' | 'modeCode' | 'MODE_HALFBLOCK' | 'MODE_ASCII_COLOR' | 'MODE_BRAILLE' | 'ASCII_RAMP'>),
    };
  } catch { return null; }
}
/* eslint-enable @typescript-eslint/no-require-imports */

/** video-cells.ts richToTags: ASCII brightness is how many of a cell's eight dots are lit. */
const POP = Array.from({ length: 256 }, (_, i) => { let n = 0; for (let b = i; b; b >>= 1) n += b & 1; return n; });
/** video-grid.ts keeps the chat readable under the grid. */
const GRID_MAX_ROWS = 14;

interface Tile { name: string; frame: RichFrame | null; w: number; h: number; lines: string[] | null }

export class VoiceVideo {
  private roster: VoiceChannelRoster | null = null;
  private readonly tiles = new Map<string, Tile>();
  /** server.ts hiddenTiles: Hide Stream holds until the caller rejoins voice. */
  private readonly hidden = new Set<string>();
  /** video-grid.ts viewMode / viewModeChosen / activeSpeaker. */
  viewMode: ViewMode = 'speaker';
  private viewChosen = false;
  private active: string | undefined;
  /** Where each tile was painted last, for the stream menu's click. */
  private rects: Array<{ id: string; row: number; col: number; w: number; h: number }> = [];

  constructor(private readonly lc: Livechat | null, private readonly self: { userId: string; username: string }) {}

  /** voice-roster.ts seedRoster on joining; null leaves the call. */
  seed(channelId: string | null, members: Array<{ userId: string; username?: string }> = []): void {
    this.roster = channelId && this.lc ? this.lc.seedRoster(channelId, members, this.self) : null;
    if (!channelId) this.tiles.clear();
    this.hidden.clear();
  }

  /** video-grid.ts toggleViewMode: speaker (one tile) and grid; the caller's choice then holds. */
  toggleView(): ViewMode {
    this.viewChosen = true;
    return this.viewMode = this.viewMode === 'speaker' ? 'grid' : 'speaker';
  }

  /** server.ts onFocusTile: speaker view on that stream. */
  focus(id: string): void {
    if (this.viewMode !== 'speaker') this.toggleView();
    this.active = id;
  }

  /** server.ts onHideTile. */
  hide(id: string): void { this.hidden.add(id); this.tiles.delete(id); }

  /** The tile painted under a screen cell (its owner's id), if any. */
  tileAt(row: number, col: number): string | undefined {
    return this.rects.find((r) => row >= r.row && row < r.row + r.h && col >= r.col && col < r.col + r.w)?.id;
  }

  /** Whether a grid has been painted (LIVECHAT's videoGrid exists). */
  get gridShown(): boolean { return this.rects.length > 0; }

  participants(): readonly VoiceParticipantEntry[] { return this.roster?.participants ?? []; }

  /** One hub voice event (livechat-voice.ts sink.event); true when the screen must repaint. */
  event(ev: string, d: Record<string, unknown>): boolean {
    const lc = this.lc, id = String(d.userId ?? ''), r = this.roster;
    if (!lc || id === '') return false;
    if (this.hidden.has(id) && ev.startsWith('video:')) return false;
    switch (ev) {
      case 'voice:joined': return !!r && lc.addParticipant(r, { userId: id, username: typeof d.username === 'string' ? d.username : undefined });
      case 'voice:left': this.tiles.delete(id); return !!r && lc.removeParticipant(r, id);
      case 'audio-speaking-status': return !!r && lc.setSpeaking([r], id, !!d.isSpeaking);
      case 'voice:video-toggle': return d.hasVideo === false && this.tiles.delete(id);
      case 'video:cells': {
        // ensureCellHandler: one buffer per owner; a delta with no base, or a bad packet, is dropped.
        if (!(d.packet instanceof Uint8Array)) return false;
        const t = this.tile(id, d.username);
        const p = lc.decodeRichFrame(d.packet, t.frame);
        if (!p) return false;
        Object.assign(t, { frame: p.frame, w: p.width, h: p.height, lines: null });
        return true;
      }
      case 'video:frame': // the legacy whole-frame string (updateParticipantVideo); its blessed tags are dropped
        if (typeof d.frame !== 'string') return false;
        this.tile(id, d.username).lines = d.frame.replace(/\{[^}]*\}/g, '').split('\n');
        return true;
      default: return false;
    }
  }

  private tile(id: string, name: unknown): Tile {
    let t = this.tiles.get(id);
    if (!t) { t = { name: typeof name === 'string' ? name : id, frame: null, w: 0, h: 0, lines: null }; this.tiles.set(id, t); }
    return t;
  }

  /**
   * video-grid.ts over the top of the chat body: hidden until somebody has video
   * (updateVideoGridVisibility), tiles arranged by video-layout.ts bestColumns, each with
   * its name and speaking mark on the first row. Speaker view shows video-layout.ts
   * pickSpeaker's one tile. Frames are fitted by fitRichToTile and drawn in `mode`.
   * Cells under an overlay are skipped.
   */
  paint(c: Cells, top: number, left: number, w: number, h: number, covers: readonly Rect[], mode: RenderMode = 'color'): void {
    this.rects = [];
    const lc = this.lc;
    let shown = [...this.tiles].filter(([, t]) => t.frame || t.lines);
    if (!lc || shown.length === 0 || w < 8 || h < 4) return;
    this.viewMode = lc.autoViewMode(shown.length, this.viewChosen, this.viewMode);
    if (this.viewMode === 'speaker') {
      const one = lc.pickSpeaker(shown.map(([userId]) => ({ userId })), this.active, this.self.userId);
      shown = shown.filter(([id]) => id === one?.userId);
    }
    const code = lc.modeCode(mode, mode === 'color'), ramp = lc.ASCII_RAMP;
    const gridH = Math.min(GRID_MAX_ROWS, Math.floor(h / 2));
    const cols = lc.bestColumns(shown.length, w, gridH), rows = Math.ceil(shown.length / cols);
    const tw = Math.floor(w / cols), th = Math.floor(gridH / rows);
    if (tw < 4 || th < 2) return;
    const free = (r: number, col: number): boolean => !covers.some((b) => r >= b.row && r < b.row + b.rows && col >= b.col && col < b.col + b.cols);
    const speaking = new Set(this.participants().filter((p) => p.isSpeaking).map((p) => String(p.userId)));
    shown.forEach(([id, t], i) => {
      const r0 = top + Math.floor(i / cols) * th, c0 = left + (i % cols) * tw;
      this.rects.push({ id, row: r0, col: c0, w: tw, h: th });
      const label = `${speaking.has(id) ? '[*]' : '[ ]'} ${t.name}`.slice(0, tw - 1).padEnd(tw - 1);
      const fw = tw - 1, fh = th - 1, fit = t.frame ? lc.fitRichToTile(t.frame, t.w, t.h, fw, fh) : null;
      for (let y = 0; y < th; y++) {
        for (let x = 0; x < fw; x++) {
          const row = r0 + y, col = c0 + x;
          if (!free(row, col)) continue;
          let ch = 0x20, fg = 7, bg = -1;
          if (y === 0) { ch = label.charCodeAt(x); fg = speaking.has(id) ? 10 : 7; }
          else if (fit) {
            // video-cells.ts richToTags, one cell at a time
            const cell = (y - 1) * fw + x, dots = fit.dots[cell] ?? 0, color = fit.colors[cell] ?? 0;
            if (code === lc.MODE_BRAILLE) { if (dots !== 0) { c.pen(7, -1, 0); c.glyph(row, col, dots); continue; } }
            else if (code === lc.MODE_HALFBLOCK) { c.pen((color >> 4) & 0x0f, color & 0x0f, 0); c.glyph(row, col, GLYPH_HALF); continue; }
            else {
              ch = ramp.charCodeAt(Math.min(ramp.length - 1, Math.round(POP[dots]! / 8 * (ramp.length - 1))));
              if (code === lc.MODE_ASCII_COLOR) fg = (color >> 4) & 0x0f;
            }
          } else if (t.lines) ch = (t.lines[y - 1] ?? '').charCodeAt(x) || 0x20;
          c.pen(fg, bg, 0);
          c.put(row, col, ch < 0x20 || ch > 0x7e ? 0x20 : ch);
        }
      }
    });
  }
}
