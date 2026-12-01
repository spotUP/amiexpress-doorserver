import { roomTag } from '../src/partyline/ui/model';

// Board rooms are stored as '#chan'; PL printed "Joined ##uprough" before roomTag.
test('roomTag prints one hash for board and plain room names', () => {
  expect(roomTag('#uprough', 40)).toBe('#uprough');
  expect(roomTag('general', 40)).toBe('#general');
  expect(roomTag('#abcdef', 3)).toBe('#abc');
});
