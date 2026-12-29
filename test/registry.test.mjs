// Unit tests of the generator. They use no network and no cargo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  addTag,
  checkCommit,
  checkStamped,
  indexEntry,
  indexPath,
  initRegistry,
  main,
  MAX_CRATE_BYTES,
  parseSources,
  parseTag,
  planTags,
  setYanked,
  stampSource,
  stampText,
  verifyRegistry,
} from '../scripts/registry.mjs';

const INDEX = 'sparse+http://127.0.0.1:1/';
const CRATES_IO_SOURCE = 'https://github.com/rust-lang/crates.io-index';
const COMMIT = 'a'.repeat(40);
const SOURCES = [
  { repo: 'o/core', crates: ['fx-core', 'fx-extra'], skip: ['v0.9.0'] },
  { repo: 'o/config', crates: ['fx-config'], skip: [] },
];

const root = mkdtempSync(join(tmpdir(), 'registry-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const temp = () => mkdtempSync(join(root, 'd-'));

const gitConfig = join(root, 'gitconfig');
writeFileSync(gitConfig, '');
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@localhost',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@localhost',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: 'pipe' });

function commitAll(dir, message = 'x') {
  git(dir, 'add', '--all');
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', message);
}

const dep = (name, extra = {}) => ({
  name,
  req: '^1',
  features: [],
  optional: false,
  uses_default_features: true,
  target: null,
  kind: null,
  rename: null,
  registry: null,
  ...extra,
});

const pkg = (name, version, extra = {}) => ({
  name,
  version,
  publish: ['pawells'],
  dependencies: [],
  features: {},
  links: null,
  rust_version: '1.90',
  ...extra,
});

function registry() {
  const dir = join(temp(), 'registry');
  initRegistry(dir, INDEX);
  return dir;
}

// Adds fabricated crates: the reader returns the given metadata instead of running cargo.
function add(dir, tag, packages, extra = {}) {
  const crates = temp();
  for (const item of packages) {
    const stem = `${item.name}-${item.version}`;
    writeFileSync(join(crates, `${stem}.crate`), extra.data ?? stem);
  }
  const read = (file, stem) => packages.find((item) => `${item.name}-${item.version}` === stem);
  return addTag({ dir, sources: SOURCES, repo: 'o/core', tag, commit: COMMIT, crates, index: INDEX, read, ...extra });
}

const lines = (dir, name) =>
  readFileSync(join(dir, indexPath(name)), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const snapshot = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => join(item.parentPath, item.name))
    .sort()
    .map((file) => [file, readFileSync(file, 'base64')]);

function rejectsWithoutWriting(dir, pattern, run) {
  const before = snapshot(dir);
  assert.throws(run, pattern);
  assert.deepEqual(snapshot(dir), before);
}

describe('names and tags', () => {
  it('builds index paths and rejects upper case', () => {
    assert.deepEqual(['a', 'ab', 'abc', 'pawells-core'].map(indexPath), ['1/a', '2/ab', '3/a/abc', 'pa/we/pawells-core']);
    assert.throws(() => indexPath('Abcd'), /lower case/);
  });

  it('accepts only release and dev tags', () => {
    assert.deepEqual(parseTag('v1.2.3-dev.4'), { base: '1.2.3', dev: 4, version: '1.2.3-dev.4' });
    assert.equal(parseTag('v1.2.3').dev, null);
    for (const tag of ['1.2.3', 'v1.2', 'v1.2.3-rc.1', 'v1.2.3-dev.1; rm', 'v1.2.3+b']) assert.equal(parseTag(tag), null);
  });

  it('validates sources.json, including the committed one', () => {
    const committed = parseSources(readFileSync(join(import.meta.dirname, '..', 'sources.json'), 'utf8'));
    assert.equal(committed.length, 2);
    assert.throws(() => parseSources('{"sources":[{"repo":"o/r","crates":["Bad"]}]}'), /invalid crate names/);
  });
});

