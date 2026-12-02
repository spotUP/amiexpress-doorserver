/**
 * PL release gaps G2/G3 (todos row 2796), copied from LIVECHAT:
 * G2 features/input-history.ts: Up on an empty input recalls my last post for editing ([EDITING]); Enter edits that
 *    message in place; Up again leaves the edit with the line empty and starts message pick (server.ts picker Up).
 * G3 server.ts commandSuggestions Esc: "/j" then Esc only hides the "/" menu; nothing is posted, and Esc in the
 *    /j channel list closes it without posting.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import type { AchievementsFixture } from './achievements/helpers';
import { withAchievementsDb } from '../src/achievements/db';
import { loadChatConfig } from '../src/chat/config';
import { createSession, _stopChatSweepersForTests } from '../src/chat/sessions';
import * as store from '../src/chat/store';
import { chatScreen } from '../src/partyline/ui/screen';
import type { HubScreen } from '../src/partyline/ui/screen';
import type { ScreenInfo } from '../src/partyline/session';

describe('hub screen: Up edits my last post, /j Esc posts nothing', () => {
  let fx: AchievementsFixture;
  let screen: HubScreen;
  beforeEach(() => {
    fx = makeAchievementsFixture();
    const chat = loadChatConfig();
    const sid = withAchievementsDb(fx.ach, (db) => createSession(db, chat, fx.boardId, { handle: 'bob', sysop: true, client: 'test' }).sid);
    const hello = { cols: 80, rows: 25, mouse: true } as ScreenInfo['hello'];
    screen = chatScreen(fx.ach, chat)({ sid, user: 'bob', boardId: fx.boardId, hello, markDirty: () => undefined, quit: () => undefined }) as HubScreen;
    const r = screen.tryRun(true, (db, ctx) => store.createRoom(db, ctx, { name: 'lobby' })) as unknown as { id?: string; room?: { id: string } };
    screen.tryRun(true, (db, ctx) => store.createRoom(db, ctx, { name: 'retro' }));
    screen.joinRoom(r.id ?? r.room?.id ?? '');
    screen.render(true);
  });
  afterEach(() => { jest.restoreAllMocks(); screen.close(); _stopChatSweepersForTests(); fx.cleanup(); });

  const send = (s: string): void => { screen.input(Buffer.from(s, 'latin1')); screen.render(false); };
  const UP = '\x1b[A';

  it('G2: Up on an empty line recalls my last post and Enter edits it in place', () => {
    send('hello world'); send('\r');
    send('/me waves'); send('\r'); // a command line is not a post: Up skips it
    expect(screen.model.input).toBe('');
    send(UP);
    expect(screen.model.input).toBe('hello world');
    expect(screen.model.editing).toBe(true);
    expect(screen.model.pick).toBe('');
    const edit = jest.spyOn(store, 'editMessage');
    const post = jest.spyOn(store, 'postMessage');
    send('\x7f'.repeat(5)); send('there'); send('\r');
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0][3]).toEqual({ content: 'hello there' });
    expect(post).not.toHaveBeenCalled();
    expect(screen.model.editing).toBe(false);
  });

  it('G2: Up again leaves the edit with the line empty and starts message pick', () => {
    send('hello world'); send('\r');
    send(UP); expect(screen.model.input).toBe('hello world');
    const pick = jest.spyOn(screen.model, 'pickStart'); // the posted line reaches model.lines asynchronously
    send(UP);
    expect(screen.model.input).toBe('');
    expect(screen.model.editing).toBe(false);
    expect(pick).toHaveBeenCalledTimes(1);
  });

  it('G2: with no post of mine, Up on an empty line picks a message at once', () => {
    send('/me waves'); send('\r');
    send(UP);
    expect(screen.model.editing).toBe(false);
    expect(screen.model.input).toBe('');
  });

  it('G3: "/j" then Esc closes the menu and posts nothing; Esc in the channel list posts nothing', () => {
    const post = jest.spyOn(store, 'postMessage');
    const lines = screen.model.lines.length;
    send('/j'); send('\x1b');
    expect(screen.model.input).toBe('/j'); // LIVECHAT hideCommandSuggestions: the typed text stays
    expect(post).not.toHaveBeenCalled();
    send('\r'); // /j alone opens the channel list
    expect(screen.model.popup).not.toBeNull();
    send('\x1b');
    expect(screen.model.popup).toBeNull();
    expect(screen.model.input).toBe('');
    expect(post).not.toHaveBeenCalled();
    expect(screen.model.lines.length).toBe(lines);
  });
});
