/**
 * The one wording of Partyline room events (parity row 31). events.txt carries it as the
 * last column, so the TS door, web /chat and the native client print the same sentence
 * instead of keeping their own copies. '' = the event has no line of its own.
 */
import type { EventRec } from './events';

/** Events whose ref is the moderator who acted. */
export const MOD_EVENTS: ReadonlySet<string> = new Set(['kicked', 'banned', 'muted', 'unmuted']);

/** `who` is the event user's display label, `actor` the label of the user in `ref` (moderation). */
export function eventSentence(e: Pick<EventRec, 'type' | 'text'>, who: string, actor: string): string {
  const reason = e.text ? `: ${e.text}` : '';
  switch (e.type) {
    case 'joined': return `${who} joined the room`;
    case 'left': return `${who} left the room`;
    case 'kicked': return `${who} was kicked by ${actor}${reason}`;
    case 'banned': return `${who} was banned by ${actor}${reason}`;
    case 'muted': return `${who} was muted by ${actor}${reason}`;
    case 'unmuted': return `${who} was unmuted by ${actor}`;
    case 'topic': return `${who} set the topic: ${e.text}`;
    case 'room_renamed': return `${who} renamed the room to ${e.text}`;
    case 'room_motd': return e.text ? `${who} set the room MOTD: ${e.text}` : `${who} cleared the room MOTD`;
    case 'motd': return e.text ? `[MOTD] ${e.text}` : '';
    default: return '';
  }
}
