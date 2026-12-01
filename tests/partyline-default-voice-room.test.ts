/**
 * Regression: Partyline offered no voice channel to join. LIVECHAT always listed a
 * "Voice" channel; a fresh hub seeded only the text lobby, so /voice join had nothing
 * to join from PL or from the web chat panel. The seed must create one voice room.
 */
import { makeAchievementsFixture } from './achievements/helpers';
import { openAchievementsDb } from '../src/achievements/db';
import { ensureDefaultVoiceRoom, listRooms } from '../src/chat/store';
import type { ChatCtx } from '../src/chat/sessions';

const ctx: ChatCtx = { sid: null, boardId: '', handle: 'admin', user: '', sysop: false, admin: true };

test('a seeded hub has one public Voice room, and reseeding keeps it single', () => {
  const fx = makeAchievementsFixture({ seed: true });
  const db = openAchievementsDb(fx.cfg.achievements!);
  const voice = listRooms(db, ctx).filter((r) => r.kind === 'voice');
  expect(voice.map((r) => [r.name, r.visibility])).toEqual([['Voice', 'public']]);
  expect(ensureDefaultVoiceRoom(db)).toBe(voice[0].id);
  expect(listRooms(db, ctx).filter((r) => r.kind === 'voice')).toHaveLength(1);
  db.close();
});
