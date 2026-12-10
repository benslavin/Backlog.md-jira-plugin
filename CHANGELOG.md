# Changelog

This project is a fork of [eciuca/Backlog.md-jira-plugin](https://github.com/eciuca/Backlog.md-jira-plugin), published as `@benslavin/backlog-jira`. It follows [Semantic Versioning](https://semver.org/) on its own version line, starting at 0.3.0. Changes to the `.backlog-jira/` file formats (config, link records, `sprints.json`) count as breaking. The CLI command is `backlog-jira`.

## [Unreleased]

## [0.4.2] - 2026-12-10

### Fixed

- Acceptance criteria are no longer rewritten or unticked because of how Jira Cloud reads them back. With 0.4.1 on Jira Cloud, unedited tasks were still pulled under `prefer-backlog` and `prefer-jira`, and tasks edited locally became conflicts: each pull turned `- [x] #1 text` into `- [ ] #1 -text`, adding a dash and losing every tick. Jira Cloud renders a ticked task item as wiki strikethrough (`* -text-`, as Atlassian's ADF-to-wiki encoder writes it) when the description is read through REST v2, which MCP Atlassian (0.23.1 and 0.24.10 alike) returns as `- -text-` with no tick; 0.4.0 stored `text-` and 0.4.1 `-text`, which no longer matched the task's `text`, so the pull removed every criterion and added Jira's back unticked. This most likely also explains the stray trailing `-` that 0.4.0 left on some criteria. Now:
  - a single `-` directly against either end of a criterion is ignored: `-text-`, `-text`, `text-` and `text` are the same criterion, and a criterion Jira adds arrives without them. A `- ` list marker (a dash and a space), `--flag` and dashes inside the text (`well-known`) are kept. A task whose issue reads its criteria back this way is `Rebaselined`, its file unchanged;
  - a pull never unticks a criterion because Jira cannot show its tick, on every path: `pull`, `pull --import` of a linked task, `sync`, `sync --strategy prefer-jira`, and a conflict resolved for Jira (by strategy or in the prompt). The criteria a task takes from Jira are matched to its own, by text, then by words, then, when both lists hold as many criteria, the rest in order; each keeps the tick of the criterion it matches, so a criterion reworded in Jira keeps its tick, and only one Jira added arrives unticked. Criteria Jira removed or added still reach the task;
  - a criterion matching the task's ignoring formatting keeps the task's text (`pull --force` still writes Jira's);
  - mapped text fields (such as `comment`) are compared with their Jira snapshot by their words, like descriptions, so a value read back with other bold markers or escaped emphasis (`\*\*text\*\*` against `__text__`) is not pulled, while a real word change is; mapped lists are compared exactly. A pull writes a mapped field only when Jira changed it;
  - `sync -v` (with `--dry-run` too) lists, per task it pushes, pulls, rebaselines or reports as a conflict, the fields changed in Backlog, those changed in Jira by their words, those Jira only reads differently, and for conflicts those changed on both sides.

  Tasks 0.4.1 already pulled keep their damaged criteria (`-text`, unticked), as they now match Jira's reading. Restore them from git (`git log -p -- backlog/tasks` shows the pull's change) or re-enter them with `backlog task edit` (`--remove-ac`, `--ac`, `--check-ac`), then `backlog-jira push <task>`. If the damaged criteria were also pushed, Jira holds them with literal dashes: `backlog-jira push --force <task>` rewrites the issue's whole description (description, acceptance criteria, implementation plan and notes) from the task, whatever the sync state, and like any edit notifies the issue's watchers. Criteria that only read back as `-text-` need nothing: that is Jira's rendering of a ticked item, not stored text.

## [0.4.1] - 2026-12-10

### Fixed

- Upgrading no longer pulls issues nobody edited. After 0.4.0's move from MCP Atlassian 0.23.1 to 0.24.10, Jira descriptions read back in a different formatting than the snapshots written by the old reader, so on Jira Cloud about a third of linked tasks counted as changed in Jira, under `prefer-backlog` too, and each pull wrote 0.24.10's lossy reading over the task file: table rows squashed (`| a | b |` to `|a|b|`), inline code read back as `{{GET /items/{id}}}`, malformed bold (`**Label*`) gaining asterisks with every round trip. Tasks also edited locally became conflicts. 0.4.0's upgrade note, that a task is rebaselined "or pulls the new reading once", was wrong: on Jira Cloud that one pull degrades every affected file. Now:
  - whether Jira changed a description or acceptance criteria since its snapshot is decided by their words, ignoring formatting: table cell padding and separator rows, `{{text}}` against `` `text` ``, runs of `*` and `_` used as bold or italic markers (balanced or not; `_` inside a word such as `snake_case` is kept), list markers, indentation and blank lines, backslash escapes and a trailing `-` on a criterion. The comparison only decides: nothing normalized is ever written to a task or to Jira;
  - an issue that differs from its snapshot only in formatting is unchanged in Jira. With nothing else changed the task is `Rebaselined` (snapshots refreshed to the new reading, neither side written), and the summary counts those only read differently by a new MCP Atlassian reader. A task edited locally is pushed, not reported as a conflict, under every strategy. Content matching across the sides (0.3.5's rebaseline) uses the same comparison for descriptions and criteria the task has not changed;
  - a pull writes only the fields Jira changed since its snapshot: an assignee, label or status changed in Jira no longer rewrites the description, and criteria Jira still holds keep the task's text when Jira adds, removes or edits one. `pull` of a task changed only in Backlog writes nothing and reports it skipped (it used to write Jira's values over the local edits). `sync`'s `prefer-jira` writes the fields changed on either side, not every field whose formatting differs;
  - Backlog-side comparisons stay exact, so a formatting-only edit made in a task is still pushed; a formatting-only edit made in Jira is not pulled. `pull --force` and `push --force` still write whatever the chosen side holds;
  - each snapshot records the reader that wrote it (`"reader": "mcp-atlassian 0.24.10"`, derived from the pinned release). Snapshots without one are read as written by an older reader; older plugin versions read only `hash` and `payload` and still read the new snapshots. `computeHash` is unchanged.

  After upgrading, `backlog-jira sync --all --dry-run` reports the affected tasks as `Rebaselined`; tasks whose files 0.4.0 already pulled keep that text until edited.

## [0.4.0] - 2026-12-10

### Changed

- Every command runs MCP Atlassian 0.24.10, pinned by digest (`ghcr.io/sooperset/mcp-atlassian:0.24.10@sha256:e8e3f1be…`), instead of `ghcr.io/sooperset/mcp-atlassian:latest`, whose version depended on each machine's Docker cache (0.23.1 on a stale cache, 0.24.10 on a fresh pull). `mcp.dockerImage` in `.backlog-jira/config.json` runs another image, and `backlog-jira doctor` reports the image in use and warns when it is not the tested default. MCP Atlassian 0.24.0 and later honour `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE` (see the README for passing a CA bundle into the container).
- After upgrading, Jira Server/Data Center descriptions with nested lists, an issue key in brackets after a link (`[PROJ-12]` is now read as `PROJ-12`) or link titles read back differently, as 0.24.10 converts them more faithfully: the next `sync` or `pull` rebaselines such a task when the contents match, or pulls the new reading once. It is not pushed back.
- Dependencies: pino 8 → 10 and pino-pretty 10 → 13.0 (both installed with the plugin, not bundled; pino 10 needs Node 20 or later, the plugin's minimum), and commander 12 → 14 (bundled). Output, option parsing and logging are unchanged, except that help text now wraps at 80 columns instead of 79 when not run in a terminal. Commander 13 and later reject extra command arguments (`backlog-jira status foo`); the plugin keeps ignoring them, as before. chalk stays on 5 and commander on 14: chalk 6 and commander 15 need Node 22. pino-pretty stays on 13.0: 13.1 and later install strip-json-comments 5.1, which declares Node 22, so `npm install` would warn on Node 20.
- Development: TypeScript 5.9 → 7.0 (the native compiler; `check:types` checks the same files and reports the same errors) and bun-types 1.4.5. The Node type definitions stay on 20.x to match the minimum supported Node. The release workflow pins `actions/checkout` to the v4.4.0 commit SHA.

### Fixed

- Acceptance criteria ticks are no longer lost when Jira's description is read back. Push stores the ticks in Jira, but MCP Atlassian (0.23.1 and 0.24.10 alike) returns the description as text: on Jira Cloud as bare lines with no bullet or tick, and on Server/Data Center as `- x text` / `-   text`. A scheduled `pull --import` plus `sync --all --strategy prefer-jira` therefore removed and re-added the criteria of Done tasks unticked (on Jira Cloud, removed them altogether). Now:
  - a Jira payload equal to the one stored in its snapshot is not a Jira change, with or without field mappings (push and pull store the snapshot under the synced hash, which the read-back never matched), and likewise for the Backlog side, so a pulled task is no longer pushed back;
  - criteria are read from all of these forms: ticks from `- [x]` and from the Server/Data Center form, and, from Jira Cloud's bare lines and plain bullets, criteria with ticks marked unknown. On Jira Cloud the section ends at the next heading (`Implementation Plan:`), and criteria split over lines by inline code, bold or links are joined;
  - criteria are matched by text, ignoring a trailing `-` and whitespace, and a tick-only difference counts only when both sides carry ticks. A pull keeps the task's ticks (and text) for criteria Jira still holds, and changes only the ticks that differ instead of removing and re-adding every criterion. Criteria added, removed or edited in Jira still reach the task, and a tick changed in Backlog is still pushed;
  - `computeHash` is unchanged, so upgrading does not mark tasks as changed. A task whose snapshot was read by an earlier version may be pulled once, which leaves its criteria as they are.
- `create-issue`, and `push` of a task with no issue, create the issue unassigned and print a warning naming the assignee when Jira cannot resolve the task's assignee. MCP Atlassian 0.24.10 refuses to create such an issue, where earlier versions created it unassigned. The issue is recorded as unassigned, so the next pull keeps the task's assignee. `create-issue` now sends the assignee through the assignee mapping (`backlog-jira map-assignees`), as push does, and falls back to the Backlog name without its `@`.
- `backlog-jira map-assignees interactive` finds Jira users again. It searched through the MCP tool `jira_search_user`, which neither MCP Atlassian 0.23.1 nor 0.24.10 provides, so no user was ever found. It now searches the users assignable in `jira.projectKey` (`jira_search_assignable_users`) by name, username or email, and stores the user's email, else the Jira Cloud account ID, else the Server/Data Center username. A missing project key, no match, or a search Jira refuses (such as a project you cannot browse or assign in) is reported with the manual `map-assignees add` command instead of failing. The unused `resolveUserToAccountId` is removed.
- Field mappings to `self`, `fields`, `return_fields` or `issue_key` are rejected by `map-fields add` and `doctor`: MCP Atlassian 0.24.9 refuses these keys in issue updates, so such a mapping could never be pushed.
- Clearing a task's parent on Jira Server/Data Center through the parent field, which MCP Atlassian 0.24.0 refuses there, reports that the epic is cleared through the Epic Link field and how (the Epic Link field id, or `jira.epicLinkField`) instead of the raw tool error.

### Security

- The MCP TypeScript SDK is upgraded from 1.30.1 to 1.32.2 and the dependency tree refreshed, so `npm audit` reports no vulnerabilities (it reported 10: 2 critical, 5 high, 3 moderate). The bundle is rebuilt with cross-spawn 7.1.2 (Windows command and argument injection when spawning `docker`, fixed after 7.1.0) and zod 4.6.7 (memory exhaustion validating oversized collections, fixed in 4.6.6). Installed but not bundled: ajv 8.20.0, body-parser 2.4.0, path-to-regexp 8.4.2, proxy-addr 2.0.8, qs 6.17.2, zod-to-json-schema 3.25.2, and fast-copy 3.1.0 under pino-pretty.

## [0.3.5] - 2026-10-19

### Fixed

- `sync`, `pull` and `push` treat a task as in sync when its current Backlog and Jira content already match, even if its snapshots say otherwise. Each side used to be compared only with its own last snapshot, so a change in how payloads are computed (a parser fix such as 0.3.4's, a normalizer change, a new mapped field) made every affected task look changed and rewrote Jira with identical content, notifying its watchers, and the same edit made on both sides (such as the same status) was reported as a conflict. Such tasks now only have their snapshots refreshed, with nothing written to Jira or to the task file, and are counted as `Rebaselined` in the summary (reported without saving under `--dry-run`). A future parser or normalizer change therefore no longer causes a one-time burst of pushes for tasks whose content already matches. Descriptions are compared as push writes them to Jira (with acceptance criteria, plan and notes) with whitespace normalized: line endings, trailing spaces and runs of blank lines. Other differences, including Markdown/Jira conversion differences, still sync as before. `pull --force` and `push --force` still always write. This also stops the needless push of an imported or pulled task with acceptance criteria on the next `sync` when no field mappings are configured.

## [0.3.4] - 2026-10-19

### Fixed

- Task descriptions are read whole. The plugin parses `backlog task <id> --plain`, and treated any line ending in a colon as a new section, so a description line such as `Steps:` or `## Root cause:` ended the description: `create-issue` and push sent Jira the truncated text, and a pull could write it back over the task. Section text now keeps its blank lines, header fields are read only from the task header, and acceptance criteria only from their section, so description lines starting with `- [ ]`, `Status:` or `Task ` are no longer read as criteria, status or title. After upgrading, tasks whose descriptions have blank lines read as changed once: `sync` with `prefer-backlog` pushes them, restoring truncated Jira descriptions, and the `prompt` strategy asks about their description.

## [0.3.3] - 2026-10-01

### Fixed

- `create-issue` reads MCP Atlassian's `jira_create_issue` response, which wraps the created issue as `{ message, issue }` in the flat shape `jira_get_issue` returns. The plugin expected the REST shape (`key`, `id`, `fields`), so every `create-issue` failed with `missing required fields (key, id)` after the issue was created in Jira, leaving the task unlinked: the next `pull --import` imported the issue as a duplicate task and the next `create-issue` created a duplicate issue.

## [0.3.2] - 2026-09-30

### Fixed

- `create-issue` and pushes work with current MCP Atlassian, which takes `jira_create_issue`'s `additional_fields` and `jira_update_issue`'s and `jira_transition_issue`'s `fields` as JSON strings. The plugin sent objects, so every issue created with a priority, labels, parent or mapped field, and every push that changed a field, failed with `Input should be a valid string`.
- `sync` starts one MCP server per run instead of one per task. Its per-task pulls and pushes each started their own server (a Docker container, 10 at a time), which could time out with `MCP error -32001` and printed a startup banner for every task. Concurrent calls on a client that is still connecting now share the connection, and `sync` closes its client when it finishes.
- `pull` and `push` start the MCP server silently unless `--verbose`, as `sync` already did.

## [0.3.1] - 2026-09-30

### Added

- Parent and epic links: task parents follow their issues' Jira parents and epics (Epic Link on Jira Server/Data Center) on pull, push and sync, compared by linked Jira key, with `parent` conflicts in the prompt. `pull --import` imports parents before children as Backlog subtasks, and issues whose Jira parent is linked to no task are reported and get their parent once it is linked. Hierarchies Jira cannot represent without changing issue types are reported and left pending. `view` shows a task's parent and subtasks, and `doctor` lists parent links that cannot be synced. See `docs/parent-sync.md`.
- `create-issue` creates a subtask under the issue linked to the task's parent, or a standard issue when that parent is an epic, after checking the parent in Jira. `--parent` takes a Jira key or a task ID.
- Config: `sync.parentLinks` (default `true`) and `jira.epicLinkField`. Link records gain an optional `parentProblem`.

### Changed

- Issues are fetched with their `parent` (and Epic Link field), and tasks with a parent now carry it in sync payloads. After upgrading, the first `sync` pushes existing Backlog parents to issues without a parent and pulls Jira parents to tasks without one. Set `"sync": { "parentLinks": false }` to keep the previous behaviour.

### Fixed

- Tasks without a description are read with an empty description instead of Backlog.md's "No description provided" placeholder. Issues imported with an empty description no longer look changed on every push, and the placeholder is no longer pushed to Jira. Issues that already received it are left as they are.
- Mappings of `timeoriginalestimate`, `timeestimate`, `timespent` and `comment` pull values. MCP Atlassian only returns these inside `timetracking` and `comments`, so they were silently empty. Estimates are pulled as Jira's duration strings (`"1d"`) and need `"type": "string"`. Validation now rejects other types and push directions for these fields.
- `configure` and `map-fields fields` no longer offer system fields MCP Atlassian does not return, and `doctor` reports pull mappings of them.

## [0.3.0] - 2026-09-29

First fork release. Forked from upstream `main` at `6c77390` (2025-10-28), which includes upstream work released after v0.2.0.

### Added

- Sprint sync: a `sprint` field mapping represents one board's Jira sprints as Backlog milestones. Pull creates, renames, updates and archives milestones; push moves issues between sprints or to the backlog, with opt-in sprint creation. Sync compares sprints by id, with per-field sprint conflicts. The registry is `.backlog-jira/sprints.json`, sprint history appears in `view`, per-sprint counts in `status`, and there are `doctor` checks. See `docs/sprint-sync.md`.
- Custom field mapping (`fieldMappings`, `map-fields`) with pull, push and bidirectional sync, per-field conflicts, and failure reporting.
- Configurable built-in priority mapping and config-driven status normalization.
- Guided setup: `init` hands off to a step-by-step `configure` wizard (`--step` to revisit one step). It lists Jira projects, statuses and boards, detects credentials without storing tokens, offers checkbox status selection with a proposed mapping, ranks field suggestions by project, and lets Esc step back.
- `resolve` command, plus every task-taking `backlog-jira` command accepts the linked Jira key; linked pairs print as `TASK ⇄ KEY`.
- Import pulls every issue matching the filter (paginated on Jira Cloud and Server), and the filter step shows the match count.
- Prebuilt Node-targeted `dist/` is committed so git installs work with npm, pnpm and bun.

### Changed

- Compatible with Backlog.md 1.5x: task IDs are case-insensitive, and link records in `.backlog-jira/links/` survive `backlog task edit`.
- Interactive conflict resolution merges built-in fields one by one, so one-sided changes propagate.
- Removed the unused SQLite `SyncStore` and the `better-sqlite3` dependency.
- Updated dependencies, including `@modelcontextprotocol/sdk`, to clear audit advisories.

### Fixed

- `doctor` validates `jira.projectKey` as written by `init`.
- Env vars are no longer set to the string `"undefined"`; lint, type check and tests pass.
- Log lines and MCP server output no longer cover wizard prompts.
- Docs use the correct Jira env vars (`JIRA_URL`, `JIRA_EMAIL`).

### Upstream changes after v0.2.0 included in this release

- File-based storage replacing SQLite, assignee mapping with auto-discovery, sync of implementation plan and notes, YAML-safe titles and frontmatter parsing, detection of proxy/HTML login pages and Jira API v2 deprecation errors, `--verbose`, and priority mapping fixes.

## [0.2.0] - 2025-10-15

Last upstream release, published to npm as `backlog-jira`. See the upstream repository for earlier history.

[Unreleased]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.4.2...HEAD
[0.4.2]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/benslavin/Backlog.md-jira-plugin/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/eciuca/Backlog.md-jira-plugin/releases/tag/v0.2.0
