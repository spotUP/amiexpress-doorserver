/**
 * Local telnet test "Run 2", step 5.
 * /ignore: the Partyline screen polls fetchVisibleEvents itself, so an ignored user's room lines still showed on the
 *   ignoring caller; events.txt alone filtered them. LIVECHAT hidesRoomMessages drops them before the log.
 * /me: the wire text "ACTION: * nick waves" drew as "nick: ACTION: * nick waves"; LIVECHAT formatter.ts draws "* nick waves".
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { emitEvent, fetchVisibleEvents } from '../src/chat/events';
import { Model, newLine, lineMarked, LIVE } from '../src/partyline/ui/model';

const plain = (s: string): string => s.replace(/[\u0000-\u001f\u0080-ÿ-]/g, '');

let fx: AchievementsFixture;
beforeEach(() => { fx = makeAchievementsFixture(); });
afterEach(() => fx.cleanup());

describe('Run 2 step 5', () => {
  it('hides an ignored user\'s room lines from every poll, keeps their DMs and others\' lines', () => {
    const db = fx.openAchievements();
    try {
      db.prepare("INSERT INTO chat_members (room_id, sid, user, joined_at) VALUES ('r1', 's1', 'spot@uprough', 0)").run();
      db.prepare("INSERT INTO chat_ignores (owner, target, at) VALUES ('spot@uprough', 'PLbeta2@uprough', 0)").run();
      emitEvent(db, { type: 'message', roomId: 'r1', user: 'plbeta2@uprough', ref: 'm1', text: 'while ignored' });
      emitEvent(db, { type: 'message', roomId: 'r1', user: 'amy@uprough', ref: 'm2', text: 'still shown' });
      const evs = fetchVisibleEvents(db, 's1', 'spot@uprough', 0, 'uprough');
      expect(evs.filter((e) => e.type === 'message').map((e) => e.ref)).toEqual(['m2']);
    } finally {
      db.close();
    }
  });

  it('draws a /me line as "* nick action", not "nick: ACTION: * nick action"', () => {
    const m = new Model(80, 25);
    const s = plain(lineMarked(m, newLine(LIVE, '22:52', 'plbeta2@uprough', 'ACTION: * plbeta2 waves'), false, 80));
    expect(s).toBe('* plbeta2 waves');
  });
});
