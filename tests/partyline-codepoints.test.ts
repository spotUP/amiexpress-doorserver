/**
 * A code point above U+00FF typed into the hub chat screen echoes whole: the cell grid kept only the
 * low byte, so a UTF-8 caller's "e-acute, euro, U+263A" came back as e-acute, U+00AC and ':', and a
 * latin1 caller saw a stored euro as U+00AC.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

const TYPED = 'zqé€☺';

describe('hub screen keeps code points above latin1', () => {
  let fx: AchievementsFixture;
  const screens: HubScreen[] = [];
  const open = (charset: string): HubScreen => {
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, charset } as ScreenInfo['hello'];
    const s = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    screens.push(s);
    return s;
  };
  const bytes = (r: ReturnType<HubScreen['render']>): Buffer => (Buffer.isBuffer(r) ? r : Buffer.concat(r.filter((p) => p.type === 'D').map((p) => p.bytes)));
  beforeEach(() => { fx = makeAchievementsFixture(); });
  afterEach(() => { screens.splice(0).forEach((s) => s.close()); _stopChatSweepersForTests(); fx.cleanup(); });

  it('echoes e-acute, euro and U+263A to a UTF-8 caller as typed', () => {
    const s = open('utf8');
    s.render(true);
    s.input(Buffer.from(TYPED, 'utf8'));
    expect(s.model.input).toBe(TYPED);
    expect(bytes(s.render(true)).includes(Buffer.from(TYPED, 'utf8'))).toBe(true);
  });

  it('shows a latin1 caller a stored euro as ? and e-acute as its own byte', () => {
    const s = open('latin1');
    s.model.input = TYPED;
    s.model.inputCur = TYPED.length;
    const out = bytes(s.render(true));
    expect(out.includes(Buffer.from('zq\xe9??', 'latin1'))).toBe(true);
    expect(out.includes(0xac)).toBe(false);
  });
});
