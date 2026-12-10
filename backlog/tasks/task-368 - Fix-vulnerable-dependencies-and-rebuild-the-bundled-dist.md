---
id: TASK-368
title: Fix vulnerable dependencies and rebuild the bundled dist
status: To Do
assignee: []
created_date: '2026-12-10 14:01'
updated_date: '2026-12-10 14:01'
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
- [ ] #1 npm audit reports no vulnerabilities, or only non-reachable dev-only items listed with reasons in the notes
- [ ] #2 The MCP TypeScript SDK is at 1.32.2 or later and fast-copy at a fixed version, with the runtime dependency tree refreshed
- [ ] #3 bun.lock and package-lock.json resolve the same versions; bun install --frozen-lockfile and npm ci both succeed
- [ ] #4 The dist bundle is rebuilt from the fixed dependencies and check:dist passes
- [ ] #5 bun test, check, check:types and the clean-install integration test pass, and a live connect, pull and push through the rebuilt bundle work
<!-- AC:END -->
