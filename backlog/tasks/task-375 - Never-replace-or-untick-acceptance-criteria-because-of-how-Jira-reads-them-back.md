---
id: TASK-375
title: >-
  Never replace or untick acceptance criteria because of how Jira reads them
  back
status: To Do
assignee: []
created_date: '2026-12-10 16:56'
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
- [ ] #1 The criterion key and cleanCriterionText treat -text-, -text, text- and text alike (a single dash directly against the text); a '- ' list marker, well-known (vs wellknown) and a real leading word are unaffected; unit tests cover each
- [ ] #2 A task with ticked criteria whose issue reads its criteria back as -text- with unknown ticks is rebaselined, not pulled, and its file is unchanged
- [ ] #3 With unknown Jira ticks no pull path unticks a criterion, including pull, pull --import, sync --strategy prefer-jira and prefer-jira resolving a conflict: with equal counts and no one-to-one text match, ticks are kept by position
- [ ] #4 When Jira's criterion matches the task's ignoring formatting, the task's text is kept
- [ ] #5 A criterion really added, removed or reworded in Jira still reaches the task, and a newly added one arrives unticked
- [ ] #6 Mapped string fields (such as comment) are compared ignoring formatting like descriptions, so a value differing only in bold markers is not pulled, while a real word change still is
- [ ] #7 Escaped emphasis compares as formatting: \*\*text\*\* and \_\_text\_\_ reach the same description key
- [ ] #8 sync --dry-run -v lists, per task, the fields that made it pull, push or conflict
- [ ] #9 Checked on a project whose Jira descriptions hold -text- criteria: sync --all --dry-run pulls only tasks Jira really changed under both strategies, and after a real prefer-jira sync every criterion keeps its tick and text
- [ ] #10 CHANGELOG entry explains how to rewrite criteria an earlier version left as -text- in Jira; bun test, check, check:types and check:dist pass
<!-- AC:END -->
