---
id: TASK-374
title: Do not pull a change in how Jira is read as a Jira change
status: To Do
assignee: []
created_date: '2026-12-10 15:44'
labels:
  - sync
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Upgrading 0.3.4 to 0.4.0 on Jira Cloud (MCP Atlassian 0.23.1 to 0.24.10) reported 69 of about 190 linked tasks as changed in Jira although nobody edited them, under prefer-backlog too, and pulled 0.24.10's lossy reading over the task files: table rows squashed (| a | b | to |a|b|), inline code read back as {{...}}, malformed bold (**Label*) gaining asterisks each round trip. Tasks also edited locally became conflicts. Causes: the Jira side is compared with a snapshot written by the old reader; the 0.3.5 content-match rebaseline normalizes whitespace only; and a pull writes the whole task, including the lossy description, when only another field (assignee, labels) changed. The 0.4.0 changelog's 'pulls the new reading once' is wrong on Cloud: that one pull degrades every affected file. Fix: compare descriptions ignoring formatting to decide whether anything changed (never write the normalized text), rebaseline when equal, pull per field, record the reader in each snapshot, and settle reader-only differences in Backlog's favour. --force keeps its meaning. Out of scope: fixing MCP Atlassian's converters; malformed bold in task files.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A formatting-insensitive description comparison treats as equal: table cell padding and separator-row spacing; {{text}} and `text`; bold or italic markers differing only in the number of * or _ (including unbalanced **Label*); blank lines between list items, list indentation and runs of blank lines; a trailing '-' on a criterion. Unit tests show each pair equal and each still different from a real word change
- [ ] #2 The comparison only decides whether something changed: normalized text is never written to a task file or to Jira
- [ ] #3 A task whose Jira snapshot holds the old reader's text and whose Jira issue is unchanged is rebaselined (snapshots refreshed, neither side written) by sync under prefer-jira and prefer-backlog and by pull, and its file is untouched
- [ ] #4 A real Jira edit still reaches the task: description text, assignee, labels, status, a criterion added or removed
- [ ] #5 An assignee changed in Jira updates the task's assignee and leaves its description byte-for-byte unchanged; a pull writes only the fields Jira really changed
- [ ] #6 A task edited locally whose Jira side differs only in formatting is pushed, not reported as a conflict, under every strategy
- [ ] #7 Each snapshot records the reader that wrote it (MCP Atlassian image/version or a plugin reader version); snapshots without it are read as an older reader; older plugin versions still read the new snapshots
- [ ] #8 Backlog-side comparisons stay exact: a formatting-only edit made in the task file is still pushed
- [ ] #9 --force keeps its meaning: pull --force and push --force write whatever the chosen side holds
- [ ] #10 Checked on an upgraded project: sync --all --dry-run reports the formatting-only tasks as Rebaselined and pulls only the tasks Jira really changed
- [ ] #11 CHANGELOG 0.4.1 entry corrects 0.4.0's upgrade note; docs updated; bun test, check, check:types and check:dist pass
<!-- AC:END -->
