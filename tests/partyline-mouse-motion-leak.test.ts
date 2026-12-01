/**
 * Sysop 2026-12-01 (local telnet): moving the mouse over the terminal typed mouse-report text into
 * the Partyline chat input. Motion reports (SGR, X10, urxvt; ?1002 drag and ?1003 any-motion) must
 * never reach the input, however the board's TCP reads split them.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

const x10 = (cb: number, col: number, row: number): string => `\x1b[M${String.fromCharCode(32 + cb, 32 + col, 32 + row)}`;
/** A motion flood over the chat area: three reports of one kind, as a terminal sends them back to back. */
const FLOODS: Record<string, string> = {
  'SGR any-motion': '\x1b[<35;10;5M\x1b[<35;11;5M\x1b[<35;12;6M',
  'SGR drag': '\x1b[<32;10;5M\x1b[<32;11;5M\x1b[<32;12;6M',
  'X10 any-motion': x10(35, 10, 5) + x10(35, 11, 5) + x10(35, 12, 6),
  'X10 wide column (high byte)': x10(35, 120, 5) + x10(35, 121, 5) + x10(35, 122, 6),
  'urxvt any-motion': '\x1b[67;10;5M\x1b[67;11;5M\x1b[67;12;6M',
};

describe.each(['latin1', 'utf8'])('chat input ignores mouse motion reports (%s)', (charset) => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    const hello = { cols: 132, rows: 25, mouse: true, charset } as unknown as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    screen.render(true);
  });
  afterEach(() => { screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  for (const [name, flood] of Object.entries(FLOODS)) {
    it(`${name}: no report text reaches the input at any split point`, () => {
      // Split the second report at every byte: the first report ends the chunk before it, as in a flood.
      const first = flood.length / 3;
      for (let cut = first; cut <= first * 2; cut++) {
        screen.model.input = 'hi'; screen.model.inputCur = 2; screen.model.inputAnchor = -1;
        screen.input(Buffer.from(flood.slice(0, cut), 'latin1'));
        screen.input(Buffer.from(flood.slice(cut), 'latin1'));
        screen.render(true);
        expect([cut, screen.model.input]).toEqual([cut, 'hi']);
      }
    });
  }
});
