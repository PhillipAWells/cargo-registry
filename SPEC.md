# Specification

A static Cargo sparse registry at `sparse+https://cargo-registry.pragma-once.net/`.

## 1. Constraints

- Tagging and releasing a public source repository is enough to get its crates into the registry. No long-lived token exists.
- A published version never changes and is never removed. Only `yanked` changes.
- Only the repositories in `sources.json`, and only the crate names listed for each.
- The registry URL, crate names, versions and download paths are permanent.
- Nothing goes to crates.io, and no private code goes into the registry.
- No npm dependencies.

## 2. Mechanism

```text
source repo: tag vX.Y.Z[-dev.N] -> release workflow (ancestry, versions, tests) -> GitHub release
publish.yml (hourly, or a manual run) pulls:
  plan    : listed repos, released tags that are not yet in provenance.jsonl
  per tag, one at a time (ingest.yml):
    package : check out tag, stamp version, cargo package --no-verify   (contents: read, runs no source code)
    verify  : same commit, cargo package --all-features                 (contents: read, runs source code)
    publish : add .crate files and index lines, commit to `registry`    (contents: write, runs no source code)
  site, deploy : upload the `registry` branch to GitHub Pages
```

The registry pulls, so no source repository needs a credential for it.

## 3. Layout

`main` and `dev` hold `sources.json`, the generator `scripts/registry.mjs`, its tests and the workflows.

`registry` is an orphan branch and the site root. Only the workflows write it.

```text
config.json       {"dl":"https://cargo-registry.pragma-once.net/crates/{crate}/{version}/{crate}-{version}.crate"}
pa/we/<name>      one JSON line per version (paths: 1/a, 2/ab, 3/a/abc, ab/cd/abcd...)
crates/<name>/<version>/<name>-<version>.crate
provenance.jsonl  {"repo","tag","commit","crates":[{"name","vers","cksum"}]} per ingested tag
index.html        short explanation
.gitattributes    * -text
```

`config.json` has no `api` key, so `cargo publish` cannot target the registry. Crate names are lower case.

`sources.json` is `{ "sources": [{ "repo", "crates", "skip" }] }`. `skip` lists tags that can never be ingested, because source tags cannot be moved.

## 4. Checks before a tag is ingested

All must pass. A tag is ingested completely or not at all.

| # | Check | Command |
| --- | --- | --- |
| 1 | The repository is in `sources.json` and GitHub reports it public | `plan` (listed also: `stamp`, `add`) |
| 2 | The tag matches `vX.Y.Z` or `vX.Y.Z-dev.N` and has a non-draft GitHub release | `plan` (tag format also: `stamp`, `add`) |
| 3 | The checkout is the tagged commit, an ancestor of `main` (release) or `dev` (dev release) | `stamp` |
| 4 | Committed versions of publishable members are `X.Y.Z`. After stamping, each has the tag's version and requires the other members at exactly it | `stamp` |
| 5 | Packaged members are those with `"pawells"` in `publish`; each name is in the source's `crates` | `stamp`, `add` |
| 6 | Each dependency is from crates.io or this registry. A name listed anywhere in `sources.json` must be from this registry, against dependency confusion | `stamp`, `add` |
| 7 | A release crate has no pre-release requirement on a crate of this registry | `add` |
| 8 | No entry for that name and version exists (build metadata ignored), the `.crate` path is free and the `.crate` is at most 10 MB | `add` |
| 9 | The `--all-features` verify build succeeds. Without the flag, a crate without default features builds almost nothing | `verify` job |

## 5. Versions and packaging

- Sources commit `X.Y.Z`; a dev tag stamps `X.Y.Z-dev.N`.
- Stamping rewrites the `version` line of `[package]` or `[workspace.package]`, and `version = "=X.Y.Z"` on lines with `path =`. `cargo metadata` then proves the result, so another manifest layout fails instead of publishing something wrong.
- Members of a workspace are packaged together with `cargo package --workspace --registry pawells`, which resolves unpublished members against each other. Members that are not publishable are excluded.
- A dependency on another repository's crate resolves against the live site. If it is not deployed yet, the tag fails and the next run succeeds.
- Pending tags of one repository are ingested in version order, the release after its dev releases.

## 6. Index entry

From `cargo metadata --no-deps` on the unpacked `.crate`: `name`, `vers`, `deps` (`name` is the rename when present, then `package` is the real name; `req`, `features`, `optional`, `default_features`, `target`, `kind`, `registry`), `cksum` (SHA-256 of the file), `features`, `yanked`, `links`, `rust_version`, `pubtime`. A dependency of this registry has `registry: null`; a crates.io dependency has `https://github.com/rust-lang/crates.io-index`.

## 7. Immutability and yank

- The generator appends index lines and creates files; it rewrites a line only to change `yanked`.
- `verify` checks that index lines, `.crate` files, checksums and provenance agree. With `--against <ref>` it also fails when anything at `ref` was removed or changed other than `yanked`. It runs before every push and every deployment.
- A ruleset on `registry` blocks deletion and force-push.
- Ingesting `vX.Y.Z` yanks that crate's dev versions of `X.Y.Z` and lower. A dev version ingested after such a release is added yanked. Locked builds keep working.

## 8. Generator

`node scripts/registry.mjs <command>`; every command takes `--index <url>`, by default the URL above. Errors exit 1.

| Command | Does |
| --- | --- |
| `init --dir <registry>` | Writes an empty registry tree |
| `plan --dir <registry> --sources <file> [--api <url>]` | Prints `tags=[{"repo","tag"}]`; exits 1 after that if a source cannot be read or is not public |
| `stamp --source <checkout> --repo <owner/name> --tag <tag> --sources <file>` | Checks 3 to 6, stamps the checkout, prints `commit`, `version` and `exclude` |
| `add --dir <registry> --repo --tag --commit --crates <dir> --sources <file>` | Adds every `.crate` in the directory, or nothing; a no-op for a tag already in provenance |
| `yank <name@version> --dir <registry>`, `unyank` | Sets `yanked` |
| `verify --dir <registry> [--against <ref>]` | Section 7 |

`plan` reads `GITHUB_TOKEN`. When `GITHUB_OUTPUT` is set, `plan` and `stamp` also write their values there.

## 9. Workflows

`publish.yml` runs hourly and on `workflow_dispatch` (`dry-run`, `yank`, `unyank`), one run at a time. Only `main` writes; another branch can do a dry run. It calls `ingest.yml` for each pending tag, one at a time, and a failed tag does not stop the others. It deploys when the run changed `registry`, a yank input was given, or the live `provenance.jsonl` differs from the branch.

Isolation in `ingest.yml`:

- Cargo runs from an empty directory with `--manifest-path`, `RUSTUP_TOOLCHAIN=stable` and a target directory outside the checkout, so a tagged `.cargo/config.toml`, `rust-toolchain.toml` or `target` directory has no effect.
- The registry is set with `CARGO_REGISTRIES_PAWELLS_INDEX`.
- `publish` downloads the artifact of `package` by artifact ID.
- No job restores a cache. Jobs that can write use only `actions/*` actions.

## 10. Limits

- A tag that can never pass makes every run fail until it is added to `skip`.
- A dev release removed from GitHub before the registry ran is not ingested.
- A verify build that needs system libraries the runner lacks fails; add the install step to `ingest.yml`.
- The checks prove origin, not intent: a malicious commit in a listed repository is published, and can only be yanked.
- A bad version can only be yanked. Its contents and URL stay public.
- GitHub Pages: 1 GB site, 100 GB a month (soft).
