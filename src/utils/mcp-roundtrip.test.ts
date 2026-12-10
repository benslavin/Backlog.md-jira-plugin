import { describe, expect, it } from "bun:test";
import roundtrip from "../../test/fixtures/mcp-roundtrip/roundtrip-0.24.10.json";
import { buildBacklogUpdates } from "../commands/pull.ts";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraIssue } from "../integrations/jira.ts";
import { JIRA_READER } from "../integrations/mcp-image.ts";
import type { Snapshot } from "../state/types.ts";
import {
	comparePayloads,
	computeHash,
	type NormalizedPayload,
	type NormalizeOptions,
	normalizeBacklogTask,
	normalizeJiraIssue,
	sameDescriptionWords,
} from "./normalizer.ts";
import { buildStatusMapping } from "./status-mapping.ts";
import { classifySyncState } from "./sync-state.ts";

/**
 * Descriptions written to Jira through MCP Atlassian 0.23.1 and read back by
 * 0.24.10, which converts nested lists, emphasis, escapes, [KEY] after a
 * link and link titles differently (recorded in the images by
 * test/fixtures/mcp-roundtrip/generate.py). The sync loop is simulated with
 * the real classification and snapshot rules of pull, push and rebaseline,
 * and pull's real choice of fields to write (buildBacklogUpdates).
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

function task(description: string): BacklogTask {
	return {
		id: "task-1",
		title: "Converted description",
		status: "To Do",
		description,
	};
}

function issue(description: string): JiraIssue {
	return {
		key: "PROJ-1",
		id: "10001",
		summary: "Converted description",
		description,
		status: "To Do",
		issueType: "Task",
		created: "",
		updated: "",
	};
}

function backlogPayload(description: string): NormalizedPayload {
	return normalizeBacklogTask(task(description), options);
}

function jiraPayload(description: string): NormalizedPayload {
	return normalizeJiraIssue(issue(description), options);
}

interface StoredSnapshot {
	hash: string;
	payload: NormalizedPayload;
	reader?: string;
}

function snapshot(side: "backlog" | "jira", stored: StoredSnapshot): Snapshot {
	return {
		backlogId: "task-1",
		side,
		hash: stored.hash,
		payload: JSON.stringify(stored.payload),
		updatedAt: "",
		...(stored.reader ? { reader: stored.reader } : {}),
	};
}

interface World {
	/** The task's description */
	task: string;
	/** The Jira description as MCP Atlassian reads it back */
	jira: string;
	snapshots: { backlog: StoredSnapshot; jira: StoredSnapshot };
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
			actions.push(
				result.jiraReread === "reader" ? "reader-rebaseline" : "rebaseline",
			);
			world.snapshots = {
				backlog: { hash: backlogHash, payload: backlog },
				jira: { hash: jiraHash, payload: jira, reader: JIRA_READER },
			};
		} else if (result.state === "NeedsPull") {
			// pull writes the fields Jira changed since its snapshot;
			// recordSyncedSnapshots stores both sides under the Jira hash
			actions.push("pull");
			const updates = buildBacklogUpdates(
				issue(world.jira),
				task(world.task),
				"PROJ",
				[],
				{
					fields: new Set(
						comparePayloads(jira, world.snapshots.jira.payload, "words"),
					),
				},
			);
			if (updates.description !== undefined) world.task = updates.description;
			world.snapshots = {
				backlog: { hash: jiraHash, payload: backlogPayload(world.task) },
				jira: { hash: jiraHash, payload: jira, reader: JIRA_READER },
			};
		} else if (result.state === "NeedsPush") {
			// push writes the description and stores what Jira reads back;
			// both sides under the Backlog hash
			actions.push("push");
			world.jira = readAfterPush(record, markdown, world.task);
			world.snapshots = {
				backlog: { hash: backlogHash, payload: backlog },
				jira: {
					hash: backlogHash,
					payload: jiraPayload(world.jira),
					reader: JIRA_READER,
				},
			};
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

/** Cases whose old and new readings differ in formatting only */
const FORMATTING_ONLY = [
	"nested-list",
	"malformed-bold-bullet",
	"loose-nested-list",
	"snake-case",
];

describe("descriptions written before MCP Atlassian 0.24.10", () => {
	it("recorded the conversion changes the upgrade brings", () => {
		expect(roundtrip.before).toBe("0.23.1");
		expect(roundtrip.after).toBe("0.24.10");
		const changed = cases
			.filter(([, c]) => c.server.readBefore !== c.server.readAfter)
			.map(([name]) => name);
		expect(changed).toEqual([
			"nested-list",
			"key-after-link",
			"link-titles",
			"malformed-bold-bullet",
			"loose-nested-list",
			"snake-case",
		]);
		// Only these differ in more than formatting: the old reader misplaced
		// link brackets, which the new one reads correctly
		const reworded = cases
			.filter(
				([, c]) =>
					!sameDescriptionWords(c.server.readBefore, c.server.readAfter),
			)
			.map(([name]) => name);
		expect(reworded).toEqual(["key-after-link", "link-titles"]);
		// [KEY] after a wiki link is now read as KEY (0.24.5)
		expect(roundtrip.cases["key-after-link"].server.readAfter).toBe(
			"See [the design doc](https://example.com/design) PROJ-12 for context.\n\nBlocked by PROJ-7.",
		);
		// Malformed bold gains markers with each conversion
		expect(roundtrip.cases["malformed-bold-bullet"].server.readBefore).toBe(
			"Fields:\n  - __Label**: value\n  - **Other*: plain",
		);
	});

	for (const [name, c] of cases) {
		for (const side of ["server", "cloud"] as const) {
			const record = c[side];

			it(`${name} (${side}): a task in sync before the upgrade is rebaselined, or pulled once when Jira reads other words`, () => {
				// In sync under 0.23.1: the task holds what Jira read back after
				// the description was pushed, and both snapshots are that read,
				// written before snapshots recorded their reader
				const before = jiraPayload(record.readBefore);
				const hash = computeHash(before);
				const world: World = {
					task: record.readBefore,
					jira: record.readAfter,
					snapshots: {
						backlog: { hash, payload: backlogPayload(record.readBefore) },
						jira: { hash, payload: before },
					},
				};

				const actions = syncUntilSettled(world, record, c.markdown);

				if (record.readBefore === record.readAfter) {
					expect(actions).toEqual([]);
				} else if (sameDescriptionWords(record.readBefore, record.readAfter)) {
					// Read differently by the new reader: the task is untouched
					expect(side === "server" && FORMATTING_ONLY.includes(name)).toBe(
						true,
					);
					expect(actions).toEqual(["reader-rebaseline"]);
					expect(world.task).toBe(record.readBefore);
				} else {
					expect(actions).toEqual(["pull"]);
					expect(world.task).toBe(record.readAfter);
				}
			});

			it(`${name} (${side}): a description pushed after the upgrade is not pulled back`, () => {
				// The task's description changed in Backlog since the last sync
				const base = jiraPayload(record.readBefore);
				const world: World = {
					task: c.markdown,
					jira: record.readBefore,
					snapshots: {
						backlog: {
							hash: computeHash(backlogPayload("old")),
							payload: backlogPayload("old"),
						},
						jira: { hash: computeHash(base), payload: base },
					},
				};

				const actions = syncUntilSettled(world, record, c.markdown);

				// Pushed, or rebaselined when Jira already holds that content
				expect([["push"], ["rebaseline"]]).toContainEqual(actions);
				expect(world.task).toBe(c.markdown);
			});
		}
	}
});
