# Acceptance Criteria Synchronization

## Overview

The backlog-jira plugin supports bidirectional synchronization of acceptance criteria (AC) between Backlog.md tasks and Jira issues. Acceptance criteria are embedded in Jira issue descriptions using markdown checkbox format.

## Format

### In Backlog Tasks

Acceptance criteria in Backlog tasks are stored as structured data:

```markdown
## Acceptance Criteria

- [ ] #1 First criterion
- [x] #2 Second criterion (checked)
- [ ] #3 Third criterion
```

### In Jira Issues

Acceptance criteria are embedded in the issue description after a special section marker:

```markdown
Description text goes here...

Acceptance Criteria:
- [ ] First criterion
- [x] Second criterion (checked)
- [ ] Third criterion
```

## Sync Behavior

### Push (Backlog → Jira)

When pushing a task to Jira:
1. The task's acceptance criteria are formatted as markdown checkboxes
2. Any existing "Acceptance Criteria:" section in the Jira description is removed
3. The formatted AC section is appended to the description
4. Checked/unchecked state is preserved using `[x]` and `[ ]` markers

### Pull (Jira → Backlog)

When pulling a Jira issue to Backlog:
1. The "Acceptance Criteria:" section is extracted from the Jira description (see [Reading criteria back from Jira](#reading-criteria-back-from-jira))
2. Criteria are matched with the task's (see [Matching criteria and keeping ticks](#matching-criteria-and-keeping-ticks)). When they all match, only ticks Jira's text carries are checked or unchecked (`--check-ac` / `--uncheck-ac`); nothing is removed or re-added
3. When criteria were added, removed or edited in Jira, the task's criteria are replaced by Jira's. A criterion matching one of the task's keeps the task's text, and, when Jira's text cannot carry ticks, every criterion keeps the task's tick: only one Jira added arrives unticked
4. The description is updated without the AC section (AC stored separately)

### Reading criteria back from Jira

Push writes the criteria as a Markdown task list, and Jira stores the ticks (a task list with `DONE` items on Jira Cloud, `* [x]` wiki markup on Server/Data Center). MCP Atlassian returns the description as text, and not every form of that text carries the ticks:

| Description text read back | Example | Ticks |
|---|---|---|
| Markdown task items | `- [x] Done one.` / `- [ ] Not yet.` | read |
| Server/Data Center (wiki converted to Markdown) | `- x Done one.` / `-   Not yet.` | read |
| Plain bullets | `- Done one.` | not carried |
| Jira Cloud (`jira_get_issue`, REST v2) | `- -Done one.-` (ticked) / `- Not yet.` | not carried |
| Jira Cloud (`adf_to_text`) | `Done one.` on a line of its own, no bullet | not carried |

On Jira Cloud, `jira_get_issue` reads the description through REST v2, where Jira renders the stored document as wiki markup. Atlassian's ADF-to-wiki encoder writes a ticked task item as strikethrough (`* -Done one.-`) and an unticked one as a plain bullet (`* Not yet.`), and MCP Atlassian (0.23.1 and 0.24.10 alike) reads them back as `- -Done one.-` and `- Not yet.`. The dashes are formatting, not part of the criterion: a single `-` directly against either end of the text is ignored (`-text-`, `-text`, `text-` and `text` are the same criterion), and dropped from a criterion Jira adds. A `- ` list marker (a dash and a space), `--flag` and dashes inside the text (`well-known`) are kept. The ticks are still treated as unknown, since a criterion struck through in Jira's editor reads the same.

On Jira Cloud, `adf_to_text` also joins every block with a single newline, so the criteria section ends at the next section heading (`Implementation Plan:`, `Implementation Notes:`) rather than at a blank line, and a criterion with inline code, bold or a link comes back split over several lines, which are joined again.

**Tick state is not read back from text that cannot carry it, and the task's ticks are kept.** Ticks are then not compared at all: a tick-only difference is never a Jira-side change, so `sync --strategy prefer-jira` and `pull` leave the task's ticks alone. Tick criteria in Backlog (`backlog task edit <id> --check-ac <n>`): a tick changed in Backlog is still detected and pushed. Criteria text added, removed or edited in Jira still reaches the task.

Criteria are matched by text with whitespace collapsed and without the dashes above (so `Done one -` and `-Done one-` match `Done one`). Against Jira Cloud text, inline code and bold markers and link targets are ignored too, as that text cannot carry them.

### Matching criteria and keeping ticks

Every pull path (`pull`, `pull --import` of a linked task, `sync`, `sync --strategy prefer-jira`, and a conflict resolved for Jira, by strategy or in the prompt) builds the task's criteria the same way, from Jira's list:

1. Each Jira criterion is matched to one of the task's, each used once: by text, then by words (ignoring formatting, as below), then, when both lists hold as many criteria, the remaining ones in order (a criterion reworded in Jira).
2. When Jira's text cannot carry ticks, each criterion takes the tick of the task criterion it matches. Only a criterion with no match, which Jira added, arrives unticked: **a pull never unticks a criterion because Jira cannot show its tick.** Ticks Jira's text does carry (Markdown task items, the Server/Data Center form) are taken from Jira.
3. A criterion matched by text or by words keeps the task's text; one matched only by its position (reworded) takes Jira's. `pull --force` writes Jira's text for criteria matched by words too.


To decide whether Jira changed its criteria (or its description, or a text field mapped with `fieldMappings`, such as `comment`) since the last sync, they are compared with the Jira snapshot by their words: bold and italic markers of any count (`**Label*` and `****Label**` alike), escaped ones (`\*\*text\*\*` and `\_\_text\_\_`), `{{code}}` against `` `code` ``, table cell padding, list markers and indentation, the dashes around a criterion, and blank lines are ignored, while `_` inside a word (`snake_case`) is kept. Mapped lists (labels, multi-option fields) are compared exactly. A criterion MCP Atlassian only reads back in another formatting, as after an upgrade of the pinned release, is therefore not pulled, and when Jira does add, remove or edit a criterion, the criteria it still holds keep the task's text. The comparison only decides: nothing normalized is written, and `pull --force` writes Jira's text whatever the formatting. Criteria edited in Backlog are compared exactly, so a formatting-only edit is still pushed.

### Bidirectional Sync

The sync command uses the same logic as push/pull depending on which side changed:
- If only Backlog changed: Push AC to Jira
- If only Jira changed: Pull AC from Jira
- If both changed: Conflict resolution applies (based on strategy)

`backlog-jira sync --dry-run -v` lists, for each task it would push, pull, rebaseline or report as a conflict, the fields changed in Backlog, the fields changed in Jira (by their words), the Jira fields only read differently, and for conflicts the fields changed on both sides:

```
Changed fields:
  TASK-12 ⇄ PROJ-77 pull (Backlog: none; Jira: acceptanceCriteria)
  TASK-14 ⇄ PROJ-80 rebaseline (Backlog: none; Jira: none; Jira read differently: acceptanceCriteria)
```

### Criteria an earlier version left in Jira or in the task

0.4.1 and earlier did not ignore the dashes Jira Cloud wraps ticked criteria in, so a pull could rewrite a Done task's criteria as `-text` (or `text-`), unticked. Upgrading does not undo that, since the damaged text now matches Jira's reading:

1. Restore the task's criteria: from git (`git log -p -- backlog/tasks` shows the pull's change), or re-enter them with `backlog task edit` (`--remove-ac`, `--ac`, `--check-ac`).
2. Push: `backlog-jira push TASK-12`. If the damaged criteria were already pushed, Jira holds them with literal dashes; `backlog-jira push --force TASK-12` rewrites the issue's whole description (description, acceptance criteria, implementation plan and notes) from the task, whatever the sync state. Like any edit, it notifies the issue's watchers.

Criteria that only read back as `-text-` need nothing: that is Jira's rendering of a ticked item, not text stored in Jira.

## Edge Cases

### Multiple AC Sections

If a Jira description contains multiple "Acceptance Criteria:" sections, only the first one is read: the first heading on a line of its own, or else the first mention of "Acceptance Criteria". After a mention in running text, only list items are read as criteria, never bare lines.

### AC in Middle of Description

When pushing, any existing AC section (anywhere in the description) is removed before the new one is appended. This ensures AC always appear at the end of the description.

### Empty AC Lists

- Pushing a task with no AC: Jira description contains only the base description
- Pulling an issue with no AC section: No AC operations are performed on the Backlog task
- If AC section exists but is empty: Treated the same as no AC section

### Mixed Case Headers

The AC section header matching is case-insensitive:
- "Acceptance Criteria:"
- "acceptance criteria:"
- "ACCEPTANCE CRITERIA:"

All variations are recognized.

## Implementation Details

### Format Functions

**`formatAcceptanceCriteriaForJira(ac)`**
- Converts AC array to markdown format
- Returns string: `\n\nAcceptance Criteria:\n- [ ] text\n- [x] text`

**`stripAcceptanceCriteriaFromDescription(desc)`**
- Removes AC section from description text
- Uses regex to find and strip the section

**`mergeDescriptionWithAc(desc, ac)`**
- Combines clean description with formatted AC
- Ensures AC always appears at the end

### Sync Strategy

On pull:
1. Compare AC lists between Backlog and Jira by text
2. Build the task's criteria from Jira's with `criteriaFromJira` (src/utils/normalizer.ts), which matches them and never unticks one for unknown ticks
3. If only ticks differ, check or uncheck them; if texts differ, remove all Backlog AC and add the new list

### Future Enhancements

Potential improvements for AC sync:
- **Smart diff/merge**: Match AC by text similarity, preserve edits
- **Conflict resolution**: Interactive UI for AC-level conflicts
- **Custom formatting**: Allow users to customize AC section format
- **Numbering**: Preserve AC numbering from Backlog in Jira

## Examples

### Example 1: Creating a New Jira Issue

**Backlog Task:**
```
Title: Add login feature
Description: Implement user login functionality

Acceptance Criteria:
- [ ] #1 User can login with email and password
- [ ] #2 Login form validates inputs
- [ ] #3 Error messages display for invalid credentials
```

**Resulting Jira Issue:**
```
Summary: Add login feature
Description:
Implement user login functionality

Acceptance Criteria:
- [ ] User can login with email and password
- [ ] Login form validates inputs
- [ ] Error messages display for invalid credentials
```

### Example 2: Updating from Jira

**Jira Issue (after edit):**
```
Description:
Implement user login functionality with 2FA support

Acceptance Criteria:
- [x] User can login with email and password
- [x] Login form validates inputs
- [ ] Error messages display for invalid credentials
- [ ] 2FA code verification works
```

**Backlog Task (after pull):**
```
Description: Implement user login functionality with 2FA support

Acceptance Criteria:
- [x] #1 User can login with email and password
- [x] #2 Login form validates inputs
- [ ] #3 Error messages display for invalid credentials
- [ ] #4 2FA code verification works
```

## Limitations

1. **No partial sync**: AC text changes result in full replacement (tick-only changes do not)
2. **Ticks from Jira Cloud**: a criterion ticked or unticked in Jira Cloud's UI does not reach the task, as the description text MCP Atlassian returns does not carry ticks. Tick criteria in Backlog. A criterion reworded in Jira keeps the tick at its position, and one Jira adds arrives unticked
3. **Leading dashes**: a criterion Jira adds beginning with a single `-` against its first word (`-v prints the version`) arrives without it, as that dash cannot be told from Jira Cloud's strikethrough
4. **Numbering lost**: AC numbers (#1, #2) in Backlog not preserved in Jira
5. **Order dependency**: AC must appear in same order to avoid unnecessary updates
6. **Text-only**: No support for rich formatting in AC text

## Testing

To test AC synchronization:

1. **Create a task with AC**
   ```bash
   backlog task create "Test task" --ac "First criterion" --ac "Second criterion"
   ```

2. **Push to Jira**
   ```bash
   cd backlog-jira
   ./dist/cli.js push task-123
   ```

3. **Verify in Jira**
   - Check that AC appear in description
   - Verify checkbox format

4. **Edit AC in Jira**
   - Change AC text or checked state
   - Add/remove AC

5. **Pull from Jira**
   ```bash
   ./dist/cli.js pull task-123
   ```

6. **Verify in Backlog**
   ```bash
   backlog task task-123
   ```

## Troubleshooting

### AC not appearing in Jira

- Verify the task has AC before pushing
- Check logs for errors during push
- Manually inspect the description field in Jira

### AC not syncing from Jira

- Ensure the section header is exactly "Acceptance Criteria:"
- Check that checkboxes use `- [ ]` or `- [x]` format
- Verify pull command completed without errors

### Duplicate AC

- May occur if AC are manually added both in Backlog and Jira
- Run sync command to reconcile

### Checked state not preserved

- Verify checkbox format: `- [x]` for checked, `- [ ]` for unchecked
- On Jira Cloud, ticks set in Jira are not read back (see [Reading criteria back from Jira](#reading-criteria-back-from-jira)): tick criteria in Backlog and push
- Check logs for AC sync operations during pull
