// A submodule pin that is on no remote branch (committed in the main checkout's submodule, never
// pushed) used to leave every new worktree with an empty submodule that reads ` M kit`, so every
// land was refused as dirty. checkoutSubmodules/syncSubmodules take the pin from the main checkout.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { checkoutSubmodules, dirtyFiles, gitlinks, syncSubmodules } from '../plugin/lib/lanes/core.mjs';

// local file:// submodules are off by default since git 2.38.1; the helpers' own git calls inherit this
process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
process.env.GIT_CONFIG_VALUE_0 = 'always';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ident = (dir) => {
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
};

let main;
let pin;
before(() => {
  const tmp = mkdtempSync(join(tmpdir(), 'crew-sub-'));
  const remote = join(tmp, 'kit-remote');
  mkdirSync(remote);
  git(remote, 'init', '--quiet', '-b', 'main');
  ident(remote);
  writeFileSync(join(remote, 'a.txt'), 'a\n');
  git(remote, 'add', '-A');
  git(remote, 'commit', '--quiet', '-m', 'kit root');

  main = join(tmp, 'main');
  mkdirSync(main);
  git(main, 'init', '--quiet', '-b', 'main');
  ident(main);
  writeFileSync(join(main, '.gitignore'), '.claude/worktrees/\n');
  git(main, 'submodule', 'add', '--quiet', remote, 'kit');
  git(main, 'add', '-A');
  git(main, 'commit', '--quiet', '-m', 'root with kit');

  // the unpushed pin: a kit commit only the main checkout's clone has
  ident(join(main, 'kit'));
  writeFileSync(join(main, 'kit', 'b.txt'), 'b\n');
  git(join(main, 'kit'), 'add', '-A');
  git(join(main, 'kit'), 'commit', '--quiet', '-m', 'local only');
  pin = git(join(main, 'kit'), 'rev-parse', 'HEAD');
  git(main, 'add', 'kit');
  git(main, 'commit', '--quiet', '-m', 'bump kit to an unpushed commit');
});

const worktree = (name) => {
  const path = join(main, '.claude', 'worktrees', name);
  git(main, 'worktree', 'add', '--quiet', '-b', `worktree-${name}`, path);
  return path;
};

describe('checkoutSubmodules()', () => {
  it('takes a pin the remote lacks from the main checkout and reports it', () => {
    const wt = worktree('fresh');
    assert.deepEqual(gitlinks(wt), [{ path: 'kit', sha: pin }]);
    const r = checkoutSubmodules(wt, { force: true });
    assert.equal(r.ok, true, r.out);
    assert.deepEqual(r.local.map((l) => l.path), ['kit']);
    assert.equal(git(join(wt, 'kit'), 'rev-parse', 'HEAD'), pin);
    assert.deepEqual(dirtyFiles(wt), []);
  });
  it('is a no-op when the pin is fetchable', () => {
    const wt = worktree('again');
    checkoutSubmodules(wt, { force: true });
    const r = checkoutSubmodules(wt);
    assert.deepEqual(r, { ok: true, local: [], missing: [] });
  });
});

describe('syncSubmodules()', () => {
  it('repairs a checkout that never happened (empty index, reads " M kit")', () => {
    const wt = worktree('broken');
    // what a plain `git submodule update --init` leaves: "not our ref", a clone with nothing checked out
    const failed = spawnSync('git', ['submodule', 'update', '--init'], { cwd: wt, encoding: 'utf8' });
    assert.notEqual(failed.status, 0);
    assert.deepEqual(dirtyFiles(wt), ['kit']);
    assert.deepEqual(syncSubmodules(wt), ['kit']);
    assert.equal(git(join(wt, 'kit'), 'rev-parse', 'HEAD'), pin);
    assert.deepEqual(dirtyFiles(wt), []);
  });
  it('leaves a submodule with its own uncommitted work alone', () => {
    const wt = worktree('own-work');
    checkoutSubmodules(wt, { force: true });
    writeFileSync(join(wt, 'kit', 'a.txt'), 'edited\n');
    assert.deepEqual(syncSubmodules(wt), []);
    assert.deepEqual(dirtyFiles(wt), ['kit']);
  });
});
