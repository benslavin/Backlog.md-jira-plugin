---
id: TASK-375
title: >-
  Never replace or untick acceptance criteria because of how Jira reads them
  back
status: In Progress
assignee:
  - '@claude'
created_date: '2026-12-10 16:56'
updated_date: '2026-12-10 17:19'
labels:
  - sync
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
With 0.4.1 on Jira Cloud, 12 of about 190 linked tasks are still pulled under prefer-backlog and prefer-jira though nobody edited them, and 4 tasks edited locally become conflicts. Each pull rewrites every acceptance criterion: a leading '-' is added and every tick is lost (6 ticked criteria on 2 Done tasks; 24 more when prefer-jira resolves the conflicts). Jira already holds the criteria wrapped in dashes (-text-, probably wiki strikethrough markup left by an earlier round trip): 0.23.1 read them as '- -text-' and 0.4.0 stored 'text-'. 0.4.1 strips only a trailing '-', and its criterion keys keep the leading one (LIST_MARKER needs a space after the dash), so Jira's '-text' differs from the snapshot's 'text', the task is pulled, and syncAcceptanceCriteria finds no match, removes every criterion and adds Jira's back unticked (kept?.checked ?? false). Any reading that matches no criterion does the same whenever Jira's ticks are unknown. Mapped string fields (such as comment) are compared exactly, so bold-marker differences are pulled; escaped emphasis (\*\* read back as \_\_) was also pulled. This is also the likely origin of the stray trailing '-' left untraced in TASK-370.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 The criterion key and cleanCriterionText treat -text-, -text, text- and text alike (a single dash directly against the text); a '- ' list marker, well-known (vs wellknown) and a real leading word are unaffected; unit tests cover each
- [x] #2 A task with ticked criteria whose issue reads its criteria back as -text- with unknown ticks is rebaselined, not pulled, and its file is unchanged
- [x] #3 With unknown Jira ticks no pull path unticks a criterion, including pull, pull --import, sync --strategy prefer-jira and prefer-jira resolving a conflict: with equal counts and no one-to-one text match, ticks are kept by position
- [x] #4 When Jira's criterion matches the task's ignoring formatting, the task's text is kept
- [x] #5 A criterion really added, removed or reworded in Jira still reaches the task, and a newly added one arrives unticked
- [x] #6 Mapped string fields (such as comment) are compared ignoring formatting like descriptions, so a value differing only in bold markers is not pulled, while a real word change still is
- [x] #7 Escaped emphasis compares as formatting: \*\*text\*\* and \_\_text\_\_ reach the same description key
- [x] #8 sync --dry-run -v lists, per task, the fields that made it pull, push or conflict
- [ ] #9 Checked on a project whose Jira descriptions hold -text- criteria: sync --all --dry-run pulls only tasks Jira really changed under both strategies, and after a real prefer-jira sync every criterion keeps its tick and text
- [ ] #10 CHANGELOG entry explains how to rewrite criteria an earlier version left as -text- in Jira; bun test, check, check:types and check:dist pass
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. normalizer.ts: cleanCriterionText/criterionKey drop a single dash directly against the text at either end (-text-, -text, text-); escaped emphasis order in descriptionKey; sameMappedValue (words for string values, exact for lists) used by comparePayloads "words" and mapped-field-sync jiraChanged
2. One place for criteria from Jira: planCriteriaFromJira (normalizer.ts) builds the target list: match by exact key, then words key, then (equal counts) the rest in order; with unknown ticks each target takes its matched task criterion's tick, unmatched ones unticked; the task's text kept for a words match (Jira's under --force). syncAcceptanceCriteria (pull.ts) turns it into CLI ops; pull, pull --import of a linked task, sync prefer-jira and sync-merge all go through buildBacklogUpdates -> syncAcceptanceCriteria
3. pull writes mapped fields only when Jira changed them (fields set)
4. sync result carries per-task changed fields (Backlog exact, Jira by words, conflict fields); sync -v prints them
5. Trace -text- origin with both docker images (generate.py wiki-render mode) and atlaskit encoder source; record fixture
6. Unit tests + e2e (real Backlog CLI, fake Jira); CHANGELOG, docs, AGENTS.md/agent-instructions; checks
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Criteria Jira Cloud reads back wrapped in dashes are recognised as the task's, and no pull path can untick a criterion because Jira's ticks are unknown.

**Origin of `-text-`**
- Jira Cloud's REST v2 (`jira_get_issue`) renders the ADF description as wiki markup. Atlassian's published ADF-to-wiki encoder (`@atlaskit/editor-wikimarkup-transformer` 12.2.4, `encoder/nodes/taskItem.js`) writes a DONE task item as `* -text-` (strikethrough) and a TODO item as `* text`. MCP Atlassian's `clean_jira_text` leaves `-text-` as is in both 0.23.1 and 0.24.10, so a ticked criterion reads `- -text-`, an unticked one `- text`, both plain bullets (ticks unknown). So `-text-` is a rendering of ticked items, not text stored in Jira.
- Recorded with generate.py `wiki-render` in both images (test/fixtures/mcp-roundtrip/criteria-wiki.json, criteria-wiki-read.json). The wiki is written by hand from the encoder source, since only a live Jira renders it. Not confirmed live, so TASK-370 AC #7 got an appended note but stays unchecked.
- Same encoder: a DONE item with several inline nodes (code + text) is wrapped per node (`* -{{a}}-* - b-`), read as `- -`a`-* - b-`. If Jira really renders that, such criteria match no task criterion by text. Ticks are still kept (by position), but a pull that replaces the list would write that text. Recorded as the `done-multi-node` fixture; not handled.

**Design**
- `cleanCriterionText` (src/utils/normalizer.ts) also drops one `-` directly before the text (`/^-(?=[^\s-])/`), next to the existing trailing `-` runs. `criterionKey`, `criterionMatchKey` (both modes), `readAcceptanceCriteria` and `descriptionKey` all use it, so `-text-`, `-text`, `text-` and `text` are alike. `- item`, `--flag` and `well-known` are unaffected.
- **Never-untick guarantee:** `criteriaFromJira(task, read, { jiraText })` in normalizer.ts builds the criteria a task takes from Jira.
  - Matching: by exact key, then words key, then (equal counts) the rest in order, each task criterion used once.
  - With unknown ticks each criterion takes its match's tick; only an unmatched one, added in Jira, is unticked. Jira's own ticks are never read when unknown.
  - Text: the task's for text/words matches, Jira's for position matches, and Jira's for words matches under `jiraText` (pull --force).
  - `syncAcceptanceCriteria` (pull.ts) only turns that list into CLI ops. Every pull path reaches it through `buildBacklogUpdates`: pull, pull --import of a linked task (pullTask), sync NeedsPull, sync prefer-jira (pull `preferJira`), and sync-merge `applyBuiltinFieldMerge` (prompt merges and Jira-chosen fields). Creating a task from an unlinked issue (`importJiraIssue`) is not a pull over existing criteria.
- `sameMappedValue(a, b, formatting)`: "words" compares text values by `descriptionKey`, and lists (`["…"]`) and "exact" compare exactly. Used by comparePayloads' mapped loop (so `applyMappingDirections`, `pullTask` fields and status get it) and by mapped-field-sync `sideChanges` (Jira change by words; across sides by words unless Backlog changed it). Backlog-side comparisons stay exact.
- pullTask writes mapped fields only when Jira changed them (`fields`), both CLI and frontmatter.
- `applyMappingDirections` sets `jiraReread` when the Jira payload equals its snapshot by words but not byte for byte (payload hashes differ). It used to need an exact-key difference, which the new dash-insensitive keys no longer show, so these tasks would have stayed "Already in sync" with stale snapshots instead of being Rebaselined.
- Diagnostics: `changedFieldsSinceSnapshots` (sync-state.ts) gives Backlog fields (exact), Jira fields (words) and Jira fields only read differently. sync records a `SyncTaskChange` per push, pull, rebaseline or conflict (with the conflicting field names) in `SyncResult.changes` and logs it. `sync -v` prints them under "Changed fields:" (`formatSyncChanges`). resolveConflict's log names the fields.
- AC #7: `descriptionKey` already removed escapes before dropping emphasis, so `\*\*text\*\*` and `\_\_text\_\_` both give `text`. Tests added. The field report's case was most likely a mapped field, compared exactly until now.

**Deviations**
- Reworded criteria with unknown ticks now keep their tick by position. Two TASK-370 tests that expected Cloud to untick them were updated.
- `BacklogUpdateOptions.jiraText` is new. pull-fields' exact test passes it.
- The e2e file is named acceptance-criteria-dashes-sync.test.ts. A test file sorted right after create-issue.test.ts sees its `mock.module` JiraClient (Bun quirk), whose prototype is undefined.

**Tests**
- src/utils/criteria-from-jira.test.ts: dash equivalence in every key mode. Negatives: `- item`, `--flag`, `well-known` vs `wellknown`, a leading word, `Done -text`. Recorded readings from both images. `criteriaFromJira`: dashes, garbled readings (position), reword, reorder, add (unticked), remove, known ticks, text kept by words vs `jiraText`. `buildBacklogUpdates` under words, exact and force. `sameMappedValue`. Escaped emphasis. A comment mapping read back with other bold or escaped markers is rebaselined, not pulled, and does not conflict or merge, while a word change is pulled. `changedFieldsSinceSnapshots`, `formatSyncChanges`.
- src/commands/acceptance-criteria-dashes-sync.test.ts (real Backlog CLI, fake Jira, recorded 0.24.10 reading, snapshots by 0.4.0 `text-` and 0.4.1 `-text`, no reader). For a Done task with two ticked criteria:
  - `sync --dry-run` and sync under prefer-jira and prefer-backlog rebaseline it with the file byte-identical and no Jira writes, then settle;
  - pull and `pull --import` leave the file unchanged;
  - a local edit is pushed, not a conflict, under both strategies;
  - a criterion added in Jira arrives unticked, and one removed or reworded in Jira arrives, with every tick kept;
  - prefer-jira and prompt resolving a real conflict keep every tick;
  - `sync --dry-run` changes name the fields;
  - `push --force` rewrites the whole description and settles.

**Checks**
- bun test: 1038 pass, 0 fail.
- bun run check: 145 warnings, same as before; none new in touched files.
- check:types: clean.
- bun run build twice: identical output.
- computeHash unchanged (golden-hash test passes).
- check:dist fails only because the rebuilt dist is not committed yet.

**Docs:** CHANGELOG [Unreleased] Fixed (includes the repair steps and what `push --force` rewrites), docs/acceptance-criteria-sync.md, AGENTS.md and agent-instructions.ts (Conflict Resolution, Acceptance Criteria Sync), generate.py docstring.

**Live check still to do (AC #9)**, on a Jira Cloud project with Done tasks whose criteria are ticked, after upgrading from 0.4.0 or 0.4.1:
1. Back up `.backlog-jira/` and `backlog/tasks/`.
2. Confirm the origin: call `jira_get_issue` on one such issue. Ticked criteria should read `- -text-` and unticked ones `- text`. Note whether a criterion with inline code reads as one wrapped item or per node.
3. Run `backlog-jira sync --all --dry-run -v`, then again with `--strategy prefer-backlog`. Tasks nobody edited are listed as rebaseline (`Jira read differently: acceptanceCriteria`). Pull only lists issues really edited in Jira; push lists local edits; conflicts are only fields changed on both sides.
4. Run `backlog-jira sync --all --strategy prefer-jira`. `git diff backlog/tasks` shows every criterion with its tick and text, and changes only issues edited in Jira.
5. Edit one criterion in Jira, sync, and check the edit arrives and every tick stays.
6. Run `backlog-jira sync --all --dry-run` again: nothing left to sync.
7. Repair tasks 0.4.1 already damaged as the CHANGELOG says, and check `push --force` rewrites the description.
<!-- SECTION:NOTES:END -->
