---
id: TASK-370
title: Keep acceptance criteria ticks when a pull reads them back from lossy text
status: To Do
assignee: []
created_date: '2026-12-10 14:01'
labels:
  - sync
  - bug
dependencies:
  - TASK-367
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A scheduled pull --import then sync --all --strategy prefer-jira unticks the acceptance criteria of Done tasks and appends a stray '-' to each, getting worse every pass. Push stores the ticks in Jira (ADF taskItem state DONE), but jira_get_issue returns the description as text that cannot carry them: adf_to_text writes task items as bare lines with no bullet or tick, and the wiki-to-Markdown converter turns [x] into 'x' and [ ] into spaces. The plugin then records every criterion as unticked and, under prefer-jira, removes and re-adds them all. Confirmed unfixed in MCP Atlassian 0.24.10. Ticks are not read from text that cannot carry them, a tick-only difference is never a Jira-side change, and the stray '-' no longer makes text differ. Out of scope: bold markers growing on round trips (fix the task files) and an upstream MCP Atlassian PR.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A task with ticked criteria, and an issue whose description reads them back unticked (adf_to_text form and wiki-to-Markdown form), syncs under prefer-jira with no change to the task file
- [ ] #2 Criterion text ending in '-' (with surrounding whitespace) matches the same text without it
- [ ] #3 The adf_to_text form (criteria as bare lines, sections joined by single newlines) is read as the task's criteria, ending at the next section heading, and is not read as zero criteria
- [ ] #4 A criteria change in Jira (text added, removed or edited) still reaches the task under prefer-jira, and criteria whose text is unchanged keep their ticks
- [ ] #5 A tick-only change made in Backlog is still classified NeedsPush and pushed, never rebaselined away
- [ ] #6 Whether jira_get_issue with expand=renderedFields carries task state on 0.24.10 is checked live and recorded in the notes; if it does, ticks are read from it and a test shows a DONE item reading back ticked
- [ ] #7 The origin of the stray '-' is traced and recorded in the notes
- [ ] #8 End to end on 0.24.10: on a project with Done tasks whose criteria are all ticked, sync --dry-run plans no criteria changes, and after a real prefer-jira sync every criterion is still ticked
- [ ] #9 Docs explain that tick state is not read back from Jira text and the task's ticks are kept; bun test, check, check:types and check:dist pass
<!-- AC:END -->
