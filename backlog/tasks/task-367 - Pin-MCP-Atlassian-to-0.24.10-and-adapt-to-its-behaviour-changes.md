---
id: TASK-367
title: Pin MCP Atlassian to 0.24.10 and adapt to its behaviour changes
status: To Do
assignee: []
created_date: '2026-12-10 14:00'
labels:
  - mcp
  - dependencies
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The plugin runs ghcr.io/sooperset/mcp-atlassian:latest, so the version in use depends on each machine's Docker cache (0.23.1 on a stale cache, 0.24.10 on a fresh pull) and 0.24.x changed behaviour in 0.24.0, 0.24.5, 0.24.8, 0.24.9 and 0.24.10. Pin a tested version and adapt to the changes that reach the tools the plugin calls: jira_create_issue now fails on an assignee it cannot resolve (0.24.10), jira_update_issue refuses the keys self, fields, return_fields and issue_key in its fields (0.24.9), parent: null clears on Cloud and errors on Server/DC (0.24.0), and Markdown/wiki conversion changed for lists, links and [KEY] text (0.24.5, 0.24.8, 0.24.10).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Every command starts ghcr.io/sooperset/mcp-atlassian:0.24.10 pinned by digest by default; the existing image override still works; README, docs/AUTHENTICATION.md and tests no longer reference :latest
- [ ] #2 backlog-jira doctor reports the MCP Atlassian image in use and warns when it is not the tested default
- [ ] #3 create-issue with a Backlog assignee Jira cannot resolve still creates the issue, unassigned, and prints a warning naming the assignee; a resolvable assignee is set
- [ ] #4 doctor and map-fields add reject a field mapping whose Jira field is self, fields, return_fields or issue_key
- [ ] #5 Setting and clearing a parent works on Jira Cloud with 0.24.10, and clearing through the parent field on Server/DC reports the Epic Link path rather than a raw tool error
- [ ] #6 Descriptions written before the upgrade that read back differently under 0.24.10 (nested lists, [KEY] after a link, link titles) are rebaselined by content match or pulled once, never pushed back repeatedly; checked with round-trip fixtures in the 0.24.10 image
- [ ] #7 Docs note that REQUESTS_CA_BUNDLE / CURL_CA_BUNDLE are honoured from 0.24.0 and how to change the pinned image
- [ ] #8 bun test, check, check:types and check:dist pass; a live smoke test on 0.24.10 (connect, doctor, pull, push, sync --dry-run, create-issue, a sprint move, parent set and clear) passes
<!-- AC:END -->
