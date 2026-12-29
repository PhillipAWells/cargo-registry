# cargo-registry

<!-- >>> baseline -->
## Shared rules

- Do not commit on `main` or `dev`, except the first commit of a new repository. Work in a worktree on a `feature/` or `fix/` branch off `dev`, or a `hotfix/` branch off `main`.
- Use merge commits only. Merge hotfixes into both `main` and `dev`. Remove merged branches and worktrees.
- Merge into `main` only a commit that passed CI. Contributors who are not code owners use pull requests.
- Use Conventional Commits. Add no AI attribution or contributor credits.
- Run `sh scripts/check.sh` and pass it before pushing.
- Never use `--no-verify`, force-push or `git add -A`.
- Create release or dev release tags only when asked.
- Do not hand-edit `CHANGELOG.md`, files listed in `baseline.lock` or text between baseline markers.
- Update `README.md`, `SPEC.md` and `AGENTS.md` in the same change as the code they describe.
- Keep `AGENTS.md` to direct instructions. Point to documents by path.
- Never commit secrets.
- Read `CHANGELOG.md` and `git log` when you need history.
- Read `SPEC.md`, if present, before changing public behaviour.
- Read `docs/CONVENTIONS.md` before releasing, publishing, adding a dependency, or changing licensing, badges or repository settings.
<!-- <<< baseline -->

## Project

Public static Cargo sparse registry, served by GitHub Pages from the `registry` branch.

- This repository is public. Never add private information, private repository names, email addresses or machine-specific paths.
- Check: `sh scripts/check.sh` (Node 22 or later, stable Rust)
- Unit tests only: `node --test test/registry.test.mjs`
- Real cargo, end to end: `node --test test/e2e.test.mjs`
- Generator: `node scripts/registry.mjs <command>`; see `SPEC.md` section 8.
- Never edit, rebase or force-push the `registry` branch by hand; only the workflows write it.
- A published version is permanent. Change the generator or `sources.json` only with that in mind.
- Keep test fixtures free of `.js`, `.mjs` and `.cjs` files, which `node --test` would run.
- Add no npm dependencies.
- This repository has no release tags and no `release.yml`; `publish.yml` publishes from `main`.

## Read on demand

- `README.md`: before changing installation or usage.
- `SPEC.md`: before changing `scripts/`, `sources.json` or `.github/workflows/`.
