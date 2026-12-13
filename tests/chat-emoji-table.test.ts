/** Matrix row 30: the one hub shortcode table (unicode + ascii) and how the cell grid draws it per caller charset. */
import request from 'supertest';
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { _stopChatSweepersForTests } from '../src/chat/sessions';
import { BUILTIN_EMOJI, emojiFace, narrowGlyph } from '../src/chat/emoji-table';
import { Model, textMarked, emojiBuiltin } from '../src/partyline/ui/model';

const plain = (s: string): string => s.replace(/[\x00-\x08]./g, '');

describe('hub shortcode table', () => {
  it('has one row per name, an ascii face on every row, only Latin-1 ascii', () => {
    const names = BUILTIN_EMOJI.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    for (const e of BUILTIN_EMOJI) expect(e.ascii).toMatch(/^[\x20-\x7e]+$/);
  });
  it('a UTF-8 caller gets the one-cell BMP glyph, else the ascii face; a latin1 caller always ascii', () => {
    const heart = BUILTIN_EMOJI.find((e) => e.name === 'heart')!, smile = BUILTIN_EMOJI.find((e) => e.name === 'smile')!;
    const star = BUILTIN_EMOJI.find((e) => e.name === 'star')!, flip = BUILTIN_EMOJI.find((e) => e.name === 'tableflip')!;
    expect(narrowGlyph(heart.unicode)).toBe('❤');
    expect(emojiFace(heart, true)).toBe('❤');
    expect(emojiFace(heart, false)).toBe('<3');
    expect(emojiFace(smile, true)).toBe(':-)'); // astral: two cells, so ascii
    expect(emojiFace(star, true)).toBe('*'); // emoji presentation: two cells
    expect(emojiFace(flip, true)).toBe('(>_<)~~ |[__]|');
  });
  it('the door model renders codes per charset, keeps unknown codes, knows the GitHub rows', () => {
    const m = new Model(80, 25);
    expect(plain(textMarked(m, 'hi :heart: :smile: :+1: :nope:'))).toBe('hi <3 :-) (Y) :nope:');
    m.utf8 = true;
    expect(plain(textMarked(m, 'hi :heart: :warning: :smile:'))).toBe('hi ❤ ⚠ :-)');
    expect(emojiBuiltin(':tableflip:')).toBe(true);
    expect(emojiBuiltin(':party:')).toBe(false);
  });
});

describe('GET emoji?builtin=1', () => {
  let fx: AchievementsFixture;
  beforeEach(() => { fx = makeAchievementsFixture(); });
  afterEach(() => { _stopChatSweepersForTests(); fx.cleanup(); });
  it('appends the table to the JSON and text lists; plain GET stays custom only', async () => {
    const sid = (await request(fx.app).post('/chat/v1/sessions').set('Authorization', fx.auth).send({ handle: 'bob', sysop: false })).body.sid as string;
    const get = (path: string) => request(fx.app).get(`/chat/v1${path}`).set('Authorization', fx.auth).set('X-Chat-Session', sid);
    expect((await get('/emoji')).body).toEqual([]);
    const rows = (await get('/emoji?builtin=1')).body as { name: string; display: string; ascii: string; builtin: boolean }[];
    expect(rows).toHaveLength(BUILTIN_EMOJI.length);
    expect(rows).toContainEqual({ name: 'tableflip', display: '', ascii: '(>_<)~~ |[__]|', builtin: true });
    const txt = (await get('/emoji.txt?builtin=1')).text;
    expect(txt).toContain('amiga||[A]');
    // :unflip: keeps its pipes: the ascii column is the tail field, not '!---! (-_-)'.
    expect(txt).toContain('unflip|||---| (-_-)\r\n');
    expect(txt).toContain('tableflip||(>_<)~~ |[__]|\r\n');
    expect((await get('/emoji.txt')).text).not.toContain('amiga|');
  });
});
