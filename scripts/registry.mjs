// Generator of the static Cargo sparse registry; see SPEC.md.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_INDEX = 'sparse+https://cargo-registry.pragma-once.net/';
export const REGISTRY = 'pawells';
export const MAX_CRATE_BYTES = 10 * 1024 * 1024;
const CRATES_IO = 'https://github.com/rust-lang/crates.io-index';
const NAME = /^[a-z][a-z0-9_-]*$/;
const TAG = /^v(\d+\.\d+\.\d+)(?:-dev\.(\d+))?$/;
const PROVENANCE = 'provenance.jsonl';
// Files of the registry branch that are neither index files nor crates.
const FIXED = ['config.json', 'index.html', '.gitattributes', PROVENANCE];

export class RegistryError extends Error {}

function ensure(condition, message) {
  if (!condition) throw new RegistryError(message);
}

export function parseTag(tag) {
  const match = TAG.exec(tag);
  if (!match) return null;
  const [, base, dev] = match;
  return { base, dev: dev === undefined ? null : Number(dev), version: tag.slice(1) };
}

function requireTag(tag) {
  const parsed = parseTag(tag);
  ensure(parsed, `tag "${tag}" is not vX.Y.Z or vX.Y.Z-dev.N`);
  return parsed;
}

function compareBase(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

const withoutBuild = (version) => version.split('+')[0];

export function indexPath(name) {
  ensure(NAME.test(name), `invalid crate name "${name}" (lower case only)`);
  if (name.length <= 2) return `${name.length}/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

export function cratePath(name, version) {
  return `crates/${name}/${version}/${name}-${version}.crate`;
}

function baseUrl(index) {
  ensure(/^sparse\+https?:\/\/.+\/$/.test(index), `invalid index URL "${index}"`);
  return index.slice('sparse+'.length);
}

export function parseSources(text) {
  const { sources } = JSON.parse(text);
  ensure(Array.isArray(sources) && sources.length > 0, 'sources.json has no sources');
  for (const source of sources) {
    ensure(/^[\w.-]+\/[\w.-]+$/.test(source.repo ?? ''), `invalid repository "${source.repo}"`);
    ensure(Array.isArray(source.crates) && source.crates.every((name) => NAME.test(name)),
      `invalid crate names for ${source.repo}`);
    ensure(Array.isArray(source.skip ?? []), `skip of ${source.repo} is not an array`);
  }
  return sources;
}

function sourceOf(sources, repo) {
  const source = sources.find((candidate) => candidate.repo === repo);
  ensure(source, `${repo} is not in sources.json`);
  return source;
}

const allNames = (sources) => new Set(sources.flatMap((source) => source.crates));

function readLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
}

const readJsonLines = (file) => readLines(file).map((line) => JSON.parse(line));

function writeJsonLines(file, values) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, values.map((value) => `${JSON.stringify(value)}\n`).join(''));
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// init

export function initRegistry(dir, index = DEFAULT_INDEX) {
  const base = baseUrl(index);
  ensure(!existsSync(join(dir, 'config.json')), `${dir} already holds a registry`);
  mkdirSync(dir, { recursive: true });
  const files = {
    'config.json': `${JSON.stringify({ dl: `${base}crates/{crate}/{version}/{crate}-{version}.crate` })}\n`,
    [PROVENANCE]: '',
    '.gitattributes': '* -text\n',
    'index.html': `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Cargo registry</title>
<h1>Cargo registry</h1>
<p>A static Cargo sparse registry. Add it to <code>.cargo/config.toml</code>:</p>
<pre>[registries.${REGISTRY}]
index = "${index}"</pre>
</html>
`,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}

// plan

async function allReleases(api, repo) {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const batch = await api(`repos/${repo}/releases?per_page=100&page=${page}`);
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
}

function compareTags(a, b) {
  const left = parseTag(a);
  const right = parseTag(b);
  // A release sorts after the dev releases of the same version.
  return compareBase(left.base, right.base) || (left.dev ?? Infinity) - (right.dev ?? Infinity);
}

// Checks 1 and 2: listed, public, and a non-draft release with a matching tag.
export async function planTags({ sources, provenance, api }) {
  const tags = [];
  const problems = [];
  for (const { repo, skip = [] } of sources) {
    try {
      const info = await api(`repos/${repo}`);
      ensure(info.private === false, `${repo} is not public`);
      const done = new Set(provenance.filter((entry) => entry.repo === repo).map((entry) => entry.tag));
      const pending = (await allReleases(api, repo))
        .filter((release) => release.draft === false && parseTag(release.tag_name))
        .map((release) => release.tag_name)
        .filter((tag) => !done.has(tag) && !skip.includes(tag))
        .sort(compareTags);
      tags.push(...pending.map((tag) => ({ repo, tag })));
    } catch (error) {
      problems.push(`${repo}: ${error.message}`);
    }
  }
  return { tags, problems };
}

// stamp

function cargoMetadata(manifest, index) {
  // An empty directory: no .cargo/config.toml or rust-toolchain.toml of the
  // source can choose the compiler or the registry.
  const cwd = mkdtempSync(join(tmpdir(), 'registry-cwd-'));
  try {
    const args = ['metadata', '--no-deps', '--format-version', '1', '--manifest-path', resolve(manifest)];
    const env = {
      ...process.env,
      RUSTUP_TOOLCHAIN: 'stable',
      [`CARGO_REGISTRIES_${REGISTRY.toUpperCase()}_INDEX`]: index,
    };
    const options = { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
    return JSON.parse(execFileSync('cargo', args, options));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const isPublishable = (pkg) => pkg.publish?.includes(REGISTRY) === true;

// Rewrites the version line of [package] and [workspace.package], and exact
// requirements on lines that declare a path dependency.
export function stampText(text, from, to) {
  const quoted = from.replaceAll('.', '\\.');
  const version = new RegExp(`^(\\s*version\\s*=\\s*)"${quoted}"`);
  const exact = new RegExp(`\\bversion(\\s*=\\s*)"=${quoted}"`);
  let section = '';
  return text
    .split('\n')
    .map((line) => {
      const header = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
      if (header) section = header[1];
      if (section === 'package' || section === 'workspace.package') {
        line = line.replace(version, `$1"${to}"`);
      }
      if (/\bpath\s*=/.test(line)) line = line.replace(exact, `version$1"=${to}"`);
      return line;
    })
    .join('\n');
}

// Checks 4, 5 and 6 on the metadata of a stamped workspace.
export function checkStamped({ metadata, version, source, sources, index }) {
  const members = metadata.packages;
  const publishable = members.filter(isPublishable);
  ensure(publishable.length > 0, `no member has "${REGISTRY}" in publish`);
  const listed = allNames(sources);
  const memberNames = new Set(members.map((pkg) => pkg.name));
  const published = new Set(publishable.map((pkg) => pkg.name));

  for (const pkg of publishable) {
    ensure(source.crates.includes(pkg.name), `${pkg.name} is not listed for ${source.repo}`);
    ensure(pkg.version === version, `${pkg.name} has version ${pkg.version}, expected ${version}`);
    for (const dep of pkg.dependencies) {
      // Cargo strips a path dev-dependency without a requirement.
      if (dep.path && dep.kind === 'dev' && dep.req === '*') continue;
      if (listed.has(dep.name)) {
        ensure(dep.registry === index, `${pkg.name}: ${dep.name} must use registry "${REGISTRY}"`);
      }
      if (dep.path && memberNames.has(dep.name)) {
        ensure(published.has(dep.name), `${pkg.name} depends on unpublished member ${dep.name}`);
        ensure(dep.req === `=${version}`,
          `${pkg.name} requires ${dep.name} ${dep.req}, expected =${version}`);
      }
    }
  }
  return {
    packages: [...published].sort(),
    exclude: members.filter((pkg) => !isPublishable(pkg)).map((pkg) => pkg.name).sort(),
  };
}

function git(cwd, args, options = {}) {
  return execFileSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, stdio: 'pipe', ...options });
}

// Check 3: HEAD is the tagged commit, and on the branch that may release it.
export function checkCommit(dir, tag) {
  const { dev } = requireTag(tag);
  const branch = dev === null ? 'main' : 'dev';
  const commit = git(dir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tagged = git(dir, ['rev-parse', `refs/tags/${tag}^{commit}`], { encoding: 'utf8' }).trim();
  ensure(commit === tagged, `${tag} does not point at the checked out commit`);
  try {
    git(dir, ['merge-base', '--is-ancestor', commit, `refs/remotes/origin/${branch}`]);
  } catch {
    throw new RegistryError(`${tag} is not on ${branch}`);
  }
  return commit;
}

export function stampSource({ dir, repo, tag, sources, index = DEFAULT_INDEX, readMetadata = cargoMetadata }) {
  const source = sourceOf(sources, repo);
  const { base, version } = requireTag(tag);
  const commit = checkCommit(dir, tag);
  const manifest = join(dir, 'Cargo.toml');

  const before = readMetadata(manifest, index);
  const publishable = before.packages.filter(isPublishable);
  for (const pkg of publishable) {
    ensure(pkg.version === base, `${pkg.name} has committed version ${pkg.version}, expected ${base}`);
  }
  const manifests = new Set([resolve(manifest), ...before.packages.map((pkg) => resolve(pkg.manifest_path))]);
  for (const file of manifests) {
    const text = readFileSync(file, 'utf8');
    const stamped = stampText(text, base, version);
    if (stamped !== text) writeFileSync(file, stamped);
  }

  const metadata = readMetadata(manifest, index);
  return { commit, version, ...checkStamped({ metadata, version, source, sources, index }) };
}

// add

// The metadata of the only package in a .crate file.
function readCrate(file, stem, index) {
  const directory = mkdtempSync(join(tmpdir(), 'registry-crate-'));
  try {
    copyFileSync(file, join(directory, 'package.crate'));
    // Relative names: GNU tar reads "C:" in a path as a host name.
    execFileSync('tar', ['-xzf', 'package.crate'], { cwd: directory });
    return cargoMetadata(join(directory, stem, 'Cargo.toml'), index).packages[0];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function indexEntry(pkg, { cksum, index, pubtime }) {
  return {
    name: pkg.name,
    vers: pkg.version,
    deps: pkg.dependencies.map((dep) => ({
      name: dep.rename ?? dep.name,
      req: dep.req,
      features: dep.features,
      optional: dep.optional,
      default_features: dep.uses_default_features,
      target: dep.target,
      kind: dep.kind ?? 'normal',
      registry: dep.registry === index ? null : (dep.registry ?? CRATES_IO),
      ...(dep.rename ? { package: dep.name } : {}),
    })),
    cksum,
    features: pkg.features,
    yanked: false,
    links: pkg.links,
    rust_version: pkg.rust_version,
    pubtime,
  };
}

// Checks 5 to 7 on one packaged crate.
function checkPackage({ pkg, version, release, source, sources, index }) {
  ensure(pkg.version === version, `${pkg.name} has version ${pkg.version}, expected ${version}`);
  ensure(isPublishable(pkg), `${pkg.name} does not have "${REGISTRY}" in publish`);
  ensure(source.crates.includes(pkg.name), `${pkg.name} is not listed for ${source.repo}`);
  const listed = allNames(sources);
  for (const dep of pkg.dependencies) {
    ensure(dep.registry === null || dep.registry === index,
      `${pkg.name}: ${dep.name} comes from another registry`);
    ensure(!listed.has(dep.name) || dep.registry === index,
      `${pkg.name}: ${dep.name} must come from registry "${REGISTRY}"`);
    ensure(!release || dep.registry !== index || !dep.req.includes('-'),
      `${pkg.name}: release requires a pre-release of ${dep.name} (${dep.req})`);
  }
}

// Adds every .crate file in `crates` for one tag, or nothing.
export function addTag({
  dir,
  sources,
  repo,
  tag,
  commit,
  crates,
  index = DEFAULT_INDEX,
  now = new Date(),
  read = readCrate,
}) {
  const source = sourceOf(sources, repo);
  const { base, dev, version } = requireTag(tag);
  ensure(/^[0-9a-f]{40}$/.test(commit), `invalid commit "${commit}"`);
  ensure(existsSync(join(dir, 'config.json')), `${dir} is not a registry`);

  const provenance = readJsonLines(join(dir, PROVENANCE));
  if (provenance.some((entry) => entry.repo === repo && entry.tag === tag)) {
    return { added: [], skipped: true };
  }

  const files = readdirSync(crates).filter((name) => name.endsWith('.crate')).sort();
  ensure(files.length > 0, `no .crate file in ${crates}`);
  const pubtime = now.toISOString().replace(/\.\d+Z$/, 'Z');

  // Everything is checked before anything is written.
  const staged = files.map((file) => {
    const data = readFileSync(join(crates, file));
    ensure(data.length <= MAX_CRATE_BYTES, `${file} is larger than 10 MB`);
    const stem = file.slice(0, -'.crate'.length);
    const pkg = read(join(crates, file), stem, index);
    checkPackage({ pkg, version, release: dev === null, source, sources, index });
    ensure(stem === `${pkg.name}-${pkg.version}`, `${file} holds ${pkg.name} ${pkg.version}`);

    const indexFile = join(dir, indexPath(pkg.name));
    const entries = readJsonLines(indexFile);
    ensure(!entries.some((entry) => withoutBuild(entry.vers) === withoutBuild(pkg.version)),
      `${pkg.name} ${pkg.version} is already published`);
    const target = join(dir, cratePath(pkg.name, pkg.version));
    ensure(!existsSync(target), `${cratePath(pkg.name, pkg.version)} already exists`);

    const entry = indexEntry(pkg, { cksum: sha256(data), index, pubtime });
    return { data, target, indexFile, entries, entry };
  });

  for (const { data, target, indexFile, entries, entry } of staged) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' });
    // Dev builds are obsolete once their version or a later one is released.
    const releases = entries
      .map((other) => parseTag(`v${withoutBuild(other.vers)}`))
      .filter((other) => other && other.dev === null);
    if (dev === null) {
      for (const other of entries) {
        const parsed = parseTag(`v${withoutBuild(other.vers)}`);
        if (parsed && parsed.dev !== null && compareBase(parsed.base, base) <= 0) other.yanked = true;
      }
    } else if (releases.some((other) => compareBase(base, other.base) <= 0)) {
      entry.yanked = true;
    }
    writeJsonLines(indexFile, [...entries, entry]);
  }
  const added = staged.map(({ entry }) => ({ name: entry.name, vers: entry.vers, cksum: entry.cksum }));
  appendFileSync(join(dir, PROVENANCE), `${JSON.stringify({ repo, tag, commit, crates: added })}\n`);
  return { added, skipped: false };
}

// yank and unyank

export function setYanked(dir, spec, yanked) {
  const match = /^([^@]+)@([0-9A-Za-z.+-]+)$/.exec(spec);
  ensure(match, `"${spec}" is not name@version`);
  const [, name, version] = match;
  const file = join(dir, indexPath(name));
  const entries = readJsonLines(file);
  const entry = entries.find((candidate) => candidate.vers === version);
  ensure(entry, `${name} ${version} is not published`);
  if (entry.yanked === yanked) return false;
  entry.yanked = yanked;
  writeJsonLines(file, entries);
  return true;
}

// verify

function listFiles(dir, prefix = '') {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((item) => {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (path === '.git') return [];
    ensure(item.isFile() || item.isDirectory(), `${path} is not a regular file`);
    return item.isDirectory() ? listFiles(dir, path) : [path];
  });
}

const blobId = (data) => createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');

// Every index line has its crate file and provenance entry, and the reverse.
function checkConsistency(dir) {
  const files = listFiles(dir);
  for (const name of FIXED) ensure(files.includes(name), `${name} is missing`);
  const published = new Map();
  const crates = new Set(files.filter((path) => path.startsWith('crates/')));
  const unclaimed = new Set(crates);
  for (const path of files) {
    if (FIXED.includes(path) || crates.has(path)) continue;
    for (const entry of readJsonLines(join(dir, path))) {
      const id = `${entry.name} ${entry.vers}`;
      ensure(indexPath(entry.name) === path, `${id} is in the wrong index file ${path}`);
      ensure(!published.has(withoutBuild(id)), `${id} is listed twice`);
      published.set(withoutBuild(id), entry.cksum);
      const crate = cratePath(entry.name, entry.vers);
      ensure(crates.has(crate), `${crate} is missing`);
      ensure(sha256(readFileSync(join(dir, crate))) === entry.cksum, `checksum mismatch: ${crate}`);
      unclaimed.delete(crate);
    }
  }
  ensure(unclaimed.size === 0, `crate files without an index line: ${[...unclaimed].join(', ')}`);

  const recorded = new Set();
  for (const { crates: list } of readJsonLines(join(dir, PROVENANCE))) {
    for (const { name, vers, cksum } of list) {
      const id = withoutBuild(`${name} ${vers}`);
      ensure(published.get(id) === cksum, `provenance does not match the index: ${id}`);
      recorded.add(id);
    }
  }
  ensure(recorded.size === published.size, 'an index line has no provenance');
}

const unyanked = (line) => {
  const { yanked, ...rest } = JSON.parse(line);
  return JSON.stringify(rest);
};

// Nothing that exists at `ref` may be removed or changed, other than `yanked`.
function checkImmutable(dir, ref) {
  ensure(!ref.startsWith('-'), `invalid ref "${ref}"`);
  const listing = git(dir, ['ls-tree', '-r', '-z', '--full-tree', ref], { encoding: 'utf8' });
  for (const record of listing.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [, , object] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (path === 'index.html') continue;
    const file = join(dir, path);
    ensure(existsSync(file), `removed: ${path}`);
    const data = readFileSync(file);
    if (blobId(data) === object) continue;
    ensure(!FIXED.includes(path) || path === PROVENANCE, `changed: ${path}`);
    ensure(!path.startsWith('crates/'), `changed: ${path}`);

    const before = git(dir, ['cat-file', 'blob', object], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const after = data.toString('utf8').split('\n').filter(Boolean);
    const same = path === PROVENANCE ? (line) => line : unyanked;
    before.forEach((line, position) => {
      ensure(position < after.length && same(line) === same(after[position]),
        `removed or changed line ${position + 1} of ${path}`);
    });
  }
}

export function verifyRegistry(dir, against) {
  checkConsistency(dir);
  if (against !== undefined) checkImmutable(dir, against);
}

// command line

function githubApi(base) {
  return async (path) => {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'cargo-registry' };
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetch(`${base}/${path}`, { headers });
    ensure(response.ok, `GitHub answered ${response.status} for ${path}`);
    return response.json();
  };
}

function setOutput(values) {
  for (const [name, value] of Object.entries(values)) {
    console.log(`${name}=${value}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

const COMMANDS = {
  init: {
    required: ['dir'],
    run: ({ dir, index }) => initRegistry(dir, index),
  },
  plan: {
    required: ['dir', 'sources'],
    async run({ dir, sources, api }) {
      const { tags, problems } = await planTags({
        sources,
        provenance: readJsonLines(join(dir, PROVENANCE)),
        api: githubApi(api),
      });
      setOutput({ tags: JSON.stringify(tags) });
      for (const problem of problems) console.log(`::error::${problem}`);
      if (problems.length > 0) process.exitCode = 1;
    },
  },
  stamp: {
    required: ['source', 'repo', 'tag', 'sources'],
    run({ source, repo, tag, sources, index }) {
      const result = stampSource({ dir: source, repo, tag, sources, index });
      setOutput({
        commit: result.commit,
        version: result.version,
        exclude: result.exclude.map((name) => `--exclude ${name}`).join(' '),
      });
    },
  },
  add: {
    required: ['dir', 'repo', 'tag', 'commit', 'crates', 'sources'],
    run({ dir, repo, tag, commit, crates, sources, index }) {
      const { added, skipped } = addTag({ dir, sources, repo, tag, commit, crates, index });
      if (skipped) console.log(`${repo} ${tag} is already in the registry`);
      for (const { name, vers } of added) console.log(`added ${name} ${vers}`);
    },
  },
  yank: {
    required: ['dir'],
    positional: true,
    run: ({ dir }, spec) => console.log(setYanked(dir, spec, true) ? `yanked ${spec}` : 'no change'),
  },
  unyank: {
    required: ['dir'],
    positional: true,
    run: ({ dir }, spec) => console.log(setYanked(dir, spec, false) ? `unyanked ${spec}` : 'no change'),
  },
  verify: {
    required: ['dir'],
    run({ dir, against }) {
      verifyRegistry(dir, against);
      console.log('registry verified');
    },
  },
};

const USAGE = `Usage: node scripts/registry.mjs <command> [options]
init   --dir <registry>
plan   --dir <registry> --sources <file> [--api <url>]
stamp  --source <checkout> --repo <owner/name> --tag <tag> --sources <file>
add    --dir <registry> --repo <owner/name> --tag <tag> --commit <sha> --crates <dir> --sources <file>
yank   <name@version> --dir <registry>
unyank <name@version> --dir <registry>
verify --dir <registry> [--against <ref>]
All commands: [--index <url>]`;

export async function main(args) {
  const [name, ...rest] = args;
  ensure(Object.hasOwn(COMMANDS, name ?? ''), `expected a command\n${USAGE}`);
  const command = COMMANDS[name];
  const text = ['dir', 'sources', 'source', 'repo', 'tag', 'commit', 'crates', 'against', 'api', 'index'];
  const options = Object.fromEntries(text.map((key) => [key, { type: 'string' }]));
  const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: true });
  for (const key of command.required) ensure(values[key] !== undefined, `--${key} is required`);
  ensure(positionals.length === (command.positional ? 1 : 0), `wrong arguments\n${USAGE}`);
  values.index ??= DEFAULT_INDEX;
  values.api ??= 'https://api.github.com';
  if (values.sources !== undefined) values.sources = parseSources(readFileSync(values.sources, 'utf8'));
  await command.run(values, positionals[0]);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`registry: ${error.message}`);
    process.exitCode = 1;
  }
}
