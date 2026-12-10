---
id: TASK-370
title: Keep acceptance criteria ticks when a pull reads them back from lossy text
status: In Progress
assignee:
  - '@claude'
created_date: '2026-12-10 14:01'
updated_date: '2026-12-10 17:18'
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
- [x] #1 A task with ticked criteria, and an issue whose description reads them back unticked (adf_to_text form and wiki-to-Markdown form), syncs under prefer-jira with no change to the task file
- [x] #2 Criterion text ending in '-' (with surrounding whitespace) matches the same text without it
- [x] #3 The adf_to_text form (criteria as bare lines, sections joined by single newlines) is read as the task's criteria, ending at the next section heading, and is not read as zero criteria
- [x] #4 A criteria change in Jira (text added, removed or edited) still reaches the task under prefer-jira, and criteria whose text is unchanged keep their ticks
- [x] #5 A tick-only change made in Backlog is still classified NeedsPush and pushed, never rebaselined away
- [ ] #6 Whether jira_get_issue with expand=renderedFields carries task state on 0.24.10 is checked live and recorded in the notes; if it does, ticks are read from it and a test shows a DONE item reading back ticked
- [ ] #7 The origin of the stray '-' is traced and recorded in the notes
- [ ] #8 End to end on 0.24.10: on a project with Done tasks whose criteria are all ticked, sync --dry-run plans no criteria changes, and after a real prefer-jira sync every criterion is still ticked
- [x] #9 Docs explain that tick state is not read back from Jira text and the task's ticks are kept; bun test, check, check:types and check:dist pass
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Extraction (normalizer.ts): criterionKey (trim, drop trailing "-", collapse ws); recognise wiki forms ("- x", "-   ") and adf_to_text bare-line form ending at the next heading; flag ticks unknown on the Jira payload (computeHash ignores the flag).
2. Pull (syncAcceptanceCriteria): same keys + unknown ticks -> no change; same keys + known ticks -> check/uncheck only; real text change -> replace, carrying task ticks by key.
3. Change detection: comparePayloads compares by key and ignores ticks when either side is tick-unknown; classifyAgainstSnapshots treats a Jira payload equal to its snapshot as unchanged even without field mappings; compareSides keeps a local tick-only edit as NeedsPush.
4. Record real converter outputs with the TASK-367 docker generator; trace the trailing "-".
5. renderedFields: only if its HTML shape can be justified offline; otherwise record live steps.
6. Tests, docs (AGENTS.md, agent-instructions.ts, README/docs), CHANGELOG; bun test/check/check:types/build x2/check:dist.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Keep acceptance criteria ticks when Jira's description is read back as text that cannot carry them. Steps 1-3 of the plan are built; step 4 (renderedFields) is not, pending a live check.

## Changes
- **Trigger** (`applyMappingDirections`, sync-state.ts): the "payload equal to its own snapshot -> not changed" rule now runs without field mappings too. Push and pull store both snapshots under the synced hash, which the lossy read-back never matches, so every pushed task looked changed in Jira (NeedsPull) and every pulled task changed in Backlog (pushed back once). content-match.test.ts: the post-import sync now reports the task as in sync instead of rebaselined (still no writes).
- **Reading** (`readAcceptanceCriteria`, normalizer.ts, replaces `extractAcceptanceCriteria`): `- [x]`/`- [ ]` and the wiki forms `- x text`/`-   text` give known ticks; plain bullets and Jira Cloud bare lines give unknown ticks (`acceptanceCriteriaTicks: "unknown"` on the Jira payload, never hashed). The section ends at a blank line or at `Implementation Plan:`/`Implementation Notes:`/`Definition of Done:`. Bare lines count only under a heading on a line of its own. adf_to_text splits a paragraph at each text node (inline code, bold, links), so such lines are joined back when the split falls next to a space or before punctuation. A trailing `-` run is stripped.
- **Matching**: `criterionKey` (trim, collapse whitespace, drop trailing `-`; with `loose`, used against unknown-tick text, also drops `**`, `__`, backticks and link targets). `sameCriteria` compares ticks only when neither side is tick-unknown; `comparePayloads` and sync-merge `sideChanges` use it. `criteriaDiffer`/`compareSides(..., backlogBase)` still report a Backlog tick change since the Backlog snapshot, so a local tick-only edit is never rebaselined away or dropped from a prompt merge.
- **Pull** (`syncAcceptanceCriteria`): same texts -> no change (unknown ticks) or only check/uncheck (known ticks). Text changed -> replace, keeping the task's text and (unknown ticks) its tick for criteria Jira still holds; new ones unticked.
- `computeHash` is unchanged (golden-hash test). Snapshots read by earlier versions may cause one pull after upgrading; it changes no criteria (tested).

