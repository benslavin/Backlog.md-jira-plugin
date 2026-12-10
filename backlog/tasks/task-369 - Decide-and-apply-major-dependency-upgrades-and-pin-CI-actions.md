---
id: TASK-369
title: Decide and apply major dependency upgrades and pin CI actions
status: Done
assignee:
  - '@claude'
created_date: '2026-12-10 14:01'
updated_date: '2026-12-10 14:34'
labels:
  - dependencies
dependencies:
  - TASK-368
priority: medium
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Several dependencies are one or more majors behind: pino 8 (latest 10), pino-pretty 10 (13), commander 12 (15), chalk 5 (6), biome 1.9 (2.x), typescript 5.9 (7.x), the Node type definitions 20 (26), bun-types 1.4.2 (1.4.5). Each needs its own decision against the Node >=20 engine and the code it touches. The release workflow uses actions/checkout@v4 by tag.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Each listed package is upgraded, or kept with the reason recorded in the notes (e.g. the Node type definitions stay on 20.x while engines is node >=20)
- [x] #2 Upgraded runtime packages (pino, pino-pretty, commander, chalk) keep CLI output, option parsing and logging unchanged, shown by the existing tests and a run of --help, status and sync --dry-run
- [x] #3 A biome 2 migration, if made, lands its config migration and reformatting in a commit separate from other changes
- [x] #4 The release workflow pins actions/checkout to a commit SHA
- [x] #5 A proposal for an audit and test CI job and for Dependabot or Renovate (npm, GitHub Actions, the MCP Atlassian image digest) is written in the notes; nothing is added without approval
- [x] #6 bun test, check, check:types and check:dist pass
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Capture before-output: --help of every command/subcommand, parse errors, and status/sync/push/pull --dry-run in an offline fixture (JSON and pino-pretty logging)
2. Per package: read upstream release notes, check engines against Node >=20 (incl. transitive deps of externals), check codebase usage
3. Upgrade chosen packages, relock bun.lock and package-lock.json, keep npm audit at 0
4. Compare after-output; restore Commander 12 behaviour where it changed parsing
5. Pin actions/checkout to the v4 commit SHA
6. Rebuild dist, run tests/check/check:types, CHANGELOG
7. Phase 2 (separate commit): biome 2 migrate + reformat
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
## Decisions (phase 1)

