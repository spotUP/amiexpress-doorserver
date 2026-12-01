/**
 * PL draws LIVECHAT's call view: video:cells packets become a tile in the chat body
 * (video-grid.ts, coloured ASCII), the roster carries speaking marks (voice-roster.ts),
 * a bad packet is dropped, and an overlay box is never painted over.
 */
import path from 'path';
import { Cells } from '../src/partyline/ui/cells';
import { loadLivechat, VoiceVideo } from '../src/partyline/voice-video';

const LC_DIR = process.env.LIVECHAT_DOOR_DIR ?? '/Users/spot/Code/AmiExpress/amiexpress-web/board/Doors/livechat';
const lc = loadLivechat(LC_DIR);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const codec = lc && require(path.join(path.dirname(require.resolve('@amiexpress/bbs-door-sdk', { paths: [LC_DIR] })), 'media/ascii/video-codec.js')) as {
  encodeRichFrame(f: { dots: Uint8Array; colors: Uint8Array }, w: number, h: number): ArrayBuffer;
};

const row = (c: Cells, r: number): string => Array.from({ length: c.cols }, (_, i) => String.fromCharCode(c.back[r * c.cols + i]! & 0xff)).join('');

(lc ? describe : describe.skip)('PL voice video and roster', () => {
  it('paints a tile with its speaking mark, drops a bad packet, skips covers', () => {
    const v = new VoiceVideo(lc, { userId: 'me', username: 'me' });
    v.seed('room1', [{ userId: 'ann', username: 'ann' }]);
    expect(v.participants().map((p) => p.userId).sort()).toEqual(['ann', 'me']);

    const dots = new Uint8Array(16).fill(0xff), colors = new Uint8Array(16).fill(0x20);
    const packet = Buffer.from(codec!.encodeRichFrame({ dots, colors }, 4, 4));
    expect(v.event('video:cells', { userId: 'ann', username: 'ann', packet })).toBe(true);
    expect(v.event('video:cells', { userId: 'ann', packet: Buffer.from([1, 2, 3]) })).toBe(false);
    expect(v.event('audio-speaking-status', { userId: 'ann', isSpeaking: true })).toBe(true);
    expect(v.participants().find((p) => p.userId === 'ann')?.isSpeaking).toBe(true);

    const c = new Cells(40, 20);
    v.paint(c, 2, 0, 40, 16, [{ row: 4, col: 0, rows: 1, cols: 40 }]);
    expect(row(c, 2)).toContain('[*] ann');
    expect(row(c, 3)).toContain('@'); // all dots lit = the ramp's brightest step
    expect(row(c, 4).trim()).toBe(''); // under the cover
    expect((c.back[3 * 40 + row(c, 3).indexOf('@')]! >> 8) & 0xff).toBe(2); // fg = colors >> 4 (fitRichToTile centres the picture)

    expect(v.event('voice:video-toggle', { userId: 'ann', hasVideo: false })).toBe(true);
    const blank = new Cells(40, 20);
    v.paint(blank, 2, 0, 40, 16, []);
    expect(row(blank, 2).trim()).toBe(''); // the grid hides when nobody has video
  });
});
