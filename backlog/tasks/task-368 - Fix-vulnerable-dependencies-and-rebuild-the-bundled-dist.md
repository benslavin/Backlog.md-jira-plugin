---
id: TASK-368
title: Fix vulnerable dependencies and rebuild the bundled dist
status: In Progress
assignee:
  - '@claude'
created_date: '2026-12-10 14:01'
updated_date: '2026-12-10 14:18'
labels:
  - dependencies
  - security
dependencies:
  - TASK-367
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
npm audit reports 10 vulnerabilities (2 critical, 5 high, 3 moderate), nine through the MCP TypeScript SDK 1.30.1 and one, fast-copy, through pino-pretty. The committed dist bundle includes cross-spawn (Windows command and argument injection; the plugin spawns docker through it) and zod (memory exhaustion validating responses), so published installs carry them until dist is rebuilt. The express-side packages (body-parser, path-to-regexp, proxy-addr, qs) are not in the bundle but are installed.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 npm audit reports no vulnerabilities, or only non-reachable dev-only items listed with reasons in the notes
- [x] #2 The MCP TypeScript SDK is at 1.32.2 or later and fast-copy at a fixed version, with the runtime dependency tree refreshed
- [x] #3 bun.lock and package-lock.json resolve the same versions; bun install --frozen-lockfile and npm ci both succeed
- [x] #4 The dist bundle is rebuilt from the fixed dependencies and check:dist passes
- [ ] #5 bun test, check, check:types and the clean-install integration test pass, and a live connect, pull and push through the rebuilt bundle work
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Record npm audit baseline
2. Bump @modelcontextprotocol/sdk within major 1 to >=1.32.2; bump pino-pretty within major 10 if a release fixes fast-copy, else add overrides/resolutions
3. Regenerate package-lock.json and bun.lock; verify same versions; npm ci and bun install --frozen-lockfile
4. Rebuild dist, confirm deterministic
5. bun test, check, check:types, integration test
6. CHANGELOG entry and notes
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Fixed all 10 npm audit findings by upgrading the MCP TypeScript SDK to 1.32.2 and regenerating both lockfiles, then rebuilt dist from the fixed tree. `npm audit` (and `npm audit --omit=dev`) now reports 0 vulnerabilities, down from 10 (2 critical, 5 high, 3 moderate). Every package stays within its current major.

## Changes
- package.json: `@modelcontextprotocol/sdk` ^1.30.1 -> ^1.32.2. No other range changed, and no overrides were needed.
- bun.lock and package-lock.json were deleted and regenerated (`bun install`, `npm install --package-lock-only`). Both now resolve the same 149 name@version entries (compared programmatically). package-lock.json had been stale (SDK 1.20.0, zod 3.25.76, fast-copy 3.0.2), which is why `npm audit` and bun.lock disagreed.
- bun 1.4.2 writes bun.lock as lockfileVersion 2 (was 1), so the lockfile needs bun 1.4.x or later to read it.
- dist rebuilt. It bundles cross-spawn 7.1.2 and zod 4.6.7.
- CHANGELOG: added a Security entry under [Unreleased].

## Per-advisory resolution
- @modelcontextprotocol/sdk: 1.30.1 -> 1.32.2
- cross-spawn (critical, bundled): 7.0.6 -> 7.1.2
- zod (high, bundled): 4.6.5 -> 4.6.7. zod-to-json-schema: 3.25.2
- ajv: 8.20.0
- body-parser: 2.3.0 -> 2.4.0 (express 5.2.1 -> 5.3.0, router 2.2.0 -> 2.3.0)
- path-to-regexp: 8.4.2
- proxy-addr (critical): 2.0.8
- qs: 6.16.0 -> 6.17.2
- fast-copy: 3.1.0 under pino-pretty 10.3.1, the latest 10.x. Its `^3.0.0` range already allows the fixed 3.1.0, so the regenerated lockfiles pick it up and no override is needed.
- Nothing is left unresolved.

## Verification
- `bun install --frozen-lockfile` and `npm ci` both succeed. Lockfiles were unchanged afterwards.
- `bun test`: 876 pass, 0 fail. `bun run check` and `bun run check:types` are clean.
- `bun run build` is deterministic: a second build gives identical hashes. `check:dist` shows a diff in dist until it is committed, which is expected because it compares against HEAD.
- `bun run test:integration` passes. It was run with NPM_CONFIG_PREFIX set to a scratch directory so `npm link` did not touch the global prefix. It needs the `backlog` CLI and npm, but no network beyond the registry.
- Smoke test with dummy credentials: `backlog-jira connect` through the linked rebuilt bundle spawned docker, completed the MCP handshake and called jira_search. It then failed with HTTPError, as expected with fake credentials.

## Remaining (AC #5, live part)
No Jira credentials are available here, so live verification is still needed. With JIRA_URL, JIRA_EMAIL and JIRA_API_TOKEN exported (or JIRA_PERSONAL_TOKEN for Server/DC), in a project linked to a test Jira project, using the rebuilt bundle (`npm link` or `node dist/<entry>`):
1. `backlog-jira connect` and `backlog-jira doctor`
2. `backlog-jira pull`
3. Edit a linked test task, e.g. `backlog task edit <id> -s "In Progress"`, then run `backlog-jira push` and confirm the Jira issue changed.
4. Optionally run `backlog-jira sync` to confirm it reports nothing pending.
<!-- SECTION:NOTES:END -->
