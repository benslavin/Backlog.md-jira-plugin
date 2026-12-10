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
2. Criteria are matched with the task's by text. When they all match, only ticks Jira's text carries are checked or unchecked (`--check-ac` / `--uncheck-ac`); nothing is removed or re-added
3. When criteria were added, removed or edited in Jira, the task's criteria are replaced by Jira's. A criterion whose text is unchanged keeps the task's text and, when Jira's text cannot carry ticks, the task's tick
4. The description is updated without the AC section (AC stored separately)

### Reading criteria back from Jira

Push writes the criteria as a Markdown task list, and Jira stores the ticks (a task list with `DONE` items on Jira Cloud, `* [x]` wiki markup on Server/Data Center). MCP Atlassian returns the description as text, and not every form of that text carries the ticks:

| Description text read back | Example | Ticks |
|---|---|---|
| Markdown task items | `- [x] Done one.` / `- [ ] Not yet.` | read |
| Server/Data Center (wiki converted to Markdown) | `- x Done one.` / `-   Not yet.` | read |
| Plain bullets | `- Done one.` | not carried |
| Jira Cloud (`adf_to_text`) | `Done one.` on a line of its own, no bullet | not carried |

On Jira Cloud, `adf_to_text` also joins every block with a single newline, so the criteria section ends at the next section heading (`Implementation Plan:`, `Implementation Notes:`) rather than at a blank line, and a criterion with inline code, bold or a link comes back split over several lines, which are joined again.

**Tick state is not read back from text that cannot carry it, and the task's ticks are kept.** Ticks are then not compared at all: a tick-only difference is never a Jira-side change, so `sync --strategy prefer-jira` and `pull` leave the task's ticks alone. Tick criteria in Backlog (`backlog task edit <id> --check-ac <n>`): a tick changed in Backlog is still detected and pushed. Criteria text added, removed or edited in Jira still reaches the task.

Criteria are matched by text with whitespace collapsed and without a trailing `-` (so `Done one -` matches `Done one`). Against Jira Cloud text, inline code and bold markers and link targets are ignored too, as that text cannot carry them.

To decide whether Jira changed its criteria (or its description) since the last sync, they are compared with the Jira snapshot by their words: bold and italic markers of any count (`**Label*` and `****Label**` alike), `{{code}}` against `` `code` ``, table cell padding, list markers and indentation, and blank lines are ignored, while `_` inside a word (`snake_case`) is kept. A criterion MCP Atlassian only reads back in another formatting, as after an upgrade of the pinned release, is therefore not pulled, and when Jira does add, remove or edit a criterion, the criteria it still holds keep the task's text. The comparison only decides: criteria written to the task are Jira's text, and `pull --force` writes Jira's text whatever the formatting. Criteria edited in Backlog are compared exactly, so a formatting-only edit is still pushed.

### Bidirectional Sync

The sync command uses the same logic as push/pull depending on which side changed:
- If only Backlog changed: Push AC to Jira
- If only Jira changed: Pull AC from Jira
- If both changed: Conflict resolution applies (based on strategy)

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
2. If only ticks differ, check or uncheck them (when Jira's text carries ticks)
3. If texts differ, remove all Backlog AC and add Jira's, keeping the task's text and tick for criteria whose text is unchanged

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
2. **Ticks from Jira Cloud**: a criterion ticked or unticked in Jira Cloud's UI does not reach the task, as the description text MCP Atlassian returns does not carry ticks. Tick criteria in Backlog
3. **Numbering lost**: AC numbers (#1, #2) in Backlog not preserved in Jira
4. **Order dependency**: AC must appear in same order to avoid unnecessary updates
5. **Text-only**: No support for rich formatting in AC text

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
