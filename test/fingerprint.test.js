import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint, normalize, isLowSignal, looksLikeError, firstErrorLine } from '../src/fingerprint.js';

test('the same key for different paths and line numbers', () => {
  const a = fingerprint("Error: Cannot find module 'x' at C:\\a\\b.js:12:3");
  const b = fingerprint("Error: Cannot find module 'x' at C:\\other\\long\\path.js:99:1");
  assert.equal(a.key, b.key);
});

test('digits are normalized so a repeated error keeps one key', () => {
  assert.equal(normalize('took 1234 ms and 56 retries'), 'took # ms and # retries');
});

test('a Python traceback yields the exception line, not a source line', () => {
  const text = [
    'Traceback (most recent call last):',
    '  File "x.py", line 3, in <module>',
    '    except ImportError:',
    "UnicodeEncodeError: 'gbk' codec can't encode character",
  ].join('\n');
  const fp = fingerprint(text);
  assert.equal(fp.klass, 'UnicodeEncodeError');
  assert.ok(fp.sample.startsWith('UnicodeEncodeError'));
});

test('an exception name inside source code is not an error', () => {
  assert.equal(looksLikeError('    except ImportError:'), false);
  assert.equal(looksLikeError('Error: boom'), true);
});

test('low-signal errors never enter the library', () => {
  assert.equal(isLowSignal(fingerprint('Exit code 1')), true);
  assert.equal(
    isLowSignal(fingerprint('EISDIR: illegal operation on a directory, read x')),
    false,
  );
});

test('a Windows and a POSIX path with a location prefix share one key', () => {
  const win = fingerprint('C:\\proj\\src\\a.js:12:5 - TypeError: boom');
  const posix = fingerprint('/proj/src/a.js:12:5 - TypeError: boom');
  assert.equal(win.key, posix.key);
  // The position must be dropped entirely, not left behind as "#:#".
  assert.equal(normalize('C:\\proj\\src\\a.js:12:5 - TypeError: boom'), 'TypeError: boom');

  // The same has to hold when the path is not at the start of the line.
  const midWin = fingerprint('TypeError: boom at C:\\proj\\src\\a.js:12:5');
  const midPosix = fingerprint('TypeError: boom at /proj/src/a.js:12:5');
  assert.equal(midWin.key, midPosix.key);
  assert.equal(midWin.norm, 'TypeError: boom at <path>');
});

test('a drive path written with forward slashes matches the backslash form', () => {
  const forward = fingerprint('C:/p/a.js:1:2 - TypeError: boom');
  const back = fingerprint('C:\\p\\a.js:1:2 - TypeError: boom');
  assert.equal(forward.key, back.key);
});

test('a relative Windows path and its POSIX form agree', () => {
  const win = fingerprint('Error: cannot open src\\a\\b.ts');
  const posix = fingerprint('Error: cannot open src/a/b.ts');
  assert.equal(win.key, posix.key);
  assert.ok(normalize('src\\a\\b.ts').includes('<path>'));
});

test('two-segment relative paths agree too', () => {
  // The separator count has to match on both platforms: the old POSIX rule required two
  // slashes, so `src/a.ts` stayed raw while `src\a.ts` was masked.
  const win = fingerprint('Error: cannot open src\\a.ts');
  const posix = fingerprint('Error: cannot open src/a.ts');
  assert.equal(win.key, posix.key);
});

test('UNC paths normalize and a bare error is left alone', () => {
  const a = fingerprint('Error: cannot read \\\\server\\share\\a.txt');
  const b = fingerprint('Error: cannot read \\\\other\\share\\b.txt');
  assert.equal(a.key, b.key);
  assert.equal(normalize('TypeError: boom'), 'TypeError: boom');
});

test('a Claude Code "Exit code" wrapper does not hide the real error line', () => {
  const text = 'Exit code 1\nnpm ERR! code EPERM\nnpm ERR! syscall rename';
  const fp = fingerprint(text);
  // The EPERM trap is keyed on this exact line; before this, the wrapper made every
  // failed shell call `generic|Exit code #`, so the trap could only fire via the weak
  // command trigger that P0-2 removed.
  assert.equal(fp.key, 'EPERM|npm ERR! code EPERM');
  assert.ok(fp.sample.startsWith('npm ERR!'));
  // A lone wrapper still falls back to itself instead of returning an empty line.
  assert.equal(firstErrorLine('Exit code 1'), 'Exit code 1');
});
