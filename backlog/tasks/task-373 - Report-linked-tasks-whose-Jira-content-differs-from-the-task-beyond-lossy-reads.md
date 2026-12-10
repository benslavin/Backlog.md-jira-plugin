---
id: TASK-373
title: >-
  Report linked tasks whose Jira content differs from the task beyond lossy
  reads
status: To Do
assignee: []
created_date: '2026-12-10 15:21'
labels:
  - sync
  - doctor
dependencies:
  - TASK-370
priority: medium
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
After a push, the Jira snapshot holds what Jira read back, and a sync pulls only when Jira changes from it. So a task and its issue can stay different without either side changing: for example when MCP Atlassian's conversion loses or alters more than the known lossy forms (ticks, bullets, list numbers, blank lines). Nothing reports such differences. doctor (or status) should list linked tasks whose Backlog and Jira content differ after allowing for the known lossy forms, without writing to either side.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 doctor lists linked tasks whose Backlog and Jira content differ beyond known lossy read-back forms, naming the task, its Jira key and the differing fields
- [ ] #2 Differences explained by lossy reads (criteria ticks and bullets, list numbering, blank lines between sections) are not reported
- [ ] #3 The check writes nothing to Backlog or Jira and runs offline from snapshots, or with one Jira read per linked task when asked
- [ ] #4 Tests cover a matching task, a lossy-only difference and a real difference
- [ ] #5 bun test, check, check:types and check:dist pass
<!-- AC:END -->