| Package | Before | Decision | Reason |
|---|---|---|---|
| pino | 8.21 | **10.4.0** | Only breaking changes are dropped Node versions (9: Node 14/16/19, 10: Node 18). All its deps declare Node >=20 or less (thread-stream 4: >=20). API used (`pino()`, `stdSerializers`, `transport`, `flush`, `level`) unchanged. External, so installed by users. |
| pino-pretty | 10.3 | **13.0.0 (`~13.0.0`)** | 11-13 breaking changes: drop Node 14/16, readable-stream replaced by built-in stream. 13.1+ depends on strip-json-comments ^5.0.2, whose 5.1.0 (Nov 2026) declares engines node >=22, so installing on Node 20 would print EBADENGINE (only pino-pretty's bin uses it, never the plugin). 13.0.0 keeps every installed prod dep within Node >=20. Revisit when engines moves to >=22. |
| commander | 12.1 | **14.0.3** | 15 requires Node >=22.12 (ESM-only). 13: excess command-arguments error by default -> `program.allowExcessArguments()` in src/cli.ts keeps the 12 behaviour (inherited by all subcommands, none use addCommand); multi-char short flags throw (none used). 14: requires Node >=20. Help now wraps at 80 instead of 79 columns when not a TTY (2 lines of root/create-issue help reflow); accepted as cosmetic. 14 gets security fixes until May 2027. |
| chalk | 5.6.2 | **kept 5.6.2** | 6.0 only breaking change is "Require Node.js 22". Bundled, but its engines would still warn and code may rely on Node 22. |
| @biomejs/biome | 1.9.4 | kept in phase 1 | Migration is phase 2 (own commit), see recommendation. |
| typescript | 5.9.3 | **7.0.2** | Native compiler. `tsc --noEmit` passes, checks the same 471 files as 5.9 (`--listFiles`), and reports a planted type error identically (TS2322). ~0.2s vs ~1.8s. tsconfig uses nothing removed in 6/7 (no baseUrl, node10 resolution, ES5 target, esModuleInterop false). Nothing uses the TS JS API (bun build bundles, biome lints). Platform binaries ship as optional deps for all common OS/arch. |
| @types/node | 20.19.43 | **kept 20.x** | Matches engines node >=20 so APIs newer than Node 20 do not type-check. tsc resolves the top-level 20.19.43 (verified with --listFiles); the nested 26.x under bun-types is not loaded. |
| bun-types | ^1.4.2 (locked 1.4.5) | **^1.4.5** | Already 1.4.5 in both lockfiles after TASK-368; range raised to match. |

actions/checkout: v4 tag -> v4.4.0, lightweight tag on commit 11d5960a326750d5838078e36cf38b85af677262 (verified via git/matching-refs and the commits API); pinned with `# v4.4.0`.

## Behaviour comparison

- `--help` of the root, every command and every subcommand (34 outputs), plus unknown command, unknown option, missing argument and excess arguments: identical except the 80-vs-79-column reflow in root and create-issue help. Excess arguments (`status extra args`, `map-assignees show extra`) are still ignored.
- Offline fixture (one task linked to FIX-1, no Jira credentials): `status`, `status --json`, `sync --dry-run`, `sync --dry-run --verbose`, `push --dry-run`, `pull --dry-run`, each with JSON logging and with NODE_ENV=development (pino-pretty): identical after normalising time/pid and the cli.ts line numbers in stack traces (4 lines added). Baseline was run twice to confirm it is deterministic.
- npm pack + install into a scratch project under Node 24: installed CLI help matches dev help; pino 10 + pino-pretty 13.0 pretty transport works from the bundle.

## Checks

- bun test: 876 pass, 0 fail. bun run check, check:types (tsc 7.0.2): pass.
- bun run build is deterministic (same hash on rebuild). check:dist compares with HEAD, so it passes once the rebuilt dist is committed.
- bun install --frozen-lockfile and npm ci succeed; npm audit: 0 vulnerabilities.
- Production deps scanned against Node 20.0.0 engines: no mismatches.

## Proposal: CI and dependency bots (not added, needs approval)

**CI job** (.github/workflows/ci.yml, on push to dev/main and pull_request; actions pinned by SHA like release.yml):
- matrix node 20 and 24 (20 = engines minimum, 24 = current LTS), plus oven-sh/setup-bun pinned to the bun version used locally (1.4.2)
- steps: `bun install --frozen-lockfile`, `npm ci` (proves both lockfiles agree), `bun run check`, `bun run check:types`, `bun test`, `bun run check:dist`, `npm audit --audit-level=moderate`
- on Node 20 only: `npm pack` and run the installed `backlog-jira --help` to catch externals (pino, pino-pretty) whose engines drift past Node 20
- optional weekly scheduled run of `npm audit` alone so new advisories show up without a push

**Dependabot** (.github/dependabot.yml), preferred over Renovate since it needs no app install:
- `npm` ecosystem, weekly, grouped minor/patch updates into one PR; majors one PR each; ignore majors that need Node 22 while engines is >=20 (chalk 6, commander 15) and keep @types/node on 20.x (`ignore: update-types: [version-update:semver-major]` for @types/node)
- Note Dependabot updates package-lock.json but not bun.lock (bun.lock support exists but is newer); each PR needs `bun install` to refresh bun.lock, or the CI job above fails it via `--frozen-lockfile`
- `github-actions` ecosystem, monthly: keeps SHA pins and their `# vX.Y.Z` comments current
- MCP Atlassian image digest: Dependabot cannot track a digest embedded in TypeScript. Renovate can, via a regex customManager on src (ghcr.io/sooperset/mcp-atlassian:<version>@sha256:<digest>) with datasource docker. If that matters, use Renovate for all three (npm incl. bun.lock, github-actions, the regex manager) instead of Dependabot; otherwise a small scheduled workflow that compares the pinned tag with the latest release and opens an issue.
- Either way, image bumps need the manual behaviour check done in TASK-367, so they should open PRs/issues, never auto-merge.

## Biome 2 (trial in a scratch copy, not applied)

- `biome migrate --write` (2.6.10) converts biome.json cleanly: files.ignore -> files.includes negations, organizeImports -> assist.actions.source.organizeImports.
- Biome 2.6 also formats Markdown: an unrestricted `check --write` rewrote ~110 .md files, including backlog/tasks/*.md, AGENTS.md, README and docs. Phase 2 must exclude `**/*.md` (at least `backlog/**`) from files.includes, since task files change only through the CLI.
- Code reformat: 58 ts/json files, +150/-139 (mostly import ordering).
- New lint findings: 5 errors (lint/correctness/noUnsafeOptionalChaining, all in src/commands/configure.test.ts) and ~145 warnings (113 noUnusedFunctionParameters, 14 noUnusedVariables, 14 noUnusedImports, a few others). Warnings do not fail `biome check`; the 5 errors need a small test fix or the rule configured.

## Phase 2a

Fixed the 5 noUnsafeOptionalChaining cases in src/commands/configure.test.ts by falling back to an empty list (`(q?.choices ?? []) as Array<...>`) instead of disabling the rule. A missing question still fails the test (the expected choices do not match an empty list) instead of throwing a TypeError. Clean under biome 1.9.4 and under biome 2.6.10 lint (error level).

## Phase 2b: biome 1.9.4 -> 2.6.10

- `biome migrate --write`: files.ignore -> files.includes negations, organizeImports -> assist.actions.source.organizeImports, `recommended: true` -> `preset: "recommended"`, schema 2.6.10.
- Markdown excluded from biome entirely: `!backlog` and `!**/*.md` in files.includes. No .md file changed.
- Reformat applied with `biome check --write --linter-enabled=false` (formatter + import organizing only), so no lint fixes were applied, safe or unsafe. 55 src files changed (+129/-129), all import/specifier reordering plus one comment block in view.ts that moves with its import. package.json: biome 2 expands its `contributors` and `files` arrays.
- The 145 lint warnings (113 noUnusedFunctionParameters, 14 noUnusedVariables, 14 noUnusedImports, a few others) and 3 infos were left as they are. They do not fail `biome check`.
- dist: rebuilt and still deterministic. It changes only because import order changes module order in the bundle (4 modules move; added and removed lines are otherwise the same), plus the embedded package.json (biome version, array layout). The help dump (34 outputs) and offline status/sync/push/pull --dry-run with JSON and pretty logging are identical to phase 1 once stack-trace line numbers are normalised.
- bun install --frozen-lockfile and npm ci succeed, npm audit reports 0, bun test passes (876 tests), and check and check:types pass.
<!-- SECTION:NOTES:END -->
