/**
 * The one Partyline shortcode table (sysop 2026-12-03, PLAMIGA parity matrix row 30): every client
 * renders `:name:` from it. The hub draws it into the door cell grid per caller charset (emojiFace);
 * the web and the native client read it from GET emoji?builtin=1 / emoji.txt?builtin=1.
 *
 * Seeded from the board door's ASCII table (LIVECHAT livechat_ui.c emoji_table) plus the GitHub
 * shortcodes the web client draws that have an ASCII face (web emoji.ts EMOTICONS and ALIASES).
 * unicode '' = no emoji for it; every client shows the ascii face.
 * cat: 0 Emotions, 1 Actions, 2 Symbols, 3 Special (livechat.c /emojis categories).
 */
export interface BuiltinEmoji { name: string; unicode: string; ascii: string; cat: number; keywords: string }

const row = (name: string, unicode: string, ascii: string, cat: number, keywords: string): BuiltinEmoji => ({ name, unicode, ascii, cat, keywords });

export const BUILTIN_EMOJI: readonly BuiltinEmoji[] = [
  // The board door's own codes, in its order (the /emojis listing order).
  row('smile', '\u{1F604}', ':-)', 0, 'happy, grin'), row('grin', '\u{1F601}', ':D', 0, 'big, smile, laugh'),
  row('joy', '\u{1F602}', 'XD', 0, 'laugh, lol'), row('wink', '\u{1F609}', ';-)', 0, 'flirt'),
  row('heart', '\u2764\uFE0F', '<3', 0, 'love'), row('sad', '\u{1F641}', ':-(', 0, 'unhappy, frown'),
  row('cry', '\u{1F622}', ":'-(", 0, 'tears, sob'), row('shock', '\u{1F62E}', ':O', 0, 'surprised, wow'),
  row('angry', '\u{1F620}', '>:-(', 0, 'mad, furious'), row('cool', '\u{1F60E}', 'B-)', 0, 'sunglasses, awesome'),
  row('tongue', '\u{1F61B}', ':P', 0, 'playful, silly'), row('kiss', '\u{1F618}', ':-*', 0, 'love, romance'),
  row('blush', '\u{1F60A}', ':-}', 0, 'shy, embarrassed'), row('confused', '\u{1F615}', ':-/', 0, 'unsure, puzzled'),
  row('neutral', '\u{1F610}', ':-|', 0, 'meh, okay'), row('surprised', '\u{1F62F}', ':o', 0, 'wow, shocked'),
  row('evil', '\u{1F608}', '>:-)', 0, 'devil, mischief'), row('angel', '\u{1F607}', 'O:-)', 0, 'innocent, halo'),
  row('tableflip', '', '(>_<)~~ |[__]|', 1, 'rage, flip, angry'), row('unflip', '', '|---| (-_-)', 1, 'calm, fix'),
  row('shrug', '\u{1F937}', '\\(o.O)/', 1, 'dunno, whatever'), row('fight', '\u2694\uFE0F', '(>_<)*', 1, 'battle, fite'),
  row('dance', '\u{1F483}', '\\(^o^)/', 1, 'party'), row('hug', '\u{1F917}', '(>^_^)<', 1, 'cuddle, embrace'),
  row('run', '\u{1F3C3}', '(>_>)===>', 1, 'flee, escape'), row('wave', '\u{1F44B}', '(^.^)/', 1, 'hello, bye'),
  row('facepalm', '\u{1F926}', '(>_<;)', 1, 'disappointed, sigh'), row('thumbsup', '\u{1F44D}', '(Y)', 2, 'yes, ok, good'),
  row('thumbsdown', '\u{1F44E}', '(N)', 2, 'no, bad'), row('fire', '\u{1F525}', '(*)', 2, 'hot, lit'),
  row('star', '\u2B50', '*', 2, 'favorite'), row('check', '\u2705', '[v]', 2, 'yes, done'),
  row('x', '\u274C', '[x]', 2, 'no, fail'), row('skull', '\u{1F480}', '8X', 2, 'death, pirate'),
  row('music', '\u{1F3B5}', '~o~', 2, 'song, note'), row('heart2', '\u{1F495}', '<3', 2, 'love, like'),
  row('diamond', '\u{1F48E}', '<>', 2, 'gem, shine'), row('arrow', '\u27A1\uFE0F', '->', 2, 'next, go'),
  row('warning', '\u26A0\uFE0F', '(!)', 2, 'caution, alert'), row('lightning', '\u26A1', '/!\\', 2, 'power, fast'),
  row('amiga', '', '[A]', 3, 'boing, retro, computer'), row('bbs', '', '[BBS]', 3, 'board, system'), row('door', '', '[=>]', 3, 'game, app'),
  // GitHub shortcodes the web draws that have an ASCII face, and the hub reaction keys (laugh, wow).
  row('slightly_smiling_face', '\u{1F642}', ':)', 0, 'smile'), row('smiley', '\u{1F603}', ':D', 0, 'happy'),
  row('laughing', '\u{1F606}', 'XD', 0, 'laugh'), row('laugh', '\u{1F606}', 'XD', 0, 'laughing'),
  row('slightly_frowning_face', '\u{1F641}', ':(', 0, 'sad'), row('stuck_out_tongue', '\u{1F61B}', ':P', 0, 'tongue'),
  row('open_mouth', '\u{1F62E}', ':O', 0, 'surprised'), row('wow', '\u{1F62E}', ':O', 0, 'surprised'),
  row('neutral_face', '\u{1F610}', ':|', 0, 'meh'), row('kissing_heart', '\u{1F618}', ':*', 0, 'kiss'),
  row('innocent', '\u{1F607}', 'O:)', 0, 'angel'), row('sunglasses', '\u{1F60E}', 'B-)', 0, 'cool'),
  row('broken_heart', '\u{1F494}', '</3', 2, 'heartbreak'), row('+1', '\u{1F44D}', '(Y)', 2, 'thumbsup, yes'),
  row('-1', '\u{1F44E}', '(N)', 2, 'thumbsdown, no'), row('heavy_check_mark', '\u2714\uFE0F', '[v]', 2, 'check, yes'),
  row('white_check_mark', '\u2705', '[v]', 2, 'check, done'), row('arrow_right', '\u27A1\uFE0F', '->', 2, 'arrow'),
  row('zap', '\u26A1', '/!\\', 2, 'lightning'), row('musical_note', '\u{1F3B5}', '~o~', 2, 'music'),
  row('two_hearts', '\u{1F495}', '<3', 2, 'love'), row('gem', '\u{1F48E}', '<>', 2, 'diamond'),
];

const byName = new Map(BUILTIN_EMOJI.map((e) => [e.name, e]));
export const builtinEmoji = (name: string): BuiltinEmoji | undefined => byName.get(name);

/** The glyph a UTF-8 terminal draws in one cell: one BMP code point without emoji presentation (VS16 dropped), else ''. */
export function narrowGlyph(unicode: string): string {
  const base = unicode.replace(/\uFE0F/g, '');
  return base.length === 1 && !/\p{Emoji_Presentation}/u.test(base) ? base : '';
}

/** What the cell grid draws for a code: a UTF-8 caller gets the one-cell glyph when there is one, else (and latin1 callers) the ascii face. */
export const emojiFace = (e: BuiltinEmoji, utf8: boolean): string => (utf8 && narrowGlyph(e.unicode)) || e.ascii;

/** GET emoji?builtin=1 rows: the same shape as the board's custom emoji, display = the Unicode column. */
export const builtinRows = (): { name: string; display: string; ascii: string; builtin: true }[] =>
  BUILTIN_EMOJI.map((e) => ({ name: e.name, display: e.unicode, ascii: e.ascii, builtin: true }));
