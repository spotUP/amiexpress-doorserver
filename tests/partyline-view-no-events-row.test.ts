/**
 * Sysop 2026-12-02: the View menu has no "BBS events" row; the Settings dialog holds the event checkboxes.
 * Typed /events stays (partyline-commands.test.ts).
 */
import { MENU_COMMAND, MENU_ITEMS, MENU_LABELS } from '../src/partyline/ui/draw';

describe('hub View menu', () => {
  it('has no BBS events row, and no menu runs /events', () => {
    const view = MENU_ITEMS[MENU_LABELS.indexOf('View')];
    expect(view.some((r) => /event/i.test(r))).toBe(false);
    expect([...MENU_COMMAND.values()]).not.toContain('events');
    expect(view).toContain('Settings (Ctrl+S)');
  });
});
