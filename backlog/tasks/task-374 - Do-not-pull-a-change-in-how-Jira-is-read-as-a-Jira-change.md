---
id: TASK-374
title: Do not pull a change in how Jira is read as a Jira change
status: In Progress
assignee:
  - '@claude'
created_date: '2026-12-10 15:44'
updated_date: '2026-12-10 16:03'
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
- [x] #1 A formatting-insensitive description comparison treats as equal: table cell padding and separator-row spacing; {{text}} and `text`; bold or italic markers differing only in the number of * or _ (including unbalanced **Label*); blank lines between list items, list indentation and runs of blank lines; a trailing '-' on a criterion. Unit tests show each pair equal and each still different from a real word change
- [x] #2 The comparison only decides whether something changed: normalized text is never written to a task file or to Jira
- [x] #3 A task whose Jira snapshot holds the old reader's text and whose Jira issue is unchanged is rebaselined (snapshots refreshed, neither side written) by sync under prefer-jira and prefer-backlog and by pull, and its file is untouched
- [x] #4 A real Jira edit still reaches the task: description text, assignee, labels, status, a criterion added or removed
- [x] #5 An assignee changed in Jira updates the task's assignee and leaves its description byte-for-byte unchanged; a pull writes only the fields Jira really changed
- [x] #6 A task edited locally whose Jira side differs only in formatting is pushed, not reported as a conflict, under every strategy
- [x] #7 Each snapshot records the reader that wrote it (MCP Atlassian image/version or a plugin reader version); snapshots without it are read as an older reader; older plugin versions still read the new snapshots
- [x] #8 Backlog-side comparisons stay exact: a formatting-only edit made in the task file is still pushed
- [x] #9 --force keeps its meaning: pull --force and push --force write whatever the chosen side holds
- [ ] #10 Checked on an upgraded project: sync --all --dry-run reports the formatting-only tasks as Rebaselined and pulls only the tasks Jira really changed
- [ ] #11 CHANGELOG 0.4.1 entry corrects 0.4.0's upgrade note; docs updated; bun test, check, check:types and check:dist pass
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Add a formatting-insensitive description key (descriptionKey) in normalizer.ts, reusing criterionKey/cleanCriterionText; add a "words" mode to comparePayloads/sameCriteria/criteriaDiffer
2. Use it for the Jira-vs-Jira-snapshot comparison (applyMappingDirections), the cross-side content match (compareSides, only for text the task has not changed) and pull's decision to write description/criteria; flag a formatting-only Jira difference as a rebaseline
3. Pull writes only the fields Jira changed since its snapshot (buildBacklogUpdates fields option); --force writes everything; prefer-jira writes fields changed on either side; pull of a NeedsPush task writes nothing
4. Record the reader (JIRA_READER, from TESTED_MCP_ATLASSIAN_VERSION) on every snapshot; report reader rebaselines in summaries
5. Record real 0.23.1 vs 0.24.10 readings (table, inline code with braces, **Label* bullet, loose/nested list, snake_case) with generate.py
6. Unit tests, roundtrip simulation, end-to-end test with the real Backlog CLI
7. CHANGELOG, README, AGENTS.md, agent-instructions.ts, docs
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Jira descriptions and criteria are now compared by their words, not their formatting, to decide whether Jira changed them; a formatting-only Jira difference is rebaselined (snapshots refreshed, neither side written), a pull writes only the fields Jira changed, and each snapshot records its reader.

**Design**
- `descriptionKey` / `sameDescriptionWords` (src/utils/normalizer.ts): a key used only for deciding, never written. Equal keys mean: backslash escapes dropped; per line, indentation, list markers (`-`/`*`/`+` followed by a space, `1.`, `[ ]`/`[x]`) and a trailing `-` (cleanCriterionText) dropped; table separator rows dropped and cell padding ignored (`| a | b |` = `|a|b|`, `||a||` = `|a|`); blank lines and line breaks not compared; inline code keeps its text without markers (`x` = {{x}}, and a backtick a converter moved past a `}`); outside code, runs of `*`/`_` dropped, except a run between two letters/digits, kept as one `_` (so `snake_case` differs from `snakecase` and `snake case`, and `my\*var` = `my\_var` = `my_var`); whitespace collapsed, none before closing punctuation.
- `Formatting = "exact" | "words"` option on comparePayloads, sameCriteria, criteriaDiffer, and `criterionMatchKey` (criterionKey + descriptionKey), reusing the TASK-370 helpers rather than duplicating them.

