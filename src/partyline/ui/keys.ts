/**
 * Terminal input bytes to ui_key.h key codes and mouse reports: the one ESC decoder for every
 * Partyline screen (the chat and the account form). It keeps an open sequence across input chunks,
 * so a mouse report the board's TCP reads split in two never types its tail into a field.
 */

/** ui_key.h codes. */
export const K_UP = 1000, K_DOWN = 1001, K_PGUP = 1002, K_PGDN = 1003, K_HOME = 1004, K_END = 1005, K_ENTER = 1006, K_ESC = 1007,
  K_LEFT = 1008, K_RIGHT = 1009, K_BACKTAB = 1010, K_F1 = 1011, K_F2 = 1012, K_F3 = 1013, K_F4 = 1014, K_F5 = 1015, K_F6 = 1016, K_F7 = 1017, K_DEL = 1020,
  K_SLEFT = 1021, K_SRIGHT = 1022, K_SHOME = 1023, K_SEND = 1024, K_SUP = 1025, K_SDOWN = 1026,
  K_ALT_R = 1027, K_ALT_F = 1028, K_ALT_L = 1029, K_ALT_ENTER = 1030;

const KEY_SEQ: Record<string, number> = {
  '\x1b[A': K_UP, '\x1b[B': K_DOWN, '\x1b[C': K_RIGHT, '\x1b[D': K_LEFT, '\x1b[H': K_HOME, '\x1b[F': K_END,
  '\x1b[5~': K_PGUP, '\x1b[6~': K_PGDN, '\x1bOP': K_F1, '\x1bOS': K_F4, '\x1b[14~': K_F4, '\x1b[Z': K_BACKTAB, '\x1b[1~': K_HOME, '\x1b[4~': K_END,
  '\x1b[3~': K_DEL, '\x1b[15~': K_F5, '\x1br': K_ALT_R, '\x1bf': K_ALT_F, '\x1bl': K_ALT_L, // blessed M-r / M-f / M-l
  '\x1b\r': K_ALT_ENTER, // Alt+Enter: ESC CR from the web terminal (PL claims the key) and from a telnet client
  '\x1bOQ': K_F2, '\x1b[12~': K_F2, '\x1bOR': K_F3, '\x1b[13~': K_F3, '\x1b[17~': K_F6, '\x1b[18~': K_F7,
  // xterm shift forms (CSI 1;2X, the board's composed-key.ts) and rxvt's lower-case ones: the input selection (textbox.ts).
  '\x1b[1;2D': K_SLEFT, '\x1b[d': K_SLEFT, '\x1b[1;2C': K_SRIGHT, '\x1b[c': K_SRIGHT, '\x1b[1;2H': K_SHOME, '\x1b[1;2F': K_SEND,
  '\x1b[1;2A': K_SUP, '\x1b[a': K_SUP, '\x1b[1;2B': K_SDOWN, '\x1b[b': K_SDOWN,
};

/** Every mouse mode off: ?1003 any motion, ?1002 drag, ?1000 clicks, ?1006 SGR reports. */
export const MOUSE_OFF = '\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1006l';

export interface KeySink {
  /** A key code, or a plain byte (CR arrives as K_ENTER, DEL as 8). */
  key(k: number): void;
  /** An SGR mouse report ESC [ < b ; col ; row, final M or m included. */
  mouse(seq: string, press: boolean): void;
  /** An X10 or urxvt report: Cb with its 32 offset, 1-based col and row. */
  legacyMouse(cb: number, col: number, row: number, release: boolean): void;
  /** The byte after a lone Esc, back through the caller's whole input path (its charset decoding). */
  again(b: number): void;
}

