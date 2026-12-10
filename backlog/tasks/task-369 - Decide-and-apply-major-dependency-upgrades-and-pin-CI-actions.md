---
id: TASK-369
title: Decide and apply major dependency upgrades and pin CI actions
status: To Do
assignee: []
created_date: '2026-12-10 14:01'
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
- [ ] #1 Each listed package is upgraded, or kept with the reason recorded in the notes (e.g. the Node type definitions stay on 20.x while engines is node >=20)
- [ ] #2 Upgraded runtime packages (pino, pino-pretty, commander, chalk) keep CLI output, option parsing and logging unchanged, shown by the existing tests and a run of --help, status and sync --dry-run
- [ ] #3 A biome 2 migration, if made, lands its config migration and reformatting in a commit separate from other changes
- [ ] #4 The release workflow pins actions/checkout to a commit SHA
- [ ] #5 A proposal for an audit and test CI job and for Dependabot or Renovate (npm, GitHub Actions, the MCP Atlassian image digest) is written in the notes; nothing is added without approval
- [ ] #6 bun test, check, check:types and check:dist pass
<!-- AC:END -->
