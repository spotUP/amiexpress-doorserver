/**
 * PL's video grid follows LIVECHAT: the stream menu's Focus switches to the speaker view on
 * that tile, Hide drops a tile until rejoin, Mute Audio drops that peer's audio:data,
 * View > Video Focus / Grid toggles speaker and grid, and the tiles draw in the render mode
 * (braille and halfblock as one-cell glyphs for UTF-8 callers).
 */
import path from 'path';
import { Cells } from '../src/partyline/ui/cells';
import { HubMedia } from '../src/partyline/media';
import { loadLivechat, VoiceVideo } from '../src/partyline/voice-video';

const LC_DIR = process.env.LIVECHAT_DOOR_DIR ?? '/Users/spot/Code/AmiExpress/amiexpress-web/board/Doors/livechat';
const lc = loadLivechat(LC_DIR);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const codec = lc && require(path.join(path.dirname(require.resolve('@amiexpress/bbs-door-sdk', { paths: [LC_DIR] })), 'media/ascii/video-codec.js')) as {
  encodeRichFrame(f: { dots: Uint8Array; colors: Uint8Array }, w: number, h: number): ArrayBuffer;
};
const frame = (): Buffer => Buffer.from(codec!.encodeRichFrame({ dots: new Uint8Array(16).fill(0xff), colors: new Uint8Array(16).fill(0x21) }, 4, 4));
const row = (c: Cells, r: number): string => Array.from({ length: c.cols }, (_, i) => String.fromCharCode(c.back[r * c.cols + i]! & 0xff)).join('');

(lc ? describe : describe.skip)('PL video stream menu and view modes', () => {
  it('grids two tiles, toggles and focuses the speaker view, hides a tile until rejoin', () => {
    const v = new VoiceVideo(lc, { userId: 'me', username: 'me' });
    v.seed('room1', [{ userId: 'ann', username: 'ann' }, { userId: 'bob', username: 'bob' }]);
    v.event('video:cells', { userId: 'ann', packet: frame() });
    v.event('video:cells', { userId: 'bob', packet: frame() });
    const c = new Cells(60, 20);
    v.paint(c, 0, 0, 60, 16, []);
    expect(v.viewMode).toBe('grid'); // video-layout.ts autoViewMode: two streams
    expect(row(c, 0)).toMatch(/ann.*bob/);
    expect(v.tileAt(0, 1)).toBe('ann');

    v.focus('bob'); // server.ts onFocusTile
    const f = new Cells(60, 20);
    v.paint(f, 0, 0, 60, 16, []);
    expect(v.viewMode).toBe('speaker');
    expect(row(f, 0)).toContain('bob');
    expect(row(f, 0)).not.toContain('ann');
    expect(v.toggleView()).toBe('grid');

    v.hide('ann');
    expect(v.event('video:cells', { userId: 'ann', packet: frame() })).toBe(false);
    v.seed('room1', [{ userId: 'ann', username: 'ann' }]); // rejoin restores
    expect(v.event('video:cells', { userId: 'ann', packet: frame() })).toBe(true);
  });

  it('draws braille and halfblock as one-cell glyphs', () => {
    const v = new VoiceVideo(lc, { userId: 'me', username: 'me' });
    v.seed('room1', [{ userId: 'ann', username: 'ann' }]);
    v.event('video:cells', { userId: 'ann', packet: frame() });
    const b = new Cells(20, 10);
    v.paint(b, 0, 0, 20, 8, [], 'braille');
    expect(b.present(false, 0, 0)).toContain('⣿');
    const h = new Cells(20, 10);
    v.paint(h, 0, 0, 20, 8, [], 'halfblock');
    const out = h.present(false, 0, 0);
    expect(out).toContain('▀');
    expect(out).not.toContain('⣿');
  });

  it('Mute Audio drops one peer, deafen drops all', () => {
    const m = new HubMedia({} as never);
    const pkt = (who: string): Buffer => Buffer.from(`audio:data\0${who}\0xyz`, 'latin1');
    m.mutedRemote.add('ann');
    expect(m.dropAudio(pkt('ann'))).toBe(true);
    expect(m.dropAudio(pkt('bob'))).toBe(false);
    expect(m.dropAudio(Buffer.from('video:cells\0ann\0', 'latin1'))).toBe(false);
    m.deaf = true;
    expect(m.dropAudio(pkt('bob'))).toBe(true);
  });
});
