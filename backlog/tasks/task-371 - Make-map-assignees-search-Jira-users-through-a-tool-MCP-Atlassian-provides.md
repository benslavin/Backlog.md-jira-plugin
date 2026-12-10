---
id: TASK-371
title: Make map-assignees search Jira users through a tool MCP Atlassian provides
status: To Do
assignee: []
created_date: '2026-12-10 14:29'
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
- [ ] #1 map-assignees finds Jira users by name or email through jira_search_assignable_users scoped to jira.projectKey on the pinned MCP Atlassian 0.24.10
- [ ] #2 No code calls the missing jira_search_user tool; resolveUserToAccountId is either switched to the same search or removed if it stays unused
- [ ] #3 A search that finds no user, or a project the user cannot be assigned in, is reported clearly instead of failing with an unknown-tool error
- [ ] #4 Tests cover the tool name and arguments sent, a match, no match and a tool error
- [ ] #5 Checked live: map-assignees maps a Backlog assignee to a real Jira user, and a following push assigns the issue to that user
- [ ] #6 bun test, check, check:types and check:dist pass
<!-- AC:END -->
