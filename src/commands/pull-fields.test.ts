import { describe, expect, it } from "bun:test";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraIssue } from "../integrations/jira.ts";
import { buildBacklogUpdates } from "./pull.ts";

/**
 * Which fields a pull writes: only those Jira changed (the `fields` a pull
 * passes), and the description and criteria only when their words differ,
 * unless compared exactly (--force)
 */

const TASK: BacklogTask = {
	id: "task-1",
	title: "Fields",
	status: "To Do",
	labels: [],
	description: "Fields:\n\n- **Label*: value\n\n| a | b |\n| --- | --- |",
	acceptanceCriteria: [
		{ index: 1, text: "**Owner**: someone", checked: true },
		{ index: 2, text: "Call `GET /items/{id}`", checked: false },
	],
};

/** The same content as Jira reads it back, in its own formatting */
const READ = [
	"Fields:",
	"- ****Label**: value",
	"|a|b|",
	"|---|---|",
	"",
	"Acceptance Criteria:",
	"- [x] **Owner*: someone",
	"- [ ] Call {{GET /items/{id}}}",
].join("\n");

function issue(overrides: Partial<JiraIssue> = {}): JiraIssue {
	return {
		key: "PROJ-1",
		id: "1",
		summary: "Fields",
		description: READ,
		status: "To Do",
		issueType: "Task",
		labels: [],
		created: "",
		updated: "",
		...overrides,
	};
}

describe("buildBacklogUpdates: fields Jira changed", () => {
	it("writes nothing when Jira only reads the task differently", () => {
		expect(buildBacklogUpdates(issue(), TASK, "PROJ")).toEqual({});
	});

	it("writes only the assignee when only the assignee changed", () => {
		const updates = buildBacklogUpdates(
			issue({ assignee: "alice", labels: ["x"] }),
			TASK,
			"PROJ",
			[],
			{ fields: new Set(["assignee"]) },
		);
		expect(updates).toEqual({ assignee: "alice" });
	});

	it("writes a description whose words changed, as Jira holds it", () => {
		const description = READ.replace("value", "values");
		const updates = buildBacklogUpdates(issue({ description }), TASK, "PROJ");
		expect(updates.description).toBe(
			"Fields:\n- ****Label**: values\n|a|b|\n|---|---|",
		);
	});

	it("writes labels and status Jira changed", () => {
		const updates = buildBacklogUpdates(
			issue({ labels: ["backend"], status: "Done" }),
			TASK,
			"PROJ",
			[],
			{ fields: new Set(["labels", "status"]) },
		);
		expect(updates.labels).toEqual(["backend"]);
		expect(updates.status).toBe("Done");
		expect(updates.description).toBeUndefined();
	});

	it("keeps the task's text of unchanged criteria when Jira adds one", () => {
		const updates = buildBacklogUpdates(
			issue({ description: `${READ}\n- [ ] A new one` }),
			TASK,
			"PROJ",
		);
		expect(updates.addAc).toEqual([
			"**Owner**: someone",
			"Call `GET /items/{id}`",
			"A new one",
		]);
		expect(updates.removeAc).toEqual([2, 1]);
		expect(updates.checkAc).toEqual([1]);
	});

	it("removes a criterion removed in Jira", () => {
		const updates = buildBacklogUpdates(
			issue({ description: READ.replace(/\n- \[ \] Call.*$/, "") }),
			TASK,
			"PROJ",
		);
		expect(updates.addAc).toEqual(["**Owner**: someone"]);
		expect(updates.checkAc).toEqual([1]);
	});

	it("compares exactly under --force, writing what Jira holds", () => {
		const updates = buildBacklogUpdates(issue(), TASK, "PROJ", [], {
			formatting: "exact",
			jiraText: true,
		});
		expect(updates.description).toBe(
			"Fields:\n- ****Label**: value\n|a|b|\n|---|---|",
		);
		expect(updates.addAc).toEqual([
			"**Owner*: someone",
			"Call {{GET /items/{id}}}",
		]);
	});
});
