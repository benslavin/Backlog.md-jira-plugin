import { describe, expect, it, mock } from "bun:test";
import type { JiraUserMatch } from "../integrations/jira.ts";
import {
	findJiraUsersForMapping,
	jiraUserIdentifier,
} from "./map-assignees.ts";

function jiraReturning(result: JiraUserMatch[] | Error) {
	const searchAssignableUsers = mock(
		async (_query: string, _project: string) => {
			if (result instanceof Error) throw result;
			return result;
		},
	);
	return { searchAssignableUsers };
}

describe("findJiraUsersForMapping", () => {
	it("searches the configured project", async () => {
		const users = [{ displayName: "Jane Doe", accountId: "557058:abc" }];
		const jira = jiraReturning(users);
		const outcome = await findJiraUsersForMapping(jira, "jane", "PROJ");
		expect(outcome).toEqual({ ok: true, users });
		expect(jira.searchAssignableUsers).toHaveBeenCalledWith("jane", "PROJ");
	});

	it("reports a missing project key without searching", async () => {
		const jira = jiraReturning([]);
		const outcome = await findJiraUsersForMapping(jira, "jane", undefined);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.message).toContain("jira.projectKey");
		expect(jira.searchAssignableUsers).not.toHaveBeenCalled();
	});

	it("reports no match", async () => {
		const outcome = await findJiraUsersForMapping(
			jiraReturning([]),
			"nobody",
			"PROJ",
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.message).toContain(
				'No Jira users assignable in project PROJ match "nobody"',
			);
		}
	});

	it("reports a failed search instead of throwing", async () => {
		const outcome = await findJiraUsersForMapping(
			jiraReturning(
				new Error(
					"MCP tool jira_search_assignable_users failed: Authentication/Permission Error: 403 Forbidden",
				),
			),
			"jane",
			"NOPE",
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.message).toContain(
				"Could not search Jira users assignable in project NOPE",
			);
			expect(outcome.message).toContain("403 Forbidden");
		}
	});
});

describe("jiraUserIdentifier", () => {
	it("prefers email, then account ID, then the Server/DC username", () => {
		expect(
			jiraUserIdentifier({
				displayName: "Jane",
				emailAddress: "jane@example.com",
				accountId: "557058:abc",
			}),
		).toBe("jane@example.com");
		expect(
			jiraUserIdentifier({ displayName: "Jane", accountId: "557058:abc" }),
		).toBe("557058:abc");
		expect(
			jiraUserIdentifier({ displayName: "John", name: "jsmith", key: "K1" }),
		).toBe("jsmith");
	});
});
