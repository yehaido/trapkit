// Import this first (it must evaluate before anything that reads paths.js or
// os.homedir()) to keep a test away from the developer's real ~/.trapkit and
// ~/.claude. Every test file runs in its own process under `node --test`, so one
// temporary root per file is enough; individual tests may point the env vars at a
// fresh directory again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'trapkit-test-'));
export const TEST_HOME = path.join(TEST_ROOT, 'home');

process.env.TRAPKIT_HOME = path.join(TEST_ROOT, 'trapkit');
// os.homedir() reads USERPROFILE on Windows and HOME elsewhere; set both so install
// and health never touch the real profile.
process.env.USERPROFILE = TEST_HOME;
process.env.HOME = TEST_HOME;