## Deviation from the plan
- The wiki form (`- x` / `-   `) is treated as carrying ticks, since MCP Atlassian converts deterministically and Server stores ticks as wiki text: a tick set in Jira Server still reaches the task.
- The snapshot rule applies to both sides without mappings, not only Jira, so a pulled task is not pushed back.

## Tests
- test/fixtures/mcp-roundtrip: generate.py `criteria` mode and criteria.json record real 0.24.10 server (wiki) and cloud (adf_to_text) reads to criteria-0.24.10.json.
- src/commands/acceptance-criteria.test.ts: reading each recorded form, classification after push (InSync), local tick change (NeedsPush), Jira text edit/add/remove (NeedsPull, other ticks kept), wiki tick change (check only), first sync after upgrade, prompt merge, trailing `-`, tick-unknown comparison, prose mention, hash stability.
- src/commands/acceptance-criteria-sync.test.ts: end to end with the Backlog.md CLI and a fake Jira returning the recorded reads, cloud and server: push, `sync --dry-run`, two `sync --strategy prefer-jira`, `pull --import` leave the task file unchanged; a Jira title change is pulled with ticks kept and not pushed back; a Jira criterion edit reaches the task.
- bun test (919 pass), check (no new warnings), check:types, build twice (identical). check:dist differs only by the rebuilt dist of this change, until it is committed.

## AC #7 (stray `-`): not traced
Not reproduced. Ruled out: MCP Atlassian 0.23.1 and 0.24.10 markdown_to_jira/clean_jira_text and markdown_to_adf/adf_to_text over 3 push/read passes for 24 criterion texts (trailing `-`, `--`, em dash, trailing spaces, backslash, inline code, bold, links, wiki-special characters, hard breaks); the old extractor in a simulated push/pull loop (gives `x text` on Server and zero criteria on Cloud, no `-`); and Backlog.md 1.53 `--ac` with `x text`, `-   text` and `text -`. The reader and `criterionKey` strip it whatever its origin. To trace: run `jira_get_issue` on an affected issue and look at the raw criteria lines.

## AC #6 (renderedFields): not built
In 0.24.10, `jira_get_issue` with `expand=renderedFields` returns `rendered_fields.description` as Jira's HTML; `_restrict_rendered_html` only rewrites issue links, so task state survives if Jira renders it. Neither Atlassian's documentation nor the image (no tests shipped) shows how a task list renders, so nothing was built. Live steps: push a task with one ticked and one unticked criterion to Jira Cloud; call `jira_get_issue` with `issue_key=<KEY>`, `fields=description`, `expand=renderedFields`; record whether `rendered_fields.description` marks the DONE item (`data-task-state="DONE"`, `checked`, a class); if it does, add it in `getIssue` (merged with any expand) and take ticks from it by text.

## AC #8: needs a live site
On a project with Done tasks whose criteria are all ticked, on the 0.24.10 image: `backlog-jira sync --all --strategy prefer-jira --dry-run` plans no criteria changes; run it for real, then `backlog-jira pull --import`; `git diff backlog/tasks` shows no criteria changes; edit one criterion in Jira, sync, and check the edit arrives and the others stay ticked.

## Follow-up found
On Server/Data Center a pull writes `Implementation Plan:`/`Implementation Notes:` into the task description: `stripAcceptanceCriteriaFromDescription` removes only the criteria block. Pre-existing, not changed here.

## AC #7 (stray `-`): origin found in TASK-375 (hypothesis, not checked)
Jira Cloud's REST v2 (which `jira_get_issue` reads) renders the stored ADF as wiki markup, and Atlassian's published ADF-to-wiki encoder (`@atlaskit/editor-wikimarkup-transformer` 12.2.4, `encoder/nodes/taskItem.js`) writes a DONE task item as strikethrough, `* -text-`, and a TODO item as `* text`. MCP Atlassian's `clean_jira_text` (0.23.1 and 0.24.10 alike) leaves wiki strikethrough as is, so a ticked criterion reads back as `- -text-` (recorded in test/fixtures/mcp-roundtrip/criteria-wiki-read.json). Earlier extractors kept the dash on one side, hence the trailing `-` (0.4.0 stored `text-`). Not checked: that Jira Cloud's v2 renderer is this encoder is inferred, not observed. To confirm: `jira_get_issue` on an issue with one ticked and one unticked criterion; the ticked one reads `- -text-`, the unticked `- text`. TASK-375 ignores the dashes either way.
<!-- SECTION:NOTES:END -->
