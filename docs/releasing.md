# Releasing

Every `@tideline/*` package, `tideline-django` and `tideline/laravel` ship at one version (D18), and nothing publishes unless the conformance suite passes on the reference server and every adapter. A release is one workflow run, `.github/workflows/release.yml`, that Ollie approves.

```mermaid
flowchart LR
  A[PRs into beta, each with a changeset] --> B[version PR: pnpm changeset version]
  B --> C[beta → main PR]
  C --> D[tag vX.Y.Z on main]
  D --> E{release env: Ollie approves}
  E --> F[gate] --> G[publish npm + PyPI + Packagist split] --> H[GitHub release] --> I[install back from the registries]
```

## End to end

1. **Changesets.** Every PR into `beta` that changes a package carries a changeset (`pnpm changeset`, one line for the changelog). Until 1.0: a protocol-breaking change bumps the minor, anything else the patch.
2. **The version PR.** On a branch from `beta` named `release/vX.Y.Z` (the changeset check skips `release/*`), run `pnpm changeset version`. It moves every package and `tideline-django` (`pyproject.toml`, `uv.lock`) to the new version and writes the entry into the root `CHANGELOG.md` under `## X.Y.Z`. PR it into `beta`; never edit a version by hand.
3. **beta to main.** PR `beta` into `main` and merge it.
4. **The tag.** On the merged `main` commit: `git tag vX.Y.Z && git push origin vX.Y.Z`. The tag must be `v` plus the packages' version; the workflow refuses anything else, a commit not on `main`, packages at different versions (`node scripts/release.ts check`), and a version with no changelog entry.
5. **The approval.** The run waits on the `release` environment. Approve it in the run's page (Review deployments). It then runs, in order, stopping at the first failure:
   - install (`pnpm bootstrap`), build, `pnpm pack:check`, unit tests;
   - the conformance suite against the reference server, the Django adapter (in-process and on Redis), the Drizzle adapter, the Supabase adapter (its demo on a local stack, `supabase start`) and the Laravel adapter (its demo in Docker);
   - the demo browser test on all three backends;
   - `pnpm publish -r --access public` (every non-private package but `@tideline/laravel`) and `uv build` + `uv publish` (`tideline-django`), both by OIDC trusted publishing, no stored tokens; npm provenance when the repo is public;
   - Packagist: `node scripts/release.ts split-laravel` pushes `adapters/laravel`, alone at the root (`git subtree split`), to the read-only split repo `oliversignorini/tideline-laravel`: its `main` and the tag `vX.Y.Z`. Packagist reads that repo, so `tideline/laravel` takes the version from the tag (`composer.json` carries none, as Packagist asks). The split is rebuilt from the same history each time, so `main` fast-forwards and a re-run pushes nothing new; `@tideline/laravel`'s `package.json` only holds the shared version and its `prepublishOnly` refuses npm. **Skipped, with a warning on the run, while the `release` environment has no `LARAVEL_SPLIT_DEPLOY_KEY`** (the Packagist setup below is not done yet): npm and PyPI still release, `tideline/laravel` does not. Once the key is set, dispatch the run with `dry_run` off on the latest tag to publish it;
   - the GitHub release `vX.Y.Z`, its body the changelog entry;
   - `node scripts/pack-check.ts --registry X.Y.Z`: the same pack check, on the tarballs and wheel just published, fetched back from npm and PyPI into a scratch app.
6. **The install guides.** Once the run is green: Actions → init-e2e → Run workflow, on `main`, `published` set to `X.Y.Z`. It runs `docs/install/keel.md` and `skiff.md` as written on fresh clones of the templates (`TIDELINE_PUBLISHED`): each guide's install block from npm and PyPI at that version, then `pnpm dlx @tideline/cli@X.Y.Z init`, the hooks and a sync. A failure means a guide no longer installs: fix the guide, or ship the next patch.

A failure after a partial publish: re-run the run, or dispatch it with `dry_run` off on the tag ref. The publish steps skip what is already published (`uv publish --check-url`; the split push is a no-op at the same commit) and the GitHub release step keeps a release that already exists, so the rest goes out at the same version. If the published code itself is wrong, fix forward with a new patch version.

## Dry run

Actions → release → Run workflow, on `main`, `dry_run` ticked (the default). Every gate runs; the publish steps run with `--dry-run` (the log shows `Skip publishing … (dry run)`, `Checking … against https://upload.pypi.org/legacy/`, and the split push's `* [new tag] … -> vX.Y.Z`, which still proves the deploy key); the GitHub release and the install check are skipped. It still needs the approval and a changelog entry for the current version.

## One-time setup (#80)

- npm: the `@tideline` org; each package's first publish by hand, then a trusted publisher per package (repo `oliversignorini/tideline`, workflow `release.yml`, environment `release`).
- PyPI: a (pending) trusted publisher for `tideline-django`, same repo, workflow and environment.
- Packagist (#109, not done yet: releases skip it until the secret exists): a public repo `oliversignorini/tideline-laravel` created with no commit (no README: the first push sets its `main`) (read-only: say so in its description; never commit to it), a deploy key on it with write access whose private half is the `release` environment's secret `LARAVEL_SPLIT_DEPLOY_KEY`, and after the first push the package submitted on packagist.org from that repo, with the GitHub hook so each tag shows up.
- GitHub: the `release` environment with Ollie as required reviewer. Its deployment rule must allow the `v*` **tags** as well as `main` (a tag run's ref is the tag, not a branch); the workflow itself checks the commit is on `main`.

## Yanking a bad release

A yanked version number is **never reused**: both registries refuse it forever, and a lockfile somewhere may already name it. Ship the fix as the next patch.

- **npm**: deprecate, don't unpublish: `npm deprecate @tideline/<pkg>@X.Y.Z "broken: use X.Y.Z+1"` for each package (all six on npm share the version). `npm unpublish` works only within 72 hours and with no dependents, and still burns the number. Point `latest` back if needed: `npm dist-tag add @tideline/<pkg>@<good> latest`.
- **Packagist**: tags in the split repo stay; mark the version abandoned or broken in its release notes and ship the next patch. Never move or delete a pushed tag: Composer caches it.
- **PyPI**: on pypi.org, Manage → `tideline-django` → Releases → X.Y.Z → Options → **Yank**, with the reason. Pip skips a yanked version unless it is pinned exactly. Delete only if it must vanish; the number stays burned either way.
- **GitHub**: edit the release to say it was yanked and why; keep the tag.
