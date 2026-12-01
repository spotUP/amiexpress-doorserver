/**
 * Row 3 of the PL local test: a shared picture is drawn under its announcement, as LIVECHAT does
 * (livechat.c pic_insert / pics_update for a kitty caller, the TS door's coloured ASCII cells otherwise).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { createRoom } from '../src/chat/store';
import type { EventRec } from '../src/chat/events';
import { openPreview } from '../src/chat/files';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import { renderParts } from '../src/partyline/session';
import type { ScreenInfo } from '../src/partyline/session';

jest.mock('../src/chat/files', () => ({ ...jest.requireActual('../src/chat/files'), openPreview: jest.fn() }));
const preview = openPreview as jest.MockedFunction<typeof openPreview>;

describe('hub screen: inline pictures under the shared-picture announcement', () => {
  let fx: AchievementsFixture;
  let dir: string;
  let screen: HubScreen | undefined;
  beforeEach(() => {
    fx = makeAchievementsFixture();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-pic-'));
    // A 4x2-cell preview: a PNG with an IHDR of 32x32 px, and the 4x2 rgb triplets (red row, blue row).
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(32, 16); png.writeUInt32BE(32, 20);
    fs.writeFileSync(path.join(dir, 'p.png'), png);
    fs.writeFileSync(path.join(dir, 'p.rgb'), Buffer.from([...Array(4).fill([255, 0, 0]).flat(), ...Array(4).fill([0, 0, 255]).flat()]));
    preview.mockImplementation((_db, _dir, _ctx, _id, fmt, cols, rows) => {
      expect(Number(cols)).toBeGreaterThan(0); expect(Number(rows)).toBeGreaterThan(0);
      return { path: path.join(dir, fmt === 'png' ? 'p.png' : 'p.rgb'), size: 0, cells: '4x2' } as ReturnType<typeof openPreview>;
    });
  });
  afterEach(() => { screen?.close(); _stopChatSweepersForTests(); fx.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });

  const share = (kitty: boolean, text = 'cat.png|33|image'): ReturnType<HubScreen['render']> => {
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: true, kitty } as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat, dir)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined, sound: () => undefined }) as HubScreen;
    const r = screen.tryRun(true, (db, ctx) => createRoom(db, ctx, { name: 'lobby' })) as unknown as { id?: string; room?: { id: string } };
    const roomId = r.id ?? r.room?.id ?? '';
    screen.joinRoom(roomId);
    screen.render(true);
    const e: EventRec = { seq: 1, type: 'file_shared', room_id: roomId, label: '', user: 'alice@b', ref: 'f1', at: Date.now(), text, reply_to: '', origin_board: '' };
    (screen as unknown as { event(e: EventRec): void }).event(e);
    return screen.render(false);
  };

  it('kitty caller: stores the picture and places it on the rows under the announcement', () => {
    const parts = renderParts(share(true));
    const d = parts.find((p) => p.type === 'D')?.bytes.toString('latin1') ?? '';
    const g = parts.find((p) => p.type === 'G')?.bytes.toString('latin1') ?? '';
    expect(d).toContain('shared a picture: cat.png');
    expect(g).toMatch(/\x1b_Ga=t[^\x1b]*i=1/);
    const place = /\x1b7\x1b\[(\d+);(\d+)H\x1b_Ga=p[^\x1b]*c=4,r=2/.exec(g);
    expect(place).not.toBeNull();
    // The picture rows are the newest lines, right under the announcement at the foot of the chat area.
    const announce = screen!.model.lines.findIndex((l) => l.text.includes('shared a picture'));
    expect(screen!.model.lines.slice(announce + 1).map((l) => l.kind)).toEqual([6, 6]);
  });

  it('non-kitty caller: the picture is coloured cells, no graphics part', () => {
    const out = share(false);
    expect(Buffer.isBuffer(out)).toBe(true);
    const d = (out as Buffer).toString('latin1');
    expect(d).toContain('shared a picture: cat.png');
    expect(d).toMatch(/\x1b\[(?:91|38;5;196)m::::/); // red row (cube 196 goes out as its ANSI twin 91)
    expect(d).toMatch(/\x1b\[38;5;21m\.\.\.\./); // blue row
  });

  // LIVE FAIL row 30: a .txt upload landed on the hub (kind text) but the door painted nothing.
  it('a non-picture file says who shared it, as the TS LIVECHAT door does', () => {
    const d = (share(false, 'notes.txt|20460|text') as Buffer).toString('latin1');
    expect(d).toContain('[alice@b shared a file: notes.txt]');
    expect(screen!.model.lines.some((l) => l.text === 'File: notes.txt')).toBe(true);
  });
});