describe('init', () => {
  it('writes the registry layout once', () => {
    const dir = registry();
    assert.equal(
      readFileSync(join(dir, 'config.json'), 'utf8'),
      '{"dl":"http://127.0.0.1:1/crates/{crate}/{version}/{crate}-{version}.crate"}\n',
    );
    assert.equal(readFileSync(join(dir, '.gitattributes'), 'utf8'), '* -text\n');
    assert.ok(existsSync(join(dir, 'index.html')));
    verifyRegistry(dir);
    assert.throws(() => initRegistry(dir, INDEX), /already holds/);
  });

  it('uses the production URL by default and rejects a non-sparse URL', async () => {
    const dir = join(temp(), 'registry');
    await main(['init', '--dir', dir]);
    assert.match(readFileSync(join(dir, 'config.json'), 'utf8'), /"https:\/\/cargo-registry\.pragma-once\.net\/crates\//);
    assert.throws(() => initRegistry(join(temp(), 'r'), 'https://example.invalid/'), /invalid index URL/);
  });
});

describe('plan', () => {
  const release = (tag_name, draft = false) => ({ tag_name, draft });
  const api = (releases, info = { private: false }) => async (path) =>
    path.includes('/releases') ? (path.startsWith('repos/o/core/') ? releases : []) : info;

  it('lists released tags that are not ingested or skipped, oldest first', async () => {
    const releases = [
      release('v1.0.0'),
      release('v1.0.0-dev.10'),
      release('v1.0.0-dev.2'),
      release('v0.9.0'),
      release('v0.8.0'),
      release('v1.1.0-dev.1', true),
      release('nightly'),
    ];
    const provenance = [{ repo: 'o/core', tag: 'v0.8.0' }];
    const { tags, problems } = await planTags({ sources: SOURCES, provenance, api: api(releases) });
    assert.deepEqual(tags.map((item) => item.tag), ['v1.0.0-dev.2', 'v1.0.0-dev.10', 'v1.0.0']);
    assert.deepEqual(problems, []);
  });

  it('reads every page of releases', async () => {
    const paged = async (path) => {
      if (!path.includes('/releases')) return { private: false };
      const page = Number(path.split('page=').at(-1));
      if (page === 1) return Array.from({ length: 100 }, (_, n) => release(`v1.0.0-dev.${n}`));
      return [release('v1.0.0')];
    };
    const { tags } = await planTags({ sources: [SOURCES[0]], provenance: [], api: paged });
    assert.equal(tags.length, 101);
  });

  it('refuses a repository that is not public', async () => {
    const { tags, problems } = await planTags({
      sources: SOURCES,
      provenance: [],
      api: api([release('v1.0.0')], { private: true }),
    });
    assert.deepEqual(tags, []);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /not public/);
  });
});

