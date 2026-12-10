import { describe, expect, it } from "bun:test";
import roundtrip from "../../test/fixtures/mcp-roundtrip/roundtrip-0.24.10.json";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraIssue } from "../integrations/jira.ts";
import type { Snapshot } from "../state/types.ts";
import {
	type NormalizeOptions,
	type NormalizedPayload,
	computeHash,
	normalizeBacklogTask,
	normalizeJiraIssue,
} from "./normalizer.ts";
import { buildStatusMapping } from "./status-mapping.ts";
import { classifySyncState } from "./sync-state.ts";

/**
 * Descriptions written to Jira through MCP Atlassian 0.23.1 and read back by
 * 0.24.10, which converts nested lists, [KEY] after a link and link titles
 * differently (recorded in the images by
 * test/fixtures/mcp-roundtrip/generate.py). The sync loop is simulated with
 * the real classification and snapshot rules of pull, push and rebaseline.
 */

interface SideRecord {
	readBefore: string;
	readAfter: string;
	rereadAfterPush: string;
	readAfterNewPush: string;
	rereadAfterNewPush: string;
}

const options: NormalizeOptions = {
	fieldMappings: [],
	frontmatter: {},
	sprint: null,
	parentLinks: false,
	statusMapping: buildStatusMapping({ "To Do": ["To Do"] }),
};

function backlogPayload(description: string): NormalizedPayload {
	const task: BacklogTask = {
		id: "task-1",
		title: "Converted description",
		status: "To Do",
		description,
	};
	return normalizeBacklogTask(task, options);
}

function jiraPayload(description: string): NormalizedPayload {
	const issue: JiraIssue = {
		key: "PROJ-1",
		id: "10001",
		summary: "Converted description",
		description,
		status: "To Do",
		issueType: "Task",
		created: "",
		updated: "",
	};
	return normalizeJiraIssue(issue, options);
}

function snapshot(side: "backlog" | "jira", hash: string): Snapshot {
	return {
		backlogId: "task-1",
		side,
		hash,
		payload: "{}",
		updatedAt: "",
	};
}

interface World {
	/** The task's description */
	task: string;
	/** The Jira description as MCP Atlassian reads it back */
	jira: string;
	snapshots: { backlog: string; jira: string };
}

/** What 0.24.10 reads back after a push of `text`, from the recording */
function readAfterPush(record: SideRecord, markdown: string, text: string) {
	if (text === markdown) return record.readAfterNewPush;
	if (text === record.readAfter) return record.rereadAfterPush;
	if (text === record.readAfterNewPush) return record.rereadAfterNewPush;
	throw new Error(
		`no recorded read-back for a push of ${JSON.stringify(text)}`,
	);
}

/**
 * Run sync until the task is plainly in sync, returning what each run did
 */
function syncUntilSettled(
	world: World,
	record: SideRecord,
	markdown: string,
): string[] {
	const actions: string[] = [];
	for (let run = 0; run < 5; run++) {
		const backlog = backlogPayload(world.task);
		const jira = jiraPayload(world.jira);
		const backlogHash = computeHash(backlog);
		const jiraHash = computeHash(jira);
		const result = classifySyncState(
			backlogHash,
			jiraHash,
			snapshot("backlog", world.snapshots.backlog),
			snapshot("jira", world.snapshots.jira),
			{ backlog, jira },
			{ backlogJiraDescription: world.task },
		);
		if (result.state === "InSync" && !result.rebaseline) return actions;
		if (result.state === "InSync") {
			// recordMatchingSnapshots: each side under its own hash
			actions.push("rebaseline");
			world.snapshots = { backlog: backlogHash, jira: jiraHash };
		} else if (result.state === "NeedsPull") {
			// pull writes the Jira description; recordSyncedSnapshots stores
			// both sides under the Jira hash
			actions.push("pull");
			world.task = world.jira;
			world.snapshots = { backlog: jiraHash, jira: jiraHash };
		} else if (result.state === "NeedsPush") {
			// push writes the description; both sides under the Backlog hash
			actions.push("push");
			world.jira = readAfterPush(record, markdown, world.task);
			world.snapshots = { backlog: backlogHash, jira: backlogHash };
		} else {
			actions.push(result.state);
			return actions;
		}
	}
	throw new Error(`no settled state after 5 runs: ${actions.join(", ")}`);
}

const cases = Object.entries(roundtrip.cases) as Array<
	[string, { markdown: string; server: SideRecord; cloud: SideRecord }]
>;

describe("descriptions written before MCP Atlassian 0.24.10", () => {
	it("recorded the conversion changes the upgrade brings", () => {
		expect(roundtrip.before).toBe("0.23.1");
		expect(roundtrip.after).toBe("0.24.10");
		const changed = cases
			.filter(([, c]) => c.server.readBefore !== c.server.readAfter)
			.map(([name]) => name);
		expect(changed).toEqual(["nested-list", "key-after-link", "link-titles"]);
		// [KEY] after a wiki link is now read as KEY (0.24.5)
		expect(roundtrip.cases["key-after-link"].server.readAfter).toBe(
			"See [the design doc](https://example.com/design) PROJ-12 for context.\n\nBlocked by PROJ-7.",
		);
	});

	for (const [name, c] of cases) {
		for (const side of ["server", "cloud"] as const) {
			const record = c[side];

			it(`${name} (${side}): a task in sync before the upgrade is pulled at most once, never pushed`, () => {
				// In sync under 0.23.1: the task holds what Jira read back after
				// the description was pushed, and both snapshots are that read
				const before = computeHash(jiraPayload(record.readBefore));
				const world: World = {
					task: record.readBefore,
					jira: record.readAfter,
					snapshots: { backlog: before, jira: before },
				};

				const actions = syncUntilSettled(world, record, c.markdown);

				expect(actions).not.toContain("push");
				expect(actions).not.toContain("Conflict");
				expect(actions.filter((a) => a === "pull").length).toBeLessThanOrEqual(
					1,
				);
				if (record.readBefore === record.readAfter) {
					expect(actions).toEqual([]);
				}
				expect(world.task).toBe(record.readAfter);
			});

			it(`${name} (${side}): a description pushed after the upgrade settles after one pull`, () => {
				// The task's description changed in Backlog since the last sync
				const base = computeHash(jiraPayload(record.readBefore));
				const world: World = {
					task: c.markdown,
					jira: record.readBefore,
					snapshots: {
						backlog: computeHash(backlogPayload("old")),
						jira: base,
					},
				};

				const actions = syncUntilSettled(world, record, c.markdown);

				// Pushed, or rebaselined when Jira already holds that content
				expect(["push", "rebaseline"]).toContain(actions[0]);
				expect(actions.filter((a) => a === "push").length).toBeLessThanOrEqual(
					1,
				);
				expect(actions.filter((a) => a === "pull").length).toBeLessThanOrEqual(
					1,
				);
				expect(actions).not.toContain("Conflict");
			});
		}
	}
});