/** The rest of a mouse report whose ESC came alone in the chunk before: SGR, X10, urxvt. */
const MOUSE_TAIL = /^\[(?:<\d+;\d+;\d+[Mm]|M[\s\S]{3}|\d+;\d+;\d+M)/;

export class KeyDecoder {
  private esc = '';
  /** The last chunk was a bare ESC, already delivered as the Esc key. */
  private loneEsc = false;

  constructor(private readonly sink: KeySink) {}

  /** An ESC sequence is open: its bytes must stay raw (X10 coordinates can be high bytes). */
  get open(): boolean { return this.esc !== ''; }

  /**
   * Chunk start: how many leading bytes to drop. A report split right after its ESC, with the ESC
   * alone in its chunk, already fired as the Esc key; its tail must not type.
   */
  begin(bytes: Buffer): number {
    if (!this.loneEsc) return 0;
    this.loneEsc = false;
    return MOUSE_TAIL.exec(bytes.toString('latin1'))?.[0].length ?? 0;
  }

  /**
   * Chunk end. A bare ESC that was the whole chunk is the Esc key (web terminals send it alone). One
   * ending a longer chunk starts a sequence the next chunk finishes: in a mouse-motion flood the read
   * boundary falls anywhere, and taking it as Esc typed the rest of the report (sysop, 2026-12-01).
   * shortcut: Esc typed in the same chunk after other keys waits for the next byte; add a timer if a client does that.
   */
  end(chunkLength: number): void {
    if (this.esc === '\x1b' && chunkLength === 1) { this.esc = ''; this.loneEsc = true; this.sink.key(K_ESC); }
  }

  /** One byte through the ESC machine. */
  byte(b: number): void {
    if (this.esc !== '') {
      // X10 mouse (\x1b[M Cb Cx Cy): old terminals answer without SGR even
      // after ?1006h; swallow the report as a click instead of typing it.
      if (this.esc[1] === '[' && this.esc[2] === 'M') {
        if (b === 0x1b) { this.esc = '\x1b'; return; }
        this.esc += String.fromCharCode(b);
        if (this.esc.length < 6) return;
        const [cb, cx, cy] = [...this.esc].map((c) => c.charCodeAt(0)).slice(-3);
        this.esc = '';
        this.sink.legacyMouse(cb, cx - 32, cy - 32, false);
        return;
      }
      // urxvt mouse (\x1b[Cb;Cx;Cy M|m): same treatment on the M terminator.
      if (b === 0x4d || b === 0x6d) {
        const m = /^\x1b\[(\d+);(\d+);(\d+)$/.exec(this.esc);
        if (m) {
          this.esc = '';
          this.sink.legacyMouse(Number(m[1]), Number(m[2]), Number(m[3]), b === 0x6d);
          return;
        }
      }
      this.esc += String.fromCharCode(b);
      if (this.esc.startsWith('\x1b[<')) { // SGR mouse report ESC [ < button ; col ; row M|m
        if (b === 0x4d || b === 0x6d) { const e = this.esc; this.esc = ''; this.sink.mouse(e, b === 0x4d); } else if (this.esc.length > 24) this.esc = '';
        return;
      }
      const k = KEY_SEQ[this.esc];
      // A urxvt mouse report (\x1b[Cb;Cx;Cy M) is longer than the key
      // sequences the drop below assumes; while it still parses as digits
      // and semicolons, wait for its M terminator instead of dropping it.
      if (k === undefined && /^\x1b\[\d+(;\d*){0,2}$/.test(this.esc) && this.esc.length <= 16) return;
      if (k !== undefined) { this.esc = ''; this.sink.key(k); } else if (this.esc.length >= 4 || (this.esc.length >= 2 && this.esc[1] !== '[' && this.esc[1] !== 'O')) {
        // shortcut: an unknown sequence is dropped whole; a lone Esc is seen only when the next byte is not '['.
        const lone = this.esc.length === 2 && this.esc[1] !== '[' && this.esc[1] !== 'O';
        this.esc = '';
        if (lone) { this.sink.key(K_ESC); this.sink.again(b); }
      }
      return;
    }
    if (b === 0x1b) { this.esc = '\x1b'; return; }
    this.sink.key(b === 0x0d ? K_ENTER : b === 0x7f ? 8 : b);
  }
}
