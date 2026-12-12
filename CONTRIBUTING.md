# Contributing

## Toolchain

- **Node** `22` (see `.nvmrc`; at least 22.22.3, required by Angular 22, commitlint and the build
  tools). `nvm use`, `fnm use` and Volta pick it up on macOS/Linux/Windows; **nvm-windows** does
  not read `.nvmrc`: run `nvm install 22` and `nvm use 22`. CI reads the same file. `engines.node` (`>=18`) is what
  *consumers* need for the `native-download-proxy` CLI; `devEngines` is what contributors need.
- **npm** `10.9+` (`packageManager` field). Commit `package-lock.json`.
- **Any OS:** npm scripts call Node tools only (no POSIX commands), and `.gitattributes` keeps LF
  line endings in every checkout. For e2e environment variables in PowerShell or cmd, see the
  README (Development).
- Dependencies are saved with **exact versions** (`.npmrc`: `save-exact=true`); updates arrive
  through Renovate pull requests (`renovate.json`): weekly, grouped by family (angular, react,
  lint, unit tests, release tooling, build), committed as `build(deps): …`. Dev-only patch/minor
  updates automerge when CI is green; majors, 0.x tools (tsdown, rolldown), Playwright and
  TypeScript always need a review.
- **Peer dependency ranges** are edited by hand, together with the CI `compat` job that tests the
  oldest supported versions (Angular 17.0, React 18.3).
- **Build:** tsdown (Rolldown). The size script and the e2e app bundling use Rolldown too: do not
  add a second bundler.

## Commit messages: Conventional Commits

Every commit follows [Conventional Commits 1.0](https://www.conventionalcommits.org/):

```
<type>(<scope>)!: <subject>

<body>

<footer>   e.g. BREAKING CHANGE: …, Closes #12
```

| Type       | Use for                                   | In CHANGELOG      | Version bump (≥ 1.0 / 0.x) |
| ---------- | ----------------------------------------- | ----------------- | -------------------------- |
| `feat`     | a new public capability                   | Features          | minor / patch              |
| `fix`      | a bug fix                                 | Bug Fixes         | patch / patch              |
| `perf`     | performance improvement                   | Performance       | patch / patch              |
| `security` | security hardening                        | Security          | patch / patch              |
| `revert`   | reverting a previous commit               | Reverts           | patch / patch              |
| `docs`     | documentation only                        | Documentation     | patch / patch              |
| `refactor`, `test`, `build`, `ci`, `chore`, `style` | no user-visible change | hidden | patch / patch |
| `!` or `BREAKING CHANGE:` footer | incompatible API change | flagged ⚠ BREAKING | **major** / **minor** |

Scopes (optional, others only warn): `core`, `sw`, `angular`, `react`, `cli`, `e2e`, `test`,
`docs`, `build`, `ci`, `deps`, `release`.

Examples:

```
feat(angular): add isNativeDownload() helper
fix(sw): do not forward Content-Length for encoded responses
feat(core)!: rename startTimeoutMs to timeoutMs

BREAKING CHANGE: `startTimeoutMs` is now `timeoutMs`.
```

`npm install` installs a Husky `commit-msg` hook that runs commitlint; CI lints every commit of a
pull request. Check the last commit manually with `npm run commitlint`.

## Versioning and changelog

The project follows [Semantic Versioning](https://semver.org/). Versions, `CHANGELOG.md` and tags
are produced from the commit history by
[commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version)
(config in `.versionrc.json`); never edit the version or the changelog by hand.

```sh
npm run release:dry     # preview the next version and changelog entry
npm run release         # bump from commits since the last v* tag, update CHANGELOG.md,
                        # commit "chore(release): vX.Y.Z" and tag vX.Y.Z
npm run release:minor   # force a bump (also :patch, :major)
npm run release:pre     # prerelease, e.g. 0.2.0-0
git push --follow-tags origin <branch> && npm publish
```

The release runs typecheck, lint, unit tests, build and size budgets first and aborts on failure.

While the version is `0.x`, breaking changes bump the **minor** and features the **patch**
(SemVer §4: the public API is not yet stable). Leave 0.x deliberately with
`npx commit-and-tag-version --release-as 1.0.0`.
