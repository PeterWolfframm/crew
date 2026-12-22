// Unit tests for worktree-gc's pure selection logic, and a light integration check against a
// throwaway git repo. Run directly: `node --test scripts/worktree-gc.test.mjs`.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classify, dirtyCount, listWorktrees, mergedStatus } from '../plugin/lib/gc.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'root\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'root');
  return dir;
}

const base = { path: '/w/x', branch: 'feature', main: '/w/main', merged: 'yes', dirty: 0, session: false, locked: false, prunable: false, lane: false };

describe('classify()', () => {
  it('reclaims a merged, clean, idle worktree', () => {
    assert.equal(classify(base).eligible, true);
  });
  it('never reclaims the main checkout', () => {
    assert.equal(classify({ ...base, path: '/w/main' }).eligible, false);
  });
  it('never reclaims a lane', () => {
    assert.equal(classify({ ...base, lane: true }).eligible, false);
  });
  it('never reclaims while a land locks the branch', () => {
    assert.equal(classify({ ...base, locked: true }).eligible, false);
  });
  it('never guesses an unknown session as safe', () => {
    assert.equal(classify({ ...base, session: 'unknown' }).eligible, false);
  });
  it('never reclaims a live session', () => {
    assert.equal(classify({ ...base, session: true }).eligible, false);
  });
  it('never guesses unreadable dirty state as safe', () => {
    assert.equal(classify({ ...base, dirty: null }).eligible, false);
  });
  it('never reclaims a dirty worktree', () => {
    assert.equal(classify({ ...base, dirty: 3 }).eligible, false);
  });
  it('never reclaims unmerged or doubtful merge state', () => {
    assert.equal(classify({ ...base, merged: 'no' }).eligible, false);
    assert.equal(classify({ ...base, merged: 'unknown' }).eligible, false);
  });
  it('never reclaims a detached worktree', () => {
    assert.equal(classify({ ...base, branch: null }).eligible, false);
  });
  it('never reclaims a prunable entry', () => {
    assert.equal(classify({ ...base, prunable: true }).eligible, false);
  });
});

describe('mergedStatus()', () => {
  it('is yes once the branch is an ancestor of the target', () => {
    const dir = initRepo(mkdtempSync(join(tmpdir(), 'crew-gc-')));
    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'f.txt'), 'x');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature');
    git(dir, 'checkout', '--quiet', 'main');
    git(dir, 'merge', '--quiet', '--no-ff', '--no-edit', 'feature');
    assert.equal(mergedStatus(dir, 'feature', ['main']), 'yes');
  });

  it('is no when the branch has commits main lacks', () => {
    const dir = initRepo(mkdtempSync(join(tmpdir(), 'crew-gc-')));
    git(dir, 'checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(dir, 'f.txt'), 'x');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'feature');
    assert.equal(mergedStatus(dir, 'feature', ['main']), 'no');
  });

  it('is unknown for a branch that does not exist', () => {
    const dir = initRepo(mkdtempSync(join(tmpdir(), 'crew-gc-')));
    assert.equal(mergedStatus(dir, 'nope', ['main']), 'unknown');
  });
});

describe('dirtyCount() / listWorktrees()', () => {
  it('counts uncommitted files, and lists the main worktree', () => {
    const dir = initRepo(mkdtempSync(join(tmpdir(), 'crew-gc-')));
    assert.equal(dirtyCount(dir), 0);
    writeFileSync(join(dir, 'untracked.txt'), 'x');
    assert.equal(dirtyCount(dir), 1);

    const list = listWorktrees(dir);
    assert.equal(list.length, 1);
    assert.equal(list[0].branch, 'main');
  });
});
