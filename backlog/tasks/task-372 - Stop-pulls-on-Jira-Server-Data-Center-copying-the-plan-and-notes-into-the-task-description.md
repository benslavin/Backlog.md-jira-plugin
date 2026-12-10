---
id: TASK-372
title: >-
  Stop pulls on Jira Server/Data Center copying the plan and notes into the task
  description
status: To Do
assignee: []
created_date: '2026-12-10 15:21'
labels:
  - sync
  - bug
  - server
dependencies: []
priority: low
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Push writes the Jira description as description + Acceptance Criteria + Implementation Plan + Implementation Notes. On Server/Data Center, MCP Atlassian reads it back with blank lines between sections, and stripAcceptanceCriteriaFromDescription (src/utils/normalizer.ts) removes only the criteria block, up to the next blank line. Pull then writes the description plus the plan and notes into the task description, and the next push appends the plan and notes again. A simulated run (five rounds of Jira title edit, pull, push, against 0.24.10 conversions) showed the sections duplicated once per round in both the task and Jira. Cloud is not affected: its read-back has no blank lines, so the strip runs to the end of the text. Pre-existing; found during TASK-370.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A pull on Server/Data Center sets the task description to the description alone, without the Implementation Plan or Implementation Notes sections
- [ ] #2 Repeated pull and push rounds on Server/Data Center leave the task description and the Jira description the same length (no duplicated sections)
- [ ] #3 Cloud behaviour is unchanged, shown by the existing Cloud round-trip tests
- [ ] #4 Tests cover a Server/Data Center round trip with a plan and notes
- [ ] #5 bun test, check, check:types and check:dist pass
<!-- AC:END -->
