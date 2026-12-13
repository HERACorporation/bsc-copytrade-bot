import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

// .github/workflows/Unzip.yml replaces the project with bsc-copytrade-bot.zip. Its first "run" block is executed here in a throw-away
// folder, exactly as the workflow runs it, so a wrong delete (or a zip that wipes the repo) is found before the workflow is trusted.

const WORKFLOW = readFileSync('.github/workflows/Unzip.yml', 'utf8');

/** The shell script of the step with this name, un-indented. */
function stepScript(name: string): string {
  const lines = WORKFLOW.split('\n');
  const at = lines.findIndex((l) => l.includes(`- name: ${name}`));
  assert.ok(at >= 0, `step "${name}" exists`);
  const run = lines.findIndex((l, i) => i > at && /^\s+run: \|\s*$/.test(l));
  assert.ok(run > at);
  const indent = lines[run + 1]!.length - lines[run + 1]!.trimStart().length;
  const out: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && line.length - line.trimStart().length < indent) break;
    out.push(line.slice(indent));
  }
  return out.join('\n');
}

const REPLACE = stepScript('Replace the project with the zip (old files are deleted first)');
const hasZip = spawnSync('zip', ['-v']).status === 0 && spawnSync('unzip', ['-v']).status === 0;

function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const PROJECT = {
  'package.json': '{"name":"new"}',
  'wrangler.toml': 'name = "new"',
  'src/index.ts': 'export {};',
  'migrations/0001_init.sql': '-- schema',
  'README.md': 'new readme',
  '.gitignore': '*.zip',
  '.github/workflows/deploy.yml': 'name: new deploy',
  '.github/workflows/Unzip.yml': 'name: new unzip',
};

const OLD_REPO = {
  '.git/HEAD': 'ref: refs/heads/main',
  '.github/workflows/deploy.yml': 'name: old deploy',
  'package.json': '{"name":"old"}',
  'wrangler.toml': 'name = "old"',
  'src/index.ts': 'old',
  'src/core/removedLongAgo.ts': 'old file',
  'scripts/_probe-dex.mjs': 'old probe',
  'old-notes.txt': 'old',
  '.env.example': 'old hidden file',
};

/** A repo folder with the old project and a zip of `zipFiles` (optionally inside a top-level folder). */
function setup(zipFiles: Record<string, string> | null, folder: string | null = null): string {
  const base = mkdtempSync(join(tmpdir(), 'unzip-test-'));
  const repo = join(base, 'repo');
  put(repo, OLD_REPO);
  if (zipFiles) {
    const staging = join(base, 'staging');
    put(folder ? join(staging, folder) : staging, zipFiles);
    const made = spawnSync('zip', ['-qr', join(repo, 'bsc-copytrade-bot.zip'), '.'], { cwd: staging });
    assert.equal(made.status, 0, String(made.stderr));
  }
  return repo;
}

const run = (repo: string) => spawnSync('bash', ['-c', REPLACE], { cwd: repo, encoding: 'utf8' });
const tree = (repo: string, dir = ''): string[] =>
  readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(repo, join(dir, e.name)) : [join(dir, e.name)])).sort();

test('the workflow is a push-on-zip trigger with a manual button, and the script is strict', () => {
  assert.match(WORKFLOW, /workflow_dispatch:/);
  assert.match(WORKFLOW, /paths:\s*\n\s*- "bsc-copytrade-bot\.zip"/);
  assert.match(REPLACE, /^set -euo pipefail/m);
  assert.match(WORKFLOW, /secrets\.GH_PAT/);
});

test('the old project is deleted and the zip is put in its place; .git is kept; the zip and the temp folder are gone', { skip: !hasZip && 'zip/unzip are not installed' }, () => {
  const repo = setup(PROJECT);
  const result = run(repo);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const files = tree(repo);
  assert.deepEqual(files, [...Object.keys(PROJECT), '.git/HEAD'].sort());
  assert.equal(readFileSync(join(repo, 'package.json'), 'utf8'), '{"name":"new"}');
  assert.equal(readFileSync(join(repo, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main', 'git data untouched');
  assert.equal(existsSync(join(repo, 'scripts/_probe-dex.mjs')), false, 'a file the new version no longer has is gone');
  assert.equal(existsSync(join(repo, '.env.example')), false, 'hidden files are cleaned too');
  assert.equal(existsSync(join(repo, 'bsc-copytrade-bot.zip')), false);
  assert.equal(existsSync(join(repo, '__unzip_tmp')), false);
  assert.match(result.stdout, /removing src/);
});

test('a zip with a top-level folder bsc-copytrade-bot/ gives the same result', { skip: !hasZip && 'zip/unzip are not installed' }, () => {
  const repo = setup(PROJECT, 'bsc-copytrade-bot');
  assert.equal(run(repo).status, 0);
  assert.deepEqual(tree(repo), [...Object.keys(PROJECT), '.git/HEAD'].sort());
});

test('a zip that is not this project stops BEFORE anything is deleted', { skip: !hasZip && 'zip/unzip are not installed' }, () => {
  const { 'wrangler.toml': _removed, ...incomplete } = PROJECT;
  const repo = setup(incomplete);
  const before = tree(repo).filter((f) => f !== 'bsc-copytrade-bot.zip');
  const result = run(repo);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /wrangler\.toml is missing .* the repository was NOT changed/);
  assert.deepEqual(tree(repo).filter((f) => f !== 'bsc-copytrade-bot.zip'), before, 'every old file is still there');
  assert.equal(existsSync(join(repo, '__unzip_tmp')), false, 'the temp folder is cleaned up');
});

test('no zip: nothing happens and it is not a failure (the run that follows the zip being deleted)', () => {
  const repo = setup(null);
  const before = tree(repo);
  const result = run(repo);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /nothing to do/);
  assert.deepEqual(tree(repo), before);
});

test('a zip may not replace the git data of the repo, bring node_modules, or carry Mac junk', { skip: !hasZip && 'zip/unzip are not installed' }, () => {
  const repo = setup({
    ...PROJECT,
    '.git/HEAD': 'ref: refs/heads/evil',
    'node_modules/x/index.js': 'dep',
    '.wrangler/state': 'local',
    '__MACOSX/._package.json': 'junk',
    'src/.DS_Store': 'junk',
  });
  assert.equal(run(repo).status, 0);
  assert.equal(readFileSync(join(repo, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main');
  assert.deepEqual(tree(repo), [...Object.keys(PROJECT), '.git/HEAD'].sort());
});

test('a zip without a .github folder leaves the repo workflows alone (the deploy workflow must survive)', { skip: !hasZip && 'zip/unzip are not installed' }, () => {
  const { '.github/workflows/deploy.yml': _deploy, '.github/workflows/Unzip.yml': _unzip, ...withoutGithub } = PROJECT;
  const repo = setup(withoutGithub);
  assert.equal(run(repo).status, 0);
  assert.equal(readFileSync(join(repo, '.github/workflows/deploy.yml'), 'utf8'), 'name: old deploy');
});

test.after(() => {
  for (const dir of readdirSync(tmpdir())) if (dir.startsWith('unzip-test-')) rmSync(join(tmpdir(), dir), { recursive: true, force: true });
});
