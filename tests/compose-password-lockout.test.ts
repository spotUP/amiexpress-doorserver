import fs from 'fs';
import path from 'path';

// Live 2026-12-01: a federated board's chat login reached this service, which had no
// CHAT_MAX_PASSWORD_FAILS, so maxPasswordFails() was -1 and three wrong passwords never locked.
describe('docker-compose doorserver service', () => {
  it('locks a chat account after 3 wrong passwords by default', () => {
    const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
    const doorserver = compose.split(/\n  discord-bridge:/)[0];
    expect(doorserver).toMatch(/\n      CHAT_MAX_PASSWORD_FAILS: \$\{CHAT_MAX_PASSWORD_FAILS:-3\}\n/);
  });
});
