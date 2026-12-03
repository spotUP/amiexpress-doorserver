/**
 * Search box syntax every Partyline client shares (moved from the web client, parity matrix row 32): free text plus
 * `from:user`, `in:room`, `has:image|file|link`, `before:YYYY-MM-DD` and `after:YYYY-MM-DD`. store.search applies it,
 * so the door, web and native clients pass the line as typed.
 */
export type HasKind = 'image' | 'file' | 'link';

export interface SearchQuery {
  text: string;
  from?: string;
  room?: string;
  has: HasKind[];
  /** Epoch seconds (UTC days): after is the first second after that day, before the day's start. */
  after?: number;
  before?: number;
}

const DAY = 86_400;

function day(s: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(t) ? undefined : t / 1000;
}

export function parseSearchQuery(input: string): SearchQuery {
  const q: SearchQuery = { text: '', has: [] };
  const words: string[] = [];
  for (const tok of input.trim().split(/\s+/)) {
    const m = /^(from|in|has|before|after):(.+)$/i.exec(tok);
    const val = m?.[2] ?? '';
    const key = m?.[1]?.toLowerCase();
    if (key === 'from') q.from = val.replace(/^@/, '');
    else if (key === 'in') q.room = val.replace(/^#/, '');
    else if (key === 'has' && ['image', 'file', 'link'].includes(val.toLowerCase())) q.has.push(val.toLowerCase() as HasKind);
    else if (key === 'before' && day(val) !== undefined) q.before = day(val);
    else if (key === 'after' && day(val) !== undefined) q.after = day(val)! + DAY;
    else if (tok !== '') words.push(tok);
  }
  q.text = words.join(' ');
  return q;
}

// shortcut: has: sniffs the message text; upgrade when a message row carries its file refs.
export const HAS: Record<HasKind, RegExp> = {
  link: /https?:\/\/\S+/i,
  image: /\.(png|jpe?g|gif|webp|svg)(\?\S*)?(\s|$)|data:image\//i,
  file: /\.(zip|lha|lzh|adf|pdf|txt|mod|iff|rar|7z|tar|gz)(\s|$)|\bfile_shared\b|\bshared (a )?file\b/i,
};
