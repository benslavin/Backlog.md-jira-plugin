---
id: TASK-367
title: Pin MCP Atlassian to 0.24.10 and adapt to its behaviour changes
status: In Progress
assignee:
  - '@claude'
created_date: '2026-12-10 14:00'
updated_date: '2026-12-10 14:14'
labels:
  - mcp
  - dependencies
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The plugin runs ghcr.io/sooperset/mcp-atlassian:latest, so the version in use depends on each machine's Docker cache (0.23.1 on a stale cache, 0.24.10 on a fresh pull) and 0.24.x changed behaviour in 0.24.0, 0.24.5, 0.24.8, 0.24.9 and 0.24.10. Pin a tested version and adapt to the changes that reach the tools the plugin calls: jira_create_issue now fails on an assignee it cannot resolve (0.24.10), jira_update_issue refuses the keys self, fields, return_fields and issue_key in its fields (0.24.9), parent: null clears on Cloud and errors on Server/DC (0.24.0), and Markdown/wiki conversion changed for lists, links and [KEY] text (0.24.5, 0.24.8, 0.24.10).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Every command starts ghcr.io/sooperset/mcp-atlassian:0.24.10 pinned by digest by default; the existing image override still works; README, docs/AUTHENTICATION.md and tests no longer reference :latest
- [x] #2 backlog-jira doctor reports the MCP Atlassian image in use and warns when it is not the tested default
- [x] #3 create-issue with a Backlog assignee Jira cannot resolve still creates the issue, unassigned, and prints a warning naming the assignee; a resolvable assignee is set
- [x] #4 doctor and map-fields add reject a field mapping whose Jira field is self, fields, return_fields or issue_key
- [ ] #5 Setting and clearing a parent works on Jira Cloud with 0.24.10, and clearing through the parent field on Server/DC reports the Epic Link path rather than a raw tool error
- [x] #6 Descriptions written before the upgrade that read back differently under 0.24.10 (nested lists, [KEY] after a link, link titles) are rebaselined by content match or pulled once, never pushed back repeatedly; checked with round-trip fixtures in the 0.24.10 image
- [x] #7 Docs note that REQUESTS_CA_BUNDLE / CURL_CA_BUNDLE are honoured from 0.24.0 and how to change the pinned image
- [ ] #8 bun test, check, check:types and check:dist pass; a live smoke test on 0.24.10 (connect, doctor, pull, push, sync --dry-run, create-issue, a sprint move, parent set and clear) passes
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. One exported constant for the pinned image (src/integrations/mcp-image.ts), used by JiraClient and `mcp start`; `mcp.dockerImage` config override; update README, docs and tests
2. doctor: report the image in use, warn when not the tested default
3. create-issue/push: map the assignee, and on "Could not resolve assignee" create unassigned with a warning; snapshot records the issue as unassigned
4. Reject self/fields/return_fields/issue_key in validateFieldMappings (covers map-fields add and doctor)
5. setIssueParent: translate the Server/DC parent-clear refusal into the Epic Link path
6. Round-trip fixtures recorded in the 0.23.1 and 0.24.10 images; simulate sync with the real classification to show pull-once / rebaseline, never push
7. Docs: CA bundle note, how to change the image; CHANGELOG [Unreleased]
8. bun test, check, check:types, build
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Every command now runs MCP Atlassian 0.24.10 pinned by digest, and the plugin adapts to the 0.24.x changes that reach its tools. The live smoke test (AC #8) and the live part of AC #5 still need a Jira site.

- Image: `DEFAULT_MCP_ATLASSIAN_IMAGE` in src/integrations/mcp-image.ts, used by JiraClient and `mcp start`. New `mcp.dockerImage` config key overrides it (the `dockerImage` client option still works). README, docs/AUTHENTICATION.md, docs/external-mcp-server.md and the tests no longer reference :latest.
- doctor: new non-critical "MCP Atlassian image" check prints the image and warns when it is not the tested default (also when it is not pinned by digest). With an external server it names the command, and checks the Docker fallback image only when fallback is on.
- Assignees (0.24.10): createIssueWithMappedFields retries without the assignee when jira_create_issue fails with "Could not resolve assignee" and returns `unresolvedAssignee`. create-issue prints a warning naming the assignee. push (new issue) logs one. The Jira snapshot is hashed without the assignee, so the next pull keeps the task's assignee. create-issue now sends the assignee through the assignee mapping, as push does, and falls back to the name without its @. Note: the jira_search_user tool that JiraClient.searchUsers calls does not exist in 0.24.10 (only jira_search_assignable_users / confluence_search_user), so I did not use it here. map-assignees still depends on it (out of scope, follow-up).
- Reserved keys (0.24.9): validateFieldMappings rejects self, fields, return_fields and issue_key, which covers map-fields add, doctor, create-issue and push config loading.
- Parent clear (0.24.0): setIssueParent turns MCP Atlassian's Server/DC refusal of parent: null into a message about clearing the Epic Link (naming the field id, or pointing to jira.epicLinkField). Set and clear on Cloud are unchanged and not verified live.
- Round trip (AC #6): test/fixtures/mcp-roundtrip/generate.py records conversions in the 0.23.1 (digest 5b7c9b64) and 0.24.10 images. src/utils/mcp-roundtrip.test.ts replays them through the real classifySyncState and snapshot rules. On Server/DC, nested lists, [KEY] after a link and link titles read back differently under 0.24.10. Such a task is pulled once (or rebaselined) and never pushed back, and a fresh push settles after at most one pull. Cloud (adf_to_text) reads of stored content are unchanged. Fresh Cloud writes of nested lists read back flattened, which is the existing lossy Cloud path (see TASK-370).
- Docs: README section on changing the image, the 0.24.x behaviours relied on, and the REQUESTS_CA_BUNDLE / CURL_CA_BUNDLE note (0.24.0+, with how to mount a bundle into the container). AUTHENTICATION.md has the same note. custom-field-mapping.md lists the reserved keys. CHANGELOG [Unreleased].

Checks: bun test 876 pass, 0 fail. biome check, tsc --noEmit and bun run build all clean. dist rebuilt (deterministic).

Still to verify live, with JIRA_URL/JIRA_EMAIL/JIRA_API_TOKEN exported on a Cloud site (and ideally a Server/DC one):
1. `docker pull ghcr.io/sooperset/mcp-atlassian:0.24.10` if the pinned digest is not cached, then `backlog-jira connect` and `backlog-jira doctor` (expect the image line with no warning).
2. `backlog-jira pull`, `backlog-jira push`, `backlog-jira sync --dry-run`.
3. `backlog-jira create-issue <task>` with a mapped or resolvable assignee (issue assigned), and with an assignee Jira cannot resolve (issue created unassigned, warning printed, next `sync --dry-run` plans no assignee change).
4. Sprint move: `backlog task edit <id> -m <other sprint milestone>`, then `backlog-jira push`, and check the issue moved.
5. Parent: create a subtask/epic child, push. Then clear it on Cloud and push. On Server/DC, clearing a parent read through `parent` should report the Epic Link message.
<!-- SECTION:NOTES:END -->
