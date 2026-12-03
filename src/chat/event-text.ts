/**
 * The one wording of Partyline room events (parity row 31). events.txt carries it as the
 * last column, so the TS door, web /chat and the native client print the same sentence
 * instead of keeping their own copies. '' = the event has no line of its own.
 */
import type { EventRec } from './events';

/** Events whose ref is the moderator who acted. */
export const MOD_EVENTS: ReadonlySet<string> = new Set(['kicked', 'banned', 'muted', 'unmuted']);

/** `who` is the event user's display label, `actor` the label of the user in `ref` (moderation). */
export function eventSentence(e: Pick<EventRec, 'type' | 'text'> & Partial<Pick<EventRec, 'ref' | 'user' | 'label'>>, who: string, actor: string): string {
  if (e.type === 'bbs') return bbsSentence(e.ref ?? '', e.user ?? '', e.label ?? '', e.text);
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

/**
 * A board's BBS activity line (`bbs` event: ref = type, label = node, text = urlencoded data), worded as
 * livechat.c take_bbs_event / screen.ts takeBbsEvent print it, without colour. Native pl_bbs_line prints the
 * same words with its tones. '' = no chat line (Guest, the admin feed's `command`, an empty notice).
 */
export function bbsSentence(type: string, user: string, node: string, data: string): string {
  if (user === 'Guest' || type === 'command') return '';
  const q = new URLSearchParams(data), get = (k: string): string => q.get(k) ?? '', head = `* ${user.slice(0, 40)}`;
  node = node.slice(0, 6);
  switch (type) {
    case 'user_login': return `${head} logged in from ${(get('location') || 'Unknown').slice(0, 120)} (Node ${node})`;
    case 'user_logout': {
      const d = parseInt(get('duration'), 10) || 0;
      return `${head} logged out${d !== 0 ? ` after ${Math.trunc(d / 60)}m ${d % 60}s` : ''} (Node ${node})`;
    }
    case 'upload': case 'download': {
      const up = type === 'upload', n = parseInt(get('fileSize'), 10) || 0, c = get('conferenceName').slice(0, 80);
      const t = Math.trunc((n * 10 + 512) / 1024), kb = n > 0 ? ` (${Math.trunc(t / 10)}.${t % 10}KB)` : '';
      return `${head} ${up ? 'uploaded' : 'downloaded'} ${get('fileName').slice(0, 100)}${kb}${c === '' ? '' : up ? ' to ' : ' from '}${c}`;
    }
    case 'system_notice': return get('message') === '' ? '' : `*** ${get('message').slice(0, 180)} ***`;
    case 'door_activity': return `${head} ${get('action') === 'entered' ? 'entered' : 'exited'} door ${get('doorName').slice(0, 120)}`;
    case 'custom_door_event': {
      const ev = get('eventType') || 'event', pb = (ev === 'score' || ev === 'score_submitted') && get('isPersonalBest') === 'true';
      return `[${(get('doorName') || 'Unknown').slice(0, 40)}] ${user.slice(0, 30)}${ev === 'match_result' ? ' ' : ': '}${(get('message') || 'No message').slice(0, 150)}${pb ? ' [NEW PB!]' : ''}`;
    }
    default: return `* Unknown event: ${type.slice(0, 20)}`;
  }
}
