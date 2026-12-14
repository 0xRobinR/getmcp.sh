import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkNode, minimumsByLine, nodeRange } from '../lib/node-support.js';
import { PACKAGE_ROOT } from '../lib/paths.js';

test('the supported Node range is the security-patched LTS lines', () => {
  assert.deepEqual(minimumsByLine(), { 22: '22.24.0', 24: '24.24.0', 26: '26.15.0' });
  assert.equal(checkNode().ok, true, `this test run itself uses Node ${process.versions.node}`);
});

test('checkNode explains each kind of unsupported version', () => {
  for (const ok of ['22.24.0', '22.30.1', '24.24.0', '26.15.0', '27.0.0', '28.1.0']) assert.equal(checkNode(ok).ok, true, ok);
  assert.match(checkNode('22.23.5').problem!, /22\.23\.5 is missing security fixes; update to 22\.24\.0 or newer in the 22\.x line/);
  assert.match(checkNode('24.10.0').problem!, /update to 24\.24\.0/);
  assert.match(checkNode('20.19.0').problem!, /too old; getmcp needs Node\.js 22\.24\.0 or newer/);
  assert.match(checkNode('23.11.0').problem!, /not a supported release line .* 22\.24\.0\+, 24\.24\.0\+, 26\.15\.0\+/);
  assert.match(checkNode('25.0.0').problem!, /not a supported release line/);
});

test('install.sh and install.ps1 use the same minimums as package.json', () => {
  const expected = Object.values(minimumsByLine()).join(' ');
  const sh = /^NODE_MINIMUMS="([^"]+)"$/m.exec(readFileSync(join(PACKAGE_ROOT, 'install.sh'), 'utf8'))?.[1];
  const ps = /^\$NodeMinimums = @\(([^)]+)\)$/m.exec(readFileSync(join(PACKAGE_ROOT, 'install.ps1'), 'utf8'))?.[1]?.replace(/['\s]/g, '').split(',').join(' ');
  assert.equal(sh, expected, 'install.sh NODE_MINIMUMS');
  assert.equal(ps, expected, 'install.ps1 $NodeMinimums');
  assert.match(nodeRange(), /^\^22\.24\.0/);
});
