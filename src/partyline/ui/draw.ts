/**
 * Partyline hub engine: lc_draw ported 1:1 from amiexpress-web sdk/c/examples/livechat/livechat_ui.c.
 * The C keeps its draw state in statics; the hub runs many sessions in one process, so it lives in DrawState.
 * Overlays (help, view, search, settings, modal) live in overlays.ts. The slash menu is slash.ts. Not ported yet:
 * format picker, theme and the pen picker. The /draw canvas is canvas.ts.
 */
import { Cells, Hits, DEFAULT, BOLD, BG_DEFAULT, REVERSE, menuWidth, wrap } from './cells';
import { cover, drawOverlays, OverlayState, Rect } from './overlays';
import { CMD_HELP, drawSlash } from './slash';
import { atGhostTail } from './at-complete';
import { Model, Line, Side, inputCol, inputMarked, inputVisible, lineMarked, mentionsSelf, typingMarked, SIDE_HEAD, SIDE_ROOM, SIDE_USER, FOCUS_INPUT, FOCUS_SIDEBAR, roomTag, HOVER_REACTS, reactDisplay } from './model';

export const HIT_NONE = 0, HIT_MENU = 1, HIT_DROPDOWN = 2, HIT_SIDEBAR = 3, HIT_CHAT = 4, HIT_INPUT = 5,
  HIT_STATUS = 6, HIT_POPUP = 7, HIT_SCROLLBAR = 12; // the C lc_hit numbers
/** The message action strip on the hovered or picked chat row (sysop 2026-12-02: one-message actions inline, not in menus):
 *  the HOVER_REACTS reactions, + (another emoji, the picker), Reply, More (the message's context menu). */
export const HIT_REACT = 60, STRIP_PICK = HOVER_REACTS.length, STRIP_REPLY = STRIP_PICK + 1, STRIP_MORE = STRIP_PICK + 2;
/** The same strip on a hovered or picked sidebar user row (sysop 2026-12-02: "the user list in the sidebar should have
 *  inline actions too"): the user-menu rows that fit, then More (the rest of the user menu). */
export const HIT_USTRIP = 61;
/** A user-menu row as a strip button. */
export function stripLabel(row: string): string { return row === 'Send Message' ? 'Msg' : row === 'View Profile' ? 'Profile' : row.replace(/ User$/, ''); }
/** The leading `rows` that fit a sidebar of `inner` columns, More included when any row is left over, keeping 10
 *  columns of the user row (marker, status and four name characters) visible. */
export function userStripFit(rows: readonly string[], more: boolean, inner: number): string[] {
  for (let n = rows.length; n > 0; n--) {
    const w = rows.slice(0, n).reduce((a, r) => a + stripLabel(r).length + 2, 0) + (n < rows.length || more ? 6 : 0);
    if (w <= inner - 10) return rows.slice(0, n);
  }
  return [];
}
const WRAP_MAX = 24, CHAT_ROWS_MAX = 64;
/**
 * LIVECHAT ui/menu-bar.ts: five menus (Chat, Users, Message, Media, View) whose labels fill exactly 40 columns, at the
 * SDK MenuBar spacing (` label ` plus one column). Sysop 2026-12-02 (not LIVECHAT): a sixth menu, Voice, holds every
 * call setting and shows only while the caller is in a voice/video call (menuCount). Each menu ends with its slash-command rows (COMMAND_MENU), built
 * from CMD_HELP, the Partyline command registry. A '---' row is a separator: the keys skip it, a click on it does nothing.
 */