describe('ancestry', () => {
  function checkout() {
    const dir = temp();
    git(dir, 'init', '--quiet', '-b', 'main');
    commitAll(dir, 'one');
    git(dir, 'tag', 'v1.0.0');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return dir;
  }

  it('accepts a tagged commit on its branch', () => {
    const dir = checkout();
    assert.match(checkCommit(dir, 'v1.0.0'), /^[0-9a-f]{40}$/);
  });

  it('refuses a tag that is not on its branch or not checked out', () => {
    const dir = checkout();
    commitAll(dir, 'two');
    assert.throws(() => checkCommit(dir, 'v1.0.0'), /does not point at/);
    git(dir, 'tag', 'v1.1.0');
    assert.throws(() => checkCommit(dir, 'v1.1.0'), /not on main/);
    git(dir, 'tag', 'v1.1.0-dev.1');
    assert.throws(() => checkCommit(dir, 'v1.1.0-dev.1'), /not on dev/);
    git(dir, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
    assert.ok(checkCommit(dir, 'v1.1.0-dev.1'));
  });
});

describe('stamp', () => {
  const manifest = [
    '[workspace.package]',
    'version = "1.0.0"',
    '',
    '[workspace.dependencies]',
    'fx-core = { path = "crates/core", version = "=1.0.0", registry = "pawells" }',
    'other = { version = "=1.0.0" }',
    '',
    '[dependencies.table]',
    'version = "1.0.0"',
    '',
  ].join('\n');

  it('rewrites the version and path requirements only', () => {
    const stamped = stampText(manifest, '1.0.0', '1.0.0-dev.3').split('\n');
    assert.equal(stamped[1], 'version = "1.0.0-dev.3"');
    assert.match(stamped[4], /version = "=1\.0\.0-dev\.3"/);
    assert.equal(stamped[5], 'other = { version = "=1.0.0" }');
    assert.equal(stamped[8], 'version = "1.0.0"');
  });

  const source = SOURCES[0];
  const member = (name, version, dependencies = [], publish = ['pawells']) => ({
    ...pkg(name, version, { dependencies, publish }),
    manifest_path: 'Cargo.toml',
  });
  const sibling = (extra = {}) =>
    dep('fx-core', { path: 'crates/core', req: '=1.0.0-dev.1', registry: INDEX, ...extra });
  const check = (packages) =>
    checkStamped({ metadata: { packages }, version: '1.0.0-dev.1', source, sources: SOURCES, index: INDEX });

  it('accepts a consistent workspace and lists the excluded members', () => {
    const result = check([
      member('fx-core', '1.0.0-dev.1'),
      member('fx-extra', '1.0.0-dev.1', [sibling(), sibling({ kind: 'dev', req: '*', registry: null })]),
      member('tools', '0.0.0', [], []),
    ]);
    assert.deepEqual(result, { packages: ['fx-core', 'fx-extra'], exclude: ['tools'] });
  });

  it('refuses inconsistent workspaces', () => {
    const core = member('fx-core', '1.0.0-dev.1');
    const extra = (dependencies) => member('fx-extra', '1.0.0-dev.1', dependencies);
    assert.throws(() => check([member('tools', '1.0.0', [], null)]), /no member/);
    assert.throws(() => check([member('fx-other', '1.0.0-dev.1')]), /not listed/);
    assert.throws(() => check([member('fx-core', '1.0.0')]), /expected 1\.0\.0-dev\.1/);
    assert.throws(() => check([core, extra([sibling({ req: '^1.0.0' })])]), /expected =1\.0\.0-dev\.1/);
    assert.throws(() => check([core, extra([sibling({ registry: null })])]), /must use registry/);
    assert.throws(() => check([extra([dep('fx-config')])]), /must use registry/);
    const hidden = member('helper', '1.0.0-dev.1', [], []);
    const needsHidden = dep('helper', { path: 'h', req: '=1.0.0-dev.1' });
    assert.throws(() => check([hidden, extra([needsHidden])]), /unpublished member/);
  });

  it('stamps a tagged checkout and checks the committed version', () => {
    const dir = temp();
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\nversion = "1.0.0"\n');
    git(dir, 'init', '--quiet', '-b', 'dev');
    commitAll(dir);
    git(dir, 'tag', 'v1.0.0-dev.1');
    git(dir, 'tag', 'v2.0.0-dev.1');
    git(dir, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
    const readMetadata = (file) => ({
      packages: [{ ...member('fx-core', /"(.*)"/.exec(readFileSync(file, 'utf8'))[1]), manifest_path: file }],
    });
    const stamp = (tag, repo = 'o/core') =>
      stampSource({ dir, repo, tag, sources: SOURCES, index: INDEX, readMetadata });
    assert.throws(() => stamp('v2.0.0-dev.1'), /committed version 1\.0\.0, expected 2\.0\.0/);
    assert.throws(() => stamp('v1.0.0-dev.1', 'o/unknown'), /not in sources\.json/);
    assert.equal(stamp('v1.0.0-dev.1').version, '1.0.0-dev.1');
    assert.match(readFileSync(join(dir, 'Cargo.toml'), 'utf8'), /1\.0\.0-dev\.1/);
  });
});

describe('index entry', () => {
  it('maps dependencies, renames and registries', () => {
    const entry = indexEntry(
      pkg('fx-extra', '1.0.0', {
        links: 'fx',
        features: { a: ['dep:opt'] },
        dependencies: [
          dep('fx-core', { rename: 'base', registry: INDEX }),
          dep('serde', { optional: true, kind: 'build', target: 'cfg(unix)', uses_default_features: false }),
          dep('other', { kind: 'dev', registry: 'sparse+https://example.invalid/' }),
        ],
      }),
      { cksum: 'c', index: INDEX, pubtime: '2026-01-01T00:00:00Z' },
    );
    assert.deepEqual(entry.deps.map((item) => [item.name, item.package, item.kind, item.registry]), [
      ['base', 'fx-core', 'normal', null],
      ['serde', undefined, 'build', CRATES_IO_SOURCE],
      ['other', undefined, 'dev', 'sparse+https://example.invalid/'],
    ]);
    assert.equal(entry.deps[1].target, 'cfg(unix)');
    assert.equal(entry.deps[1].default_features, false);
    assert.deepEqual([entry.yanked, entry.links, entry.rust_version, entry.cksum], [false, 'fx', '1.90', 'c']);
  });
});

describe('add', () => {
  it('writes crates, index lines and provenance, then is a no-op', () => {
    const dir = registry();
    const packages = [pkg('fx-core', '1.0.0-dev.1'), pkg('fx-extra', '1.0.0-dev.1')];
    const result = add(dir, 'v1.0.0-dev.1', packages, { now: new Date('2026-01-02T03:04:05.678Z') });
    assert.equal(result.added.length, 2);
    const [entry] = lines(dir, 'fx-core');
    assert.equal(entry.pubtime, '2026-01-02T03:04:05Z');
    assert.equal(entry.cksum, createHash('sha256').update('fx-core-1.0.0-dev.1').digest('hex'));
    assert.equal(JSON.parse(readFileSync(join(dir, 'provenance.jsonl'), 'utf8')).commit, COMMIT);
    verifyRegistry(dir);

    const before = snapshot(dir);
    assert.equal(add(dir, 'v1.0.0-dev.1', packages).skipped, true);
    assert.deepEqual(snapshot(dir), before);
  });

  it('adds nothing when one crate of a tag fails a check', () => {
    const good = pkg('fx-core', '1.0.0');
    const bad = [
      [pkg('fx-extra', '1.0.1'), /expected 1\.0\.0/],
      [pkg('fx-extra', '1.0.0', { publish: null }), /in publish/],
      [pkg('fx-config', '1.0.0'), /not listed/],
      [pkg('fx-extra', '1.0.0', { dependencies: [dep('x', { registry: 'sparse+https://o/' })] }), /another registry/],
      [pkg('fx-extra', '1.0.0', { dependencies: [dep('fx-config')] }), /must come from registry/],
      [
        pkg('fx-extra', '1.0.0', { dependencies: [dep('fx-core', { registry: INDEX, req: '=1.0.0-dev.1' })] }),
        /pre-release/,
      ],
    ];
    for (const [item, pattern] of bad) {
      const dir = registry();
      rejectsWithoutWriting(dir, pattern, () => add(dir, 'v1.0.0', [good, item]));
    }
  });

  it('allows a pre-release requirement in a dev release', () => {
    const dependencies = [dep('fx-core', { registry: INDEX, req: '=1.0.0-dev.1' })];
    add(registry(), 'v1.0.0-dev.1', [pkg('fx-extra', '1.0.0-dev.1', { dependencies })]);
  });

  it('refuses a published version, ignoring build metadata, and a taken crate path', () => {
    const dir = registry();
    mkdirSync(join(dir, 'fx/-c'), { recursive: true });
    writeFileSync(join(dir, indexPath('fx-core')), '{"name":"fx-core","vers":"1.0.0+build","yanked":false}\n');
    rejectsWithoutWriting(dir, /already published/, () => add(dir, 'v1.0.0', [pkg('fx-core', '1.0.0')]));
    const other = registry();
    mkdirSync(join(other, 'crates/fx-core/1.0.0'), { recursive: true });
    writeFileSync(join(other, 'crates/fx-core/1.0.0/fx-core-1.0.0.crate'), 'x');
    rejectsWithoutWriting(other, /already exists/, () => add(other, 'v1.0.0', [pkg('fx-core', '1.0.0')]));
  });

  it('refuses a .crate over 10 MB, an empty artifact and a bad commit', () => {
    const dir = registry();
    const packages = [pkg('fx-core', '1.0.0')];
    rejectsWithoutWriting(dir, /larger than 10 MB/, () =>
      add(dir, 'v1.0.0', packages, { data: Buffer.alloc(MAX_CRATE_BYTES + 1) }),
    );
    rejectsWithoutWriting(dir, /no \.crate file/, () => add(dir, 'v1.0.0', []));
    rejectsWithoutWriting(dir, /invalid commit/, () => add(dir, 'v1.0.0', packages, { commit: 'main' }));
    add(dir, 'v1.0.0', packages, { data: Buffer.alloc(MAX_CRATE_BYTES) });
  });

  it('yanks dev versions of a release and lower, and keeps later ones', () => {
    const dir = registry();
    for (const version of ['0.9.0-dev.1', '1.0.0-dev.1', '1.1.0-dev.1']) {
      add(dir, `v${version}`, [pkg('fx-core', version)]);
    }
    add(dir, 'v1.0.0', [pkg('fx-core', '1.0.0')]);
    assert.deepEqual(lines(dir, 'fx-core').map((entry) => [entry.vers, entry.yanked]), [
      ['0.9.0-dev.1', true],
      ['1.0.0-dev.1', true],
      ['1.1.0-dev.1', false],
      ['1.0.0', false],
    ]);
    add(dir, 'v1.0.0-dev.2', [pkg('fx-core', '1.0.0-dev.2')]);
    assert.equal(lines(dir, 'fx-core').at(-1).yanked, true);
  });
});

describe('yank and unyank', () => {
  it('changes only yanked and reports a missing version', async () => {
    const dir = registry();
    add(dir, 'v1.0.0', [pkg('fx-core', '1.0.0')]);
    await main(['yank', 'fx-core@1.0.0', '--dir', dir]);
    assert.equal(lines(dir, 'fx-core')[0].yanked, true);
    assert.equal(setYanked(dir, 'fx-core@1.0.0', true), false);
    await main(['unyank', 'fx-core@1.0.0', '--dir', dir]);
    assert.equal(lines(dir, 'fx-core')[0].yanked, false);
    assert.throws(() => setYanked(dir, 'fx-core@2.0.0', true), /not published/);
    assert.throws(() => setYanked(dir, '../x@1.0.0', true), /invalid crate name/);
    assert.throws(() => setYanked(dir, 'fx-core', true), /name@version/);
  });
});

describe('verify', () => {
  function committed() {
    const dir = registry();
    add(dir, 'v1.0.0-dev.1', [pkg('fx-core', '1.0.0-dev.1')]);
    git(dir, 'init', '--quiet', '-b', 'registry');
    commitAll(dir);
    return dir;
  }
  const indexFile = (dir) => join(dir, indexPath('fx-core'));
  const crate = (dir) => join(dir, 'crates/fx-core/1.0.0-dev.1/fx-core-1.0.0-dev.1.crate');
  const edit = (file, change) => writeFileSync(file, change(readFileSync(file, 'utf8')));

  it('accepts appends and a changed yanked flag', async () => {
    const dir = committed();
    add(dir, 'v1.0.0', [pkg('fx-core', '1.0.0')]);
    await main(['verify', '--dir', dir, '--against', 'HEAD']);
  });

  const cases = [
    ['an edited index line', /line 1 of/, (dir) => edit(indexFile(dir), (text) => text.replace('"1.90"', '"1.91"'))],
    [
      'a removed index line',
      /without an index line|removed/,
      (dir) => rmSync(indexFile(dir)),
    ],
    [
      'a republished crate',
      /changed: crates/,
      (dir) => {
        writeFileSync(crate(dir), 'other');
        const cksum = createHash('sha256').update('other').digest('hex');
        for (const file of [indexFile(dir), join(dir, 'provenance.jsonl')]) {
          edit(file, (text) => text.replace(/"cksum":"[0-9a-f]+"/, `"cksum":"${cksum}"`));
        }
      },
    ],
    ['a changed provenance line', /line 1 of provenance/, (dir) =>
      edit(join(dir, 'provenance.jsonl'), (text) => text.replace(COMMIT, 'b'.repeat(40)))],
    ['a changed config.json', /changed: config\.json/, (dir) => edit(join(dir, 'config.json'), (text) => `${text}\n`)],
  ];
  for (const [title, pattern, change] of cases) {
    it(`refuses ${title}`, () => {
      const dir = committed();
      change(dir);
      assert.throws(() => verifyRegistry(dir, 'HEAD'), pattern);
    });
  }

  it('refuses inconsistent content without a ref', () => {
    let dir = committed();
    writeFileSync(crate(dir), 'other');
    assert.throws(() => verifyRegistry(dir), /checksum mismatch/);
    dir = committed();
    appendFileSync(indexFile(dir), readFileSync(indexFile(dir)));
    assert.throws(() => verifyRegistry(dir), /listed twice/);
    dir = committed();
    mkdirSync(dirname(join(dir, 'crates/x/1.0.0/x.crate')), { recursive: true });
    writeFileSync(join(dir, 'crates/x/1.0.0/x.crate'), 'x');
    assert.throws(() => verifyRegistry(dir), /without an index line/);
  });
});

describe('command line', () => {
  it('rejects unknown commands and missing options', async () => {
    await assert.rejects(main(['nope']), /expected a command/);
    await assert.rejects(main(['add', '--dir', 'x']), /--repo is required/);
  });
});
