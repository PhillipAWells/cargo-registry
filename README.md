# cargo-registry

A public, static Cargo sparse registry for PhillipAWells crates, at `sparse+https://cargo-registry.pragma-once.net/`.

[![Dev checks](https://github.com/PhillipAWells/cargo-registry/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/PhillipAWells/cargo-registry/actions/workflows/ci.yml?query=branch%3Adev)
[![Publish](https://github.com/PhillipAWells/cargo-registry/actions/workflows/publish.yml/badge.svg)](https://github.com/PhillipAWells/cargo-registry/actions/workflows/publish.yml)
[![License](https://img.shields.io/github/license/PhillipAWells/cargo-registry)](LICENSE)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/PhillipAWells)](https://github.com/sponsors/PhillipAWells)

## Installation

Add the registry to your project's `.cargo/config.toml` and commit it:

```toml
[registries.pawells]
index = "sparse+https://cargo-registry.pragma-once.net/"
```

Then name the registry on each direct dependency. Nothing is published yet; once a version is, for example:

```toml
[dependencies]
pawells-core = { version = "4.0.0-dev.2", registry = "pawells" }
```

No token and no `cargo login` are needed, locally or in CI. Indirect dependencies are resolved from the index.

- A pre-release is matched only when the requirement names one.
- Commit `Cargo.lock`. A locked build keeps working after a version is yanked.
- A published version never changes and is never removed.

## Usage

The registry pulls: it looks for new releases of the repositories in [`sources.json`](sources.json) every hour, so no source repository holds a credential for it. To skip the wait, once the release run of the source has finished:

```sh
gh workflow run publish.yml -R PhillipAWells/cargo-registry
```

Add `-f dry-run=true` to package and verify the pending tags without committing or deploying.

### Adding a source

Add a line to `sources.json`. The repository must be public, and only the listed crate names are accepted:

```json
{ "repo": "PhillipAWells/example", "crates": ["pawells-example"], "skip": [] }
```

The source repository must:

1. Have the `.cargo/config.toml` above.
2. Set `publish = ["pawells"]` on the crates to publish, and `publish = false` on the other members.
3. Declare dependencies between its members in `[workspace.dependencies]`, each on one line, with the committed version: `pawells-x = { path = "crates/x", version = "=X.Y.Z", registry = "pawells" }`.
4. Depend on crates of other repositories with `version` and `registry`, never `git`.
5. Give each crate directory its own `LICENSE`, and check `description`, `readme` and `repository`: published metadata cannot be changed.
6. Read no build input from outside the crate directory.
7. Commit the version `X.Y.Z`, and publish a GitHub release for a tag `vX.Y.Z` on `main` or `vX.Y.Z-dev.N` on `dev`.

A tag that can never pass, for example because of a bad manifest, fails every run: add it to `skip` and release the next one.

### Yanking

A published version cannot be removed. Yank it so that new builds no longer select it:

```sh
gh workflow run publish.yml -R PhillipAWells/cargo-registry -f yank=pawells-core@4.0.0-dev.2
gh workflow run publish.yml -R PhillipAWells/cargo-registry -f unyank=pawells-core@4.0.0-dev.2
```

If the deployment of a yank fails, run the same command again. Publishing `X.Y.Z` yanks the dev versions of `X.Y.Z` and lower.

### Maintenance

- GitHub disables a scheduled workflow after 60 days without activity: `gh workflow enable publish.yml -R PhillipAWells/cargo-registry`.
- Check the repository with `sh scripts/check.sh` (Node 22 or later and stable Rust).
- [`SPEC.md`](SPEC.md) describes the checks, the layout and the workflows.

## License

[MIT](LICENSE)
