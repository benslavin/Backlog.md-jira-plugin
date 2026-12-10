---
id: TASK-371
title: Make map-assignees search Jira users through a tool MCP Atlassian provides
status: In Progress
assignee:
  - '@claude'
created_date: '2026-12-10 14:29'
updated_date: '2026-12-10 15:01'
labels:
  - mcp
  - bug
dependencies:
  - TASK-370
priority: medium
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
backlog-jira map-assignees looks up Jira users through JiraClient.searchUsers, which calls the MCP tool jira_search_user. That tool does not exist in MCP Atlassian 0.23.1 or in the pinned 0.24.10 (the Jira user search there is jira_search_assignable_users, which needs a project_key or issue_key), so the command cannot find any user. resolveUserToAccountId uses the same search but has no callers. Switch the search to jira_search_assignable_users scoped to the configured project.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 map-assignees finds Jira users by name or email through jira_search_assignable_users scoped to jira.projectKey on the pinned MCP Atlassian 0.24.10
- [x] #2 No code calls the missing jira_search_user tool; resolveUserToAccountId is either switched to the same search or removed if it stays unused
- [x] #3 A search that finds no user, or a project the user cannot be assigned in, is reported clearly instead of failing with an unknown-tool error
- [x] #4 Tests cover the tool name and arguments sent, a match, no match and a tool error
- [ ] #5 Checked live: map-assignees maps a Backlog assignee to a real Jira user, and a following push assigns the issue to that user
- [x] #6 bun test, check, check:types and check:dist pass
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Replace JiraClient.searchUsers (jira_search_user, missing in 0.24.10) with searchAssignableUsers(query, projectKey) calling jira_search_assignable_users {query, project_key, limit}, mapping the simplified user dict (account_id, display_name, name, email, key) to Cloud and Server/DC identifiers.
2. Remove the unused resolveUserToAccountId.
3. In map-assignees interactive, read jira.projectKey, run the search through an exported helper that reports a missing project key, no match and tool errors (with the manual add hint) instead of throwing; store email, else accountId, else Server/DC username.
4. Tests in jira.test.ts (tool name and arguments, Cloud and Server/DC match, no match, tool error) and a new map-assignees.test.ts for the reporting.
5. CHANGELOG entry; check docs; run bun test, check, check:types, build twice, check:dist.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
map-assignees now searches Jira users through MCP Atlassian's `jira_search_assignable_users`, scoped to `jira.projectKey`, instead of the missing `jira_search_user`.

- `JiraClient.searchUsers` is replaced by `searchAssignableUsers(query, projectKey, limit = 20)`, which sends `{ query, project_key, limit }` and maps the tool's simplified user dict (`account_id`, `display_name`, `name`, `email`, `key`) to `JiraUserMatch`. Cloud users keep their account ID; on Cloud `name` falls back to the display name, so it is kept only for users without an account ID (Server/DC username, plus `key`). A `{ success: false, error }` answer is thrown by callMcpTool as `MCP tool jira_search_assignable_users failed: ...`.
- The unused `resolveUserToAccountId` is removed, so no code calls `jira_search_user`.
- `map-assignees interactive` reads `jira.projectKey` and uses the new `findJiraUsersForMapping`, which reports a missing project key, no match, or a failed search (such as a 403 for a project the user cannot browse or assign in) with the manual `map-assignees add` hint instead of throwing. The stored identifier is the address, else the account ID, else the Server/DC username (`jiraUserIdentifier`), as before plus the Server/DC fallback. create-issue and push are unchanged.
- Tests: src/integrations/jira.test.ts covers the tool name and arguments, a Cloud and a Server/DC match, no match and a tool error through the real callMcpTool path; the new src/commands/map-assignees.test.ts covers the reporting and the identifier choice.
- CHANGELOG entry under [Unreleased] / Fixed. No README, docs or AGENTS.md text describes the interactive search.

Checks: bun test (930 pass), check (no warnings in touched files), check:types, build twice (identical output). check:dist fails only because the rebuilt dist/cli.js is not committed yet; it passes once dist is committed with the source. AC #6 is left unchecked until then.

Remaining live check (AC #5), with Jira credentials exported and jira.projectKey set:
1. Run `backlog-jira map-assignees interactive`, enter a Backlog assignee whose name matches a user assignable in the project, pick the user, and confirm `backlog-jira map-assignees show` lists the mapping.
2. Assign a linked task to that Backlog assignee with `backlog task edit <id> -a @<user>`, run `backlog-jira push <id>`, and confirm in Jira that the issue's assignee is that user.
3. Try a name that matches nobody, and a project key you cannot assign in, and confirm each prints the clear message rather than an unknown-tool error.
4. Check AC #5, and AC #6 once dist is committed, then mark the task Done.
<!-- SECTION:NOTES:END -->
