// End to end with real cargo: stamp, package, add, serve on 127.0.0.1 and build a consumer.
// Needs stable Rust and git; uses no network beyond the loopback.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const fixtures = join(import.meta.dirname, 'fixtures');
const script = join(import.meta.dirname, '..', 'scripts', 'registry.mjs');
const REPO = 'o/fixture';

const root = mkdtempSync(join(tmpdir(), 'registry-e2e-'));
const site = join(root, 'site');
const source = join(root, 'source');
const sources = join(root, 'sources.json');
const empty = join(root, 'empty');
const requests = [];
let server;
let index;

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@localhost',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@localhost',
};
const git = (cwd, ...args) => run('git', args, { cwd, env: gitEnv });
const registry = (...args) => run(process.execPath, [script, ...args, '--index', index]);

function cargo(args, { cwd = empty, home }) {
  const env = {
    ...process.env,
    CARGO_HOME: home,
    CARGO_REGISTRIES_PAWELLS_INDEX: index,
    RUSTUP_TOOLCHAIN: 'stable',
  };
  delete env.CARGO_TARGET_DIR;
  return run('cargo', args, { cwd, env, maxBuffer: 16 * 1024 * 1024 });
}

async function commitRegistry() {
  await git(site, 'add', '--all');
  await git(site, 'commit', '--quiet', '-m', 'ingest');
}

// What the package, verify and publish jobs of ingest.yml do for one tag.
async function ingest(tag) {
  await git(source, 'checkout', '--quiet', '--', '.');
  await git(source, 'tag', tag);
  const output = join(root, `output-${tag}`);
  await run(process.execPath, [script, 'stamp', '--source', source, '--repo', REPO, '--tag', tag,
    '--sources', sources, '--index', index], { env: { ...gitEnv, GITHUB_OUTPUT: output } });
  const values = Object.fromEntries(
    readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split(/=(.*)/s)),
  );
  assert.equal(values.exclude, '--exclude fx-tools');

  const target = join(root, `target-${tag}`);
  const args = ['package', '--manifest-path', join(source, 'Cargo.toml'), '--workspace',
    ...values.exclude.split(' '), '--registry', 'pawells', '--allow-dirty', '--target-dir', target];
  const home = join(root, 'home-package');
  await cargo([...args, '--no-verify'], { home });
  const crates = join(root, `crates-${tag}`);
  // Keeps the unverified package's files, as the artifact of the package job does.
  mkdirSync(crates);
  for (const file of readdirSync(join(target, 'package')).filter((name) => name.endsWith('.crate'))) {
    copyFileSync(join(target, 'package', file), join(crates, file));
  }
  await cargo([...args, '--all-features'], { home });

  const add = ['add', '--dir', site, '--repo', REPO, '--tag', tag, '--commit', values.commit,
    '--crates', crates, '--sources', sources];
  await registry(...add);
  await registry('verify', '--dir', site, '--against', 'HEAD');
  await commitRegistry();
  return { add, crates, version: values.version };
}

// A project that knows only the two snippets of the README, with its own CARGO_HOME.
function consumer(name, version) {
  const dir = join(root, name);
  cpSync(join(fixtures, 'consumer'), dir, { recursive: true });
  const manifest = join(dir, 'Cargo.toml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('VERSION', version));
  mkdirSync(join(dir, '.cargo'));
  writeFileSync(join(dir, '.cargo', 'config.toml'), `[registries.pawells]\nindex = "${index}"\n`);
  let builds = 0;
  return async (...extra) => {
    builds += 1;
    const home = join(root, `home-${name}-${builds}`);
    const target = join(root, `target-${name}-${builds}`);
    const { stdout } = await cargo(['run', '--quiet', '--target-dir', target, ...extra], { cwd: dir, home });
    return stdout.trim();
  };
}

const lines = (name) =>
  readFileSync(join(site, 'fx', name.slice(2, 4), name), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

before(async () => {
  mkdirSync(empty);
  writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '');
  server = createServer((request, response) => {
    requests.push(request.url);
    const file = join(site, normalize(request.url));
    if (!existsSync(file)) return response.writeHead(404).end();
    return response.end(readFileSync(file));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  index = `sparse+http://127.0.0.1:${server.address().port}/`;

  await registry('init', '--dir', site);
  await git(site, 'init', '--quiet', '-b', 'registry');
  await commitRegistry();

  writeFileSync(sources, JSON.stringify({
    sources: [{ repo: REPO, crates: ['fx-core', 'fx-extra', 'fx-helper'] }],
  }));
  cpSync(join(fixtures, 'workspace'), source, { recursive: true });
  await git(source, 'init', '--quiet', '-b', 'dev');
  await git(source, 'add', '--all');
  await git(source, 'commit', '--quiet', '-m', 'fixture');
  await git(source, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  await git(source, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
});

after(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('registry with real cargo', { timeout: 600_000 }, () => {
  let first;
  let lockedConsumer;

  it('publishes interdependent crates that a clean consumer builds', async () => {
    first = await ingest('v1.0.0-dev.1');
    lockedConsumer = consumer('first', first.version);
    assert.equal(await lockedConsumer(), '44');
    assert.ok(requests.includes('/fx/-e/fx-extra'));

    const [entry] = lines('fx-extra');
    const deps = entry.deps.map((dep) => [dep.name, dep.package ?? null, dep.kind, dep.optional, dep.target]);
    assert.deepEqual(deps.sort(), [
      ['base', 'fx-core', 'normal', false, null],
      ['fx-helper', null, 'build', false, 'cfg(any(unix, windows))'],
      ['fx-helper', null, 'normal', true, null],
    ]);
    assert.ok(entry.deps.every((dep) => dep.registry === null && dep.req === `=${first.version}`));
    assert.deepEqual(entry.features, { help: ['dep:fx-helper'] });
    assert.equal(lines('fx-core')[0].links, 'fxcore');
    assert.equal(lines('fx-core')[0].rust_version, '1.85');
    assert.equal(existsSync(join(site, 'fx', '-t', 'fx-tools')), false);
  });

  it('publishes a second dev version beside the first', async () => {
    const second = await ingest('v1.0.0-dev.2');
    assert.equal(await consumer('second', second.version)(), '44');
    assert.equal(lines('fx-extra').length, 2);
  });

  it('refuses a repeat of the first version', async () => {
    const skipped = await registry(...first.add);
    assert.match(skipped.stdout, /already in the registry/);
    const provenance = join(site, 'provenance.jsonl');
    const saved = readFileSync(provenance);
    writeFileSync(provenance, '');
    await assert.rejects(registry(...first.add), /already published/);
    writeFileSync(provenance, saved);
    await registry('verify', '--dir', site, '--against', 'HEAD');
  });

  it('builds a yanked version only with its lock file', async () => {
    for (const name of ['fx-core', 'fx-extra', 'fx-helper']) {
      await registry('yank', `${name}@${first.version}`, '--dir', site);
    }
    await registry('verify', '--dir', site, '--against', 'HEAD');
    await commitRegistry();
    assert.equal(await lockedConsumer('--locked'), '44');
    await assert.rejects(consumer('third', first.version)(), /yanked/);
  });

  it('publishes the release and yanks its dev versions', async () => {
    const released = await ingest('v1.0.0');
    assert.equal(await consumer('release', released.version)(), '44');
    assert.deepEqual(lines('fx-extra').map((entry) => entry.yanked), [true, true, false]);
  });
});