- (a) Jira vs its snapshot: applyMappingDirections compares the Jira side by words; when that removes every difference it sets `jiraReread`, and classifySyncState turns InSync + jiraReread into `rebaseline: true` (`jiraReread: "reader"` when the snapshot's reader differs or is missing, else "formatting"). A local edit is then NeedsPush, never Conflict, under every strategy. Also used by sync-merge's sideChanges and status's changed fields.
- (b) compareSides compares descriptions and criteria by words only when the task has not changed them since its Backlog snapshot, otherwise exactly, so a formatting-only edit in the task is still pushed (AC #8). The Backlog-vs-Backlog-snapshot comparison is untouched.
- (c) and step 2: buildBacklogUpdates takes `{ fields, formatting }`. pullTask passes the fields Jira changed since its snapshot (by words) with words formatting; `--force` passes exact and all fields. Criteria Jira still holds keep the task's text when Jira adds or removes one.
- Deviation: pull of a NeedsPush task now writes nothing and reports it skipped. It used to write Jira's values over local edits; with "only fields Jira changed" there is nothing to write, and recording snapshots would have dropped the local edit from the push queue.
- Deviation: sync's prefer-jira now calls pull with an internal `preferJira` option (fields changed on either side) instead of `force`, so a real conflict no longer rewrites fields neither side changed. sync-merge writes the Jira fields its plan chose exactly.

- Reader: `JIRA_READER = "mcp-atlassian " + TESTED_MCP_ATLASSIAN_VERSION` in src/integrations/mcp-image.ts, written by FrontmatterStore.setSnapshot as the optional `Snapshot.reader` on every snapshot. Derived from the pinned release rather than a separate constant, so it cannot be forgotten when the pin changes. Limitation: a custom `mcp.dockerImage` is still recorded as the default reader. What it adds beyond the words comparison (which alone already makes formatting-only differences a rebaseline): the reason for a rebaseline, reported as "N only read differently by a new MCP Atlassian reader" in the pull, push and sync summaries (`readerRebaselined`), and a record for future decisions. No other behaviour depends on it. Older versions read only hash and payload, so they still read the new files; computeHash is unchanged (golden-hash test passes).

**Consequences to know**
- A formatting-only edit made in Jira is not pulled (by design).
- Outside inline code, `__init__` compares equal to `init` (indistinguishable from `__bold__`); inside code it is kept.

**Fixtures**
- test/fixtures/mcp-roundtrip/descriptions.json gains table, inline-code-braces, malformed-bold-bullet, loose-nested-list and snake-case; roundtrip-0.24.10.json regenerated with generate.py in the 0.23.1 image (by digest) and the 0.24.10 image. Real old/new reader pairs on Server: nested-list, malformed-bold-bullet (`  - __Label**: value` vs `- **Label*: value`), loose-nested-list and snake-case (`my\*var\*name` vs `my\_var\_name`) compare equal by words; key-after-link and link-titles differ in words (the old reader misplaced brackets) and are still pulled once.
- The Cloud side records adf_to_text (the REST v3 path jira_search uses). jira_get_issue reads Cloud through REST v2, where Jira renders the ADF as wiki markup before clean_jira_text converts it; that cannot be recorded without a live Jira (noted in generate.py).

**Tests**
- src/utils/description-key.test.ts: each AC #1 equivalence is equal and still differs from a real word change; snake_case, `*` bullets, `--flag`; the recorded pairs; comparePayloads and compareSides in words mode; classification (reader rebaseline, formatting rebaseline, local edit pushed, formatting-only task edit pushed, real Jira assignee or description change pulled); reader recorded in snapshots, a missing reader read as older.
- src/commands/pull-fields.test.ts: buildBacklogUpdates writes nothing for a reformatted read; only the assignee; labels and status; a real description edit; a criterion added or removed keeping the task's text; exact under --force.
- src/commands/reader-upgrade-sync.test.ts (real Backlog CLI, fake Jira, recorded readings, old snapshots without a reader): sync --dry-run and sync under prefer-jira and prefer-backlog report Rebaselined (and readerRebaselined) with the file byte-identical, no Jira writes, the snapshot reader updated, then settled; pull rebaselines with the file untouched; a Jira assignee change is pulled with the Description section byte-for-byte unchanged; labels, status and a real description edit are pulled; a local edit plus a reader-only difference is pushed with no conflict under prefer-jira, prefer-backlog and prompt; a formatting-only task edit is pushed; pull --force writes Jira's text.
- src/utils/mcp-roundtrip.test.ts: the simulation stores payload snapshots and uses pull's real field choice; formatting-only readings rebaseline with the task untouched, reworded ones pull once, pushes are never pulled back.

**Checks**: bun test 996 pass, 0 fail; bun run check 0 errors and 145 warnings (unchanged, none new in touched files); check:types clean; bun run build twice gives identical output; check:dist fails only because the rebuilt dist bundle is not committed yet.

**Docs**: CHANGELOG [Unreleased] (corrects 0.4.0's "pulls the new reading once"), README (conflict section, upgrade note), AGENTS.md and agent-instructions.ts (Conflict Resolution), docs/acceptance-criteria-sync.md, generate.py docstring.

**Live check still to do (AC #10)**, on a Jira Cloud project upgraded from 0.3.4 or 0.4.0 whose snapshots were written by the old reader:
1. Back up `.backlog-jira/` and `backlog/tasks/`.
2. Run `backlog-jira sync --all --dry-run`, and again with `--strategy prefer-backlog`: the formatting-only tasks are listed under Rebaselined ("only read differently by a new MCP Atlassian reader"); Synced holds only issues really edited in Jira and tasks edited locally; Conflicts only tasks whose words changed on both sides.
3. Run `backlog-jira sync --all` and review the task file changes: rebaselined tasks are unchanged, pulled tasks change only the fields edited in Jira, and the Jira snapshots carry `"reader": "mcp-atlassian 0.24.10"`.
4. Run `backlog-jira sync --all --dry-run` again: nothing left to sync.
<!-- SECTION:NOTES:END -->