export const MENU_TEXT = ' Chat   Users   Message   Media   View  ';
const MENU_TEXT_VOICE = MENU_TEXT + ' Voice  ';
/** LIVECHAT menu-bar.ts MASTHEAD_TITLE: the name at the right end of the menu bar. */
export const MASTHEAD_TITLE = 'PARTYLINE';
export const MENU_LABELS = ['Chat', 'Users', 'Message', 'Media', 'View', 'Voice'];
export const MENU_COL = [1, 8, 16, 26, 34, 41];
/** The menus the bar shows: Voice (the last) only in a call. */
export const menuCount = (inCall: boolean): number => (inCall ? MENU_LABELS.length : MENU_LABELS.length - 1);
/** LIVECHAT COMMAND_MENU: which menu a command sits in; a name not listed goes to Message. */
const COMMAND_MENU: Record<string, string> = {};
for (const [menu, names] of [
  ['Chat', 'create delete join leave topic rooms invite uninvite mode motd help quit'],
  // Sysop 2026-12-02: one-user actions are the sidebar user strip and its More list (HIT_USTRIP), not menu rows; the typed
  // commands stay. op and unban stay: no user row offers them (a banned user is not in the list).
  ['Users', 'who away back status nick op unban'],
  ['', 'whois ignore unignore ban kick mute unmute'],
  // Sysop 2026-12-02: one-message actions are the chat row's action strip (HIT_REACT), not menu rows; the typed commands stay.
  ['Media', 'emoji emojis customemoji draw files upload view'],
  ['', 'react unreact reactions thumbsup love reply thread edit deletemsg pin unpin'],
  ['View', 'settings sounds compact timestamps discord clear'],
  ['Voice', 'mic voice'],
  ['', 'deafen undeafen'], // in no menu: the one Deafen checkbox row runs whichever applies
  ['', 'events'], // Sysop 2026-12-02: the Settings dialog holds the event checkboxes, so no menu row; the typed /events stays
  ['', 'view'], // Sysop 2026-12-02: pictures show in the log, so no picture row; the typed /view stays
]) for (const n of names.split(' ')) COMMAND_MENU[n] = menu;
/** LIVECHAT commandLabel: the description's first sentence, a parenthesis dropped when too wide, then cut at a word. */
export function commandLabel(description: string): string {
  const W = 36;
  let text = description.split('. ')[0].replace(/\.$/, '');
  if (text.length > W) text = text.replace(/\s*\([^)]*\)/g, '');
  if (text.length <= W) return text;
  const cut = text.slice(0, text[W - 3] === ' ' ? W - 2 : W - 3);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : cut.length)}...`;
}
/** A command row's label to its command name: screen.ts menuAction runs it as LIVECHAT onCommand does. */
export const MENU_COMMAND = new Map<string, string>();
const commandRows = (menu: string, separator = true): string[] => {
  const rows = CMD_HELP.filter(([n]) => (COMMAND_MENU[n] ?? 'Message') === menu).map(([n, , desc]) => {
    const label = commandLabel(desc);
    MENU_COMMAND.set(label, n);
    return label;
  });
  return rows.length && separator ? ['---', ...rows] : rows;
};
/** The Voice menu's camera checkbox row (screen.ts menuChecked / menuAction). */
export const CAMERA_ROW = 'Camera (Web Browser Only)';
/** The voice panel's control rows (hit dr): each runs the Voice menu row of the same index through screen.ts menuAction. */
export const HIT_VOICE = 62;
export const VOICE_PANEL_ROWS = ['Mute Microphone', 'Deafen', CAMERA_ROW, 'Leave Call'] as const;
/** Status line, channel line, then one row per control. */
const VOICE_PANEL_H = 2 + VOICE_PANEL_ROWS.length;
/** A control's label for the panel's state, Discord style: the button names what a click does. */
export function voicePanelLabels(v: NonNullable<Model['voicePanel']>): string[] {
  return [v.muted ? 'Unmute' : 'Mute', v.deaf ? 'Undeafen' : 'Deafen', !v.web ? VOICE_PANEL_ROWS[2] : v.video ? 'Stop Camera' : 'Start Camera', 'Leave Call'];
}
// shortcut: c.menu does not scroll; the tallest menu (Chat, 21 rows) fits a 25-row screen, a shorter one cuts it.
export const MENU_ITEMS: ReadonlyArray<readonly string[]> = [
  ['Help (F1)', 'Channels / Users (F3)', 'Join Channel...', 'Leave Channel', ...commandRows('Chat'), '---', 'About', 'Keyboard Shortcuts', 'Quit (Ctrl+Q)'],
  commandRows('Users', false),
  ['Search (Ctrl+F)', 'Pins (F7)', 'Threads', ...commandRows('Message')],
  ['Emoji (F4)', 'Files (F6)', ...commandRows('Media')],
  ['Settings (Ctrl+S)', 'Theme', 'Toggle Sidebar (F2)', 'Responsive Layout (Alt+Enter)', 'Clear Chat', ...commandRows('View')],
  // Sysop 2026-12-02 "do it like discord": Mute, Deafen, Camera, Leave first. The camera is captured by the browser
  // (livechat-voice.ts TO_BROWSER video:start-stream), so a telnet caller has none and the row says so.
  [...VOICE_PANEL_ROWS, '---', 'Cycle Render Mode (r)', 'Video Focus / Grid', ...commandRows('Voice')],
];
/** LIVECHAT menu-bar.ts onChatView: only the board's web /chat page (hello chatonly=1 conn=web) has a Modern / Retro view to switch to. */
const VIEW_WITH_CHAT_VIEWS = ((v) => [...v.slice(0, 4), 'Modern Chat View', 'Retro Chat View', ...v.slice(4)])(MENU_ITEMS[4]);
/** Menu i's rows for this caller: MENU_ITEMS, plus the chat-view rows under View on /chat. */
export const menuItems = (i: number, chatView: boolean): readonly string[] => (i === 4 && chatView ? VIEW_WITH_CHAT_VIEWS : MENU_ITEMS[i]);
/** Sysop 2026-12-02: an on/off row reads "[X] Sidebar (F2)" / "[ ] Deafen"; "Toggle " drops, the key hint stays. */
export function checkRow(label: string, on: boolean): string {
  const t = label.replace(/^Toggle /, '');
  return `[${on ? 'X' : ' '}] ${t[0].toUpperCase()}${t.slice(1)}`;
}

export class DrawState {
  hits = new Hits();
  /** lc_covers: the boxes the overlays painted this frame (picture placement skips them). */
  covers: Rect[] = [];
  chatBody = 0; chatLeft = 0; chatRows = 0; chatWidth = 0;
  chatRowLine = new Int16Array(CHAT_ROWS_MAX).fill(-1);
  /** The action strip's message (m.lines index, -1 none) and each button's first column in the strip. */
  stripLine = -1; stripAt: number[] = [];
  /** The user strip's sidebar row (m.side index, -1 none) and each button's first column. */
  ustripSide = -1; ustripAt: number[] = [];
  barBody = 0; barRows = 0; barThumb = 0; barSpan = 0;
  /** The input's first shown character and box width (a click or drag maps a column to a character). */
  inputFrom = 0; inputW = 0;
  rewraps = 0;
  /** lc_scroll_at: the scroll (rows from the bottom) that puts the thumb under a pointer row; -1 with no scrollbar. */
  scrollAt(row: number): number {
    if (this.barRows <= 0) return -1;
    const track = this.barRows - this.barThumb;
    const pos = Math.max(0, Math.min(track, row - this.barBody - Math.trunc(this.barThumb / 2)));
    return track > 0 ? this.barSpan - Math.trunc((pos * this.barSpan + track - 1) / track) : 0;
  }
  /** Lines actually rewrapped (the per-line cache misses). */
  lineWraps = 0;
  private perLine = new WeakMap<Line, { t: string; n: number }>();
  private lineRows: number[] = [];
  private cacheGen = -1; private cacheN = -1; private cacheWidth = 0; private cacheStamps = false;
  /** draw_chat's wrap cache: pass 1 only when a line, the width or the stamps changed. */
  rows(m: Model, width: number, stamps: boolean): number[] {
    if (this.cacheGen !== m.linesGen || this.cacheN !== m.lines.length || this.cacheWidth !== width || this.cacheStamps !== stamps) {
      if (this.cacheWidth !== width) this.perLine = new WeakMap();
      // Per-line cache: rewrap only lines whose marked text changed (a new message, an edit, a reaction).
      this.lineRows = m.lines.map((l) => {
        const t = lineMarked(m, l, stamps, width), hit = this.perLine.get(l);
        if (hit && hit.t === t) return hit.n;
        const n = wrap(t, width, WRAP_MAX).length;
        this.perLine.set(l, { t, n });
        this.lineWraps++;
        return n;
      });
      this.cacheGen = m.linesGen; this.cacheN = m.lines.length; this.cacheWidth = width; this.cacheStamps = stamps;
      this.rewraps++;
    }
    return this.lineRows;
  }
}

/** SDK theme/chrome.ts railStream: a seeded ring of rail runs and gaps, read from `offset`. */
export function railStream(rail: string, width: number, offset = 0, seed = 1): string {
  if (!rail || width <= 0) return '';
  let state = (seed >>> 0) || 1;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 0x100000000; };
  const ringLength = Math.max(width * 2, 64);
  let ring = '';
  while (ring.length < ringLength) {
    const runMarks = 2 + Math.floor(next() * 7);
    const gap = 1 + Math.floor(next() * 3);
    ring += rail.repeat(runMarks) + ' '.repeat(gap);
  }
  const start = ((offset % ring.length) + ring.length) % ring.length;
  return (ring + ring).slice(start, start + width);
}

/** SDK attachMasthead timing: six barGrowFrames at 60 ms, then the stream slides one column per 50 ms tick. */
export const MASTHEAD_GROW_FRAMES = 6, MASTHEAD_GROW_MS = 60, MASTHEAD_SLIDE_MS = 50;

/** The rail run of the masthead `ms` milliseconds after it first showed (LIVECHAT seed nodeId * 7 + 3). */
export function mastheadRun(width: number, ms: number, node: number): string {
  const grow = MASTHEAD_GROW_FRAMES * MASTHEAD_GROW_MS;
  if (ms < grow) return '/'.repeat(Math.round((width * (Math.floor(ms / MASTHEAD_GROW_MS) + 1)) / MASTHEAD_GROW_FRAMES)).padEnd(width);
  return railStream('/', width, Math.floor((ms - grow) / MASTHEAD_SLIDE_MS), node * 7 + 3).padEnd(width);
}

/** True when the menubar has room for the masthead (LIVECHAT menu-bar.ts: MASTHEAD_TITLE plus six columns of rail). */
export function mastheadFits(cols: number, inCall = false): boolean { return cols - menuText(inCall).length >= MASTHEAD_TITLE.length + 6; }
const menuText = (inCall: boolean): string => (inCall ? MENU_TEXT_VOICE : MENU_TEXT);

function drawMenubar(c: Cells, m: Model): void {
  const p = m.pal, w = c.cols;
  c.bar(0, 0, w, menuText(m.inCall), p.barInk, p.accent, 0);
  // LIVECHAT menu-bar.ts: the masthead runs from menusEndColumn() (the menus' 40 columns) and shows only when it
  // fits; the SDK door-chrome animation draws `${rail(run)} ${ink(title)}` in room - 1 columns.
  const start = menuText(m.inCall).length;
  if (!mastheadFits(w, m.inCall)) return;
  // mastheadOnBar: rail and title both take snapToReadable(ground, accent), the bar's own ink.
  c.pen(p.barInk, p.accent, 0);
  c.text(0, start, mastheadRun(w - 11 - start, m.mastMs, m.node) + ' ' + MASTHEAD_TITLE + ' ', w - start);
}

function drawSideItem(c: Cells, m: Model, it: Side, row: number, col: number, width: number, sel: boolean): void {
  const mark = sel ? '> ' : '  ', p = m.pal;
  let buf: string;
  if (it.kind === SIDE_HEAD) buf = '  \x01\xCC\x02' + it.label.slice(0, 38);
  else if (it.kind === SIDE_ROOM)
    buf = mark + '\x01' + String.fromCharCode(it.joined ? p.ink : it.unread > 0 ? p.ok : p.dim) + (it.open ? 'v' : '>') + ' '
      + (it.voice ? '[V]' : it.art ? '[A]' : '#') + ' ' + it.label.slice(0, 36) + (it.unread ? ` (${it.unread})` : '');
  else if (it.kind === SIDE_USER)
    buf = mark + '  \x01' + String.fromCharCode(it.status === 0 ? 2 : 1) + 'O\x04 ' + (it.status === 2 ? '\x01' + String.fromCharCode(p.dim) : '')
      + (it.note !== '' ? it.label.slice(0, 20) + ': ' + it.note.slice(0, 14) : it.label.slice(0, 38));
  else buf = mark + '@ ' + it.label;
  c.pen(p.ink, DEFAULT, 0);
  c.marked(row, col, buf, 0, 128, width);
}

/** One sidebar box: m.side rows from..to-1 (the channel column, or the user column on the right). */
function drawSidebar(c: Cells, m: Model, top: number, h: number, left: number, w: number, from: number, to: number, title: string, reserve = 0): void {
  const p = m.pal;
  c.pen(p.ink, DEFAULT, 0);
  c.fill(top + 1, left + 1, h - 2, w - 2, 0x20);
  c.box(top, left, h, w, m.focus === FOCUS_SIDEBAR ? p.borderFocus : p.accent, title, p.accent);
  for (let i = from; i < to && i - from < h - 2 - reserve; i++) drawSideItem(c, m, m.side[i], top + 1 + i - from, left + 1, w - 2, i === m.sideSel);
}

/** One log row on a bar: barInk on bg. `flat` also drops reverse, so an inline @name spot does not punch a hole in the bar. */
function tintRow(c: Cells, m: Model, row: number, col: number, width: number, bg = m.pal.accent, flat = false): void {
  for (let k = 0; k < width; k++) {
    const i = row * c.cols + col + k, v = c.back[i];
    const flags = (v >>> 24) & ~(BG_DEFAULT | BOLD | (flat ? REVERSE : 0));
    c.back[i] = ((v & 0xff) | (m.pal.barInk << 8) | (bg << 16) | (flags << 24)) >>> 0;
  }
}

function drawChat(c: Cells, m: Model, d: DrawState, top: number, h: number, left: number, w: number): void {
  const p = m.pal, stamps = m.timestamps, picked = m.pickIndex();
  let rows = h - 3, used = 0, total = 0, at = 0, pickAt = 0, body: number;
  const width = w - 4;
  c.pen(p.ink, DEFAULT, 0);
  c.box(top, left, h, w, picked >= 0 ? p.borderFocus : p.accent, m.paneLabel !== '' ? m.paneLabel : 'No channel', p.ink);
  if (c.cols > 40) {
    c.bar(top + 1, left + 1, w - 5, ' Chat', p.grey, p.labelBg, 0);
    c.bar(top + 1, left + w - 4, 3, '', p.labelTail, p.labelBg, 0);
    body = top + 2;
  } else { body = top + 1; rows++; }
  d.chatRows = 0;
  if (rows < 1 || width < 1) { c.fill(body, left + 1, top + h - 1 - body, w - 2, 0x20); return; }
  d.chatBody = body; d.chatLeft = left + 1; d.chatRows = Math.min(rows, CHAT_ROWS_MAX); d.chatWidth = width;
  d.hits.add(HIT_CHAT, body, left + 1, rows, w - 2);
  d.chatRowLine.fill(-1);
  const lineRows = d.rows(m, width, stamps);
  for (let i = 0; i < m.lines.length; i++) { if (i === picked) pickAt = total; total += lineRows[i]; }
  const typing = m.typing.map((t) => typingMarked(m, t));
  for (const s of typing) total += wrap(s, width, WRAP_MAX).length;
  let first = picked >= 0 ? pickAt + Math.trunc(lineRows[picked] / 2) - Math.trunc(rows / 2) : total - m.scroll - rows;
  if (first > total - rows) first = total - rows;
  if (first < 0) first = 0;
  c.pen(p.ink, DEFAULT, 0);
  const paint = (s: string, line: number): void => {
    const named = line >= 0 && line !== picked && mentionsSelf(m, m.lines[line]);
    for (const [from, to] of wrap(s, width, WRAP_MAX)) {
      const r = at - first;
      at++;
      if (r < 0 || r >= rows) continue;
      if (line >= 0 && r < CHAT_ROWS_MAX) d.chatRowLine[r] = line;
      const cols = c.marked(body + r, left + 1, s, from, to, width);
      c.fill(body + r, left + 1 + cols, 1, w - 2 - cols, 0x20);
      used = r + 1;
      if (line >= 0 && line === picked) tintRow(c, m, body + r, left + 1, width);
      else if (named) tintRow(c, m, body + r, left + 1, width, m.pal.warn, true);
    }
  };
  for (let i = 0; i < m.lines.length && at < first + rows; i++) {
    if (at + lineRows[i] <= first) { at += lineRows[i]; continue; }
    paint(lineMarked(m, m.lines[i], stamps, width), i);
  }
  for (let i = 0; i < typing.length && at < first + rows; i++) paint(typing[i], -1);
  // Sysop 2026-12-02: the hovered (mouse) or picked (Up key) message shows its action strip at the row's right end (Discord-like).
  const si = picked >= 0 ? picked : m.menu < 0 && !m.popup ? m.hover : -1, sl = m.lines[si];
  const hr = sl && sl.number > 0 ? d.chatRowLine.indexOf(si) : -1;
  const labels = [...HOVER_REACTS.map(reactDisplay), '+', 'Reply', 'More'].map((g) => ` ${g} `);
  const sw = labels.join('').length;
  d.stripLine = -1;
  if (hr >= 0 && hr < rows && width >= sw + 20) {
    const col = left + 1 + width - sw;
    actionStrip(c, m, body + hr, col, labels);
    d.hits.add(HIT_REACT, body + hr, col, 1, sw);
    d.stripLine = si;
    d.stripAt = labels.map((_, i) => labels.slice(0, i).join('').length);
  }
  c.fill(body + used, left + 1, rows - used, w - 2, 0x20);
  if (total > rows) {
    const thumb = Math.max(1, Math.trunc(rows * rows / total)), pos = Math.trunc(first * (rows - thumb) / (total - rows));
    c.pen(p.scrollTrack, p.scrollTrack, 0);
    c.fill(body, left + w - 3, pos, 1, 0x20);
    c.fill(body + pos + thumb, left + w - 3, rows - pos - thumb, 1, 0x20);
    c.pen(p.scrollThumb, p.scrollThumb, 0);
    c.fill(body + pos, left + w - 3, thumb, 1, 0x20);
    c.pen(p.ink, DEFAULT, 0);
    d.barBody = body; d.barRows = rows; d.barThumb = thumb; d.barSpan = total - rows;
    d.hits.add(HIT_SCROLLBAR, body, left + w - 3, rows, 1);
  }
}

/** The hover action strips (message row, sidebar user row): bold ink on the default background (SGR 49), never a
 *  painted bar; sysop 2026-12-02: "they should be transparent so they can be overlayed on bgs". */
function actionStrip(c: Cells, m: Model, row: number, col: number, labels: readonly string[]): void {
  const t = labels.join('');
  c.bar(row, col, t.length, t, m.pal.ink, DEFAULT, 1);
}

/** draw_input: the message box, its selection, the emoji button. Returns the caret cell. */
function drawInput(c: Cells, m: Model, d: DrawState): { cr: number; cc: number } {
  const p = m.pal, W = c.cols, row = c.rows - 4;
  // textbox.ts preview: markup is zero-width, so every column below is a visible-unit index, not a raw offset.
  const vis = inputVisible(m.input), col = (pos: number): number => inputCol(m.input, pos), cur = col(m.inputCur);
  const iw = W - 6 >= 24 ? W - 6 : W, room = iw - 3, from = cur > room ? cur - room : 0, faces = (a: number, b: number): string => vis.slice(a, b).map((u) => u.face).join('');
  d.inputFrom = from; d.inputW = iw;
  c.pen(p.ink, DEFAULT, 0);
  c.fill(row + 1, 1, 1, iw - 2, 0x20);
  c.box(row, 0, 3, iw, m.focus === FOCUS_INPUT ? p.borderFocus : p.accent,
    m.pick !== '' ? '[PICK MESSAGE: Up/Down, Enter, Esc]' : m.editing ? '[EDITING]' : 'Message', p.ink);
  c.marked(row + 1, 1, inputMarked(m, m.input, from, room), 0, 0x7fffffff, room);
  if (m.inputAnchor >= 0 && m.inputAnchor !== m.inputCur) {
    const a = Math.max(Math.min(col(m.inputAnchor), cur), from), b = Math.min(Math.max(col(m.inputAnchor), cur), from + room);
    if (b > a) { c.pen(p.barInk, p.ink, 0); c.text(row + 1, 1 + a - from, faces(a, b), b - a); c.pen(p.ink, DEFAULT, 0); }
  }
  if (m.focus === FOCUS_INPUT && m.inputCur === m.input.length && m.input[0] !== '/' && vis.length - from < room) {
    // LIVECHAT atGhostTail: the rest of the first @name match, dim after the cursor; Tab takes it.
    const ghost = atGhostTail(m.input, m.atNames);
    if (ghost !== '') { c.pen(p.grey, DEFAULT, 0); c.text(row + 1, 1 + vis.length - from, ghost, room - (vis.length - from)); c.pen(p.ink, DEFAULT, 0); }
  }
  if (iw < W) c.button(row, iw, 6, ':D', p.grey, p.activity);
  return { cr: row + 1, cc: 1 + cur - from };
}

/** lc_draw: menubar, sidebar, chat pane, input, status bar, open menu, then the overlays in the C order. */
/** check(row): an on/off row's live state, undefined for a plain row (the screen reads it from its own state). */
export function draw(c: Cells, m: Model, d: DrawState, o?: OverlayState, check?: (row: string) => boolean | undefined): { cr: number; cc: number } {
  const p = m.pal, W = c.cols, H = c.rows, { side, chat, users } = m.panes();
  d.hits.reset();
  d.covers.length = 0;
  d.barRows = 0;
  drawMenubar(c, m);
  for (let i = 0; i < menuCount(m.inCall); i++) d.hits.add(HIT_MENU, 0, MENU_COL[i], 1, MENU_LABELS[i].length);
  d.hits.add(HIT_STATUS, H - 1, 0, 1, W);
  d.hits.add(HIT_INPUT, H - 4, 0, 3, W);
  const split = users ? m.sideSplit : m.side.length;
  // The voice panel takes the left box's last rows when the channel list keeps at least three.
  const vp = side && m.voicePanel && side.h - 2 - VOICE_PANEL_H >= 3 ? m.voicePanel : null, reserve = vp ? VOICE_PANEL_H : 0;
  if (side) { drawSidebar(c, m, side.top, side.h, side.left, side.w, 0, split, users ? 'Channels' : 'Sidebar', reserve); d.hits.add(HIT_SIDEBAR, side.top + 1, side.left + 1, side.h - 2 - reserve, side.w - 2); }
  if (side && vp) {
    const top = side.top + side.h - 1 - VOICE_PANEL_H, left = side.left + 1, w = side.w - 2;
    c.pen(p.accent, DEFAULT, 1); c.text(top, left, 'Voice Connected', w);
    c.pen(p.grey, DEFAULT, 0); c.text(top + 1, left, roomTag(vp.room, w), w);
    voicePanelLabels(vp).forEach((l, i) => { c.pen(i === 2 && !vp.web ? p.grey : p.ink, DEFAULT, 0); c.text(top + 2 + i, left, `[${l}]`, w); });
    c.pen(p.ink, DEFAULT, 0);
    d.hits.add(HIT_VOICE, top + 2, left, VOICE_PANEL_ROWS.length, w);
  }
  if (users) { drawSidebar(c, m, users.top, users.h, users.left, users.w, split, m.side.length, 'Users'); d.hits.add(HIT_SIDEBAR, users.top + 1, users.left + 1, users.h - 2, users.w - 2, split); }
  d.ustripSide = -1;
  const us = m.userStrip, sp = users && us && us.side >= split ? users : side, at = us && sp === users ? us.side - split : us?.side ?? 0;
  if (sp && us && at < sp.h - 2 && (us.items.length > 0 || us.more)) {
    const labels = [...us.items.map(stripLabel), ...(us.more ? ['More'] : [])].map((g) => ` ${g} `), sw = labels.join('').length;
    const row = sp.top + 1 + at, col = sp.left + sp.w - 1 - sw;
    actionStrip(c, m, row, col, labels);
    d.hits.add(HIT_USTRIP, row, col, 1, sw);
    d.ustripSide = us.side;
    d.ustripAt = labels.map((_, i) => labels.slice(0, i).join('').length);
  }
  if (chat) drawChat(c, m, d, chat.top, chat.h, chat.left, chat.w);
  else d.chatRows = 0;
  const caret = drawInput(c, m, d);
  c.bar(H - 1, 0, W, `@${m.handle.slice(0, 30)} | Node ${m.node} | ${roomTag(m.room, 40)} | [L] [*] | ${m.noFunctionKeys ? '/help /emoji' : 'F1:Help F4:Emoji'}`, p.ink, DEFAULT, 0);
  if (m.menu >= 0) {
    c.pen(p.ink, DEFAULT, 0);
    const items = menuItems(m.menu, m.chatView);
    const rows = items.map((r) => { const on = check?.(r); return on === undefined ? r : checkRow(r, on); });
    const mw = c.menu(1, MENU_COL[m.menu] - 1, rows, m.menuSel, p.accent, p.ink, p.accent);
    d.hits.add(HIT_DROPDOWN, 2, MENU_COL[m.menu], items.length, mw - 2);
    cover(d, 1, MENU_COL[m.menu] - 1, items.length + 2, mw);
  }
  if (m.popup) { // LIVECHAT showContextMenu: clamped on screen like scm's mx/my
    const pu = m.popup, wd = menuWidth(pu.items, pu.title ?? null);
    const top = Math.max(0, Math.min(pu.row, H - pu.items.length - 2)), left = Math.max(0, Math.min(pu.col, W - wd));
    c.pen(p.ink, DEFAULT, 0);
    const pw = c.menu(top, left, pu.items, pu.sel, p.accent, p.ink, p.accent, pu.title ?? null);
    d.hits.add(HIT_POPUP, top + 1, left + 1, pu.items.length, pw - 2);
    cover(d, top, left, pu.items.length + 2, pw);
  }
  if (o) { drawSlash(c, m, d, o); drawOverlays(c, m, d, o, caret); }
  return caret;
}
