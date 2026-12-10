import { describe, expect, it } from "bun:test";
import recorded from "../../test/fixtures/mcp-roundtrip/criteria-0.24.10.json";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraIssue } from "../integrations/jira.ts";
import type { Snapshot } from "../state/types.ts";
import {
	backlogDescriptionForJira,
	comparePayloads,
	compareSides,
	computeHash,
	criterionKey,
	type NormalizedPayload,
	type NormalizeOptions,
	normalizeBacklogTask,
	normalizeJiraIssue,
	readAcceptanceCriteria,
} from "../utils/normalizer.ts";
import { buildStatusMapping } from "../utils/status-mapping.ts";
import { classifySyncState } from "../utils/sync-state.ts";
import { buildBacklogUpdates } from "./pull.ts";
import { planBuiltinFieldMerge } from "./sync-merge.ts";

/**
 * Acceptance criteria pushed to Jira and read back through MCP Atlassian
 * 0.24.10, recorded in the image by test/fixtures/mcp-roundtrip/generate.py
 * (criteria mode). Jira Cloud's adf_to_text drops the ticks and the bullets;
 * the wiki-to-Markdown converter (Server/Data Center) reads `[x]` as `x`.
 */

type Side = "server" | "cloud";
interface RecordedCase {
	markdown: string;
	server: { stored: string; read: string; reread: string };
	cloud: { read: string; reread: string };
}
const cases = recorded.cases as Record<string, RecordedCase>;

const options: NormalizeOptions = {
	fieldMappings: [],
	frontmatter: {},
	sprint: null,
	parentLinks: false,
	statusMapping: buildStatusMapping({ "To Do": ["To Do"], Done: ["Done"] }),
};
const classifyOptions = { fieldMappings: [], sprintMapping: null };

type Criteria = Array<[string, boolean]>;

/** The tasks the recorded descriptions were pushed from */
const tasks: Record<string, Partial<BacklogTask> & { criteria: Criteria }> = {
	"ticked-with-plan-and-notes": {
		description: "Some text.",
		criteria: [
			["Done one.", true],
			["Also done.", true],
		],
		implementationPlan: "1. Step one\n2. Step two",
		implementationNotes: "- Added X\n- Tested Y",
	},
	"mixed-ticks": {
		description: "",
		criteria: [
			["Done one.", true],
			["Not yet.", false],
		],
	},
	"inline-marks": {
		description: "Some text.",
		criteria: [
			[
				"Run `bun test` and **check** the [docs](https://example.com/docs).",
				true,
			],
			["Second", false],
		],
		implementationNotes: "Done.",
	},
	"trailing-dash": {
		description: "",
		criteria: [
			["Done one -", true],
			["Not yet", false],
		],
	},
};

function makeTask(name: string, criteria?: Criteria): BacklogTask {
	const { criteria: own, ...rest } = tasks[name];
	return {
		id: "task-1",
		title: "Criteria",
		status: "Done",
		...rest,
		acceptanceCriteria: (criteria ?? own).map(([text, checked], i) => ({
			index: i + 1,
			text,
			checked,
		})),
	};
}

function makeIssue(description: string): JiraIssue {
	return {
		key: "PROJ-1",
		id: "10001",
		summary: "Criteria",
		description,
		status: "Done",
		issueType: "Task",
		created: "",
		updated: "",
	};
}

const backlogPayload = (task: BacklogTask) =>
	normalizeBacklogTask(task, options);
const jiraPayload = (description: string) =>
	normalizeJiraIssue(makeIssue(description), options);

function snapshot(
	side: "backlog" | "jira",
	hash: string,
	payload: NormalizedPayload,
): Snapshot {
	return {
		backlogId: "task-1",
		side,
		hash,
		payload: JSON.stringify(payload),
		updatedAt: "",
	};
}

/** Snapshots as push stores them: both sides under the task's hash */
function pushedSnapshots(task: BacklogTask, readBack: string) {
	const hash = computeHash(backlogPayload(task));
	return {
		backlog: snapshot("backlog", hash, backlogPayload(task)),
		jira: snapshot("jira", hash, jiraPayload(readBack)),
	};
}

function classify(
	task: BacklogTask,
	description: string,
	snapshots: { backlog: Snapshot; jira: Snapshot },
) {
	const backlog = backlogPayload(task);
	const jira = jiraPayload(description);
	return classifySyncState(
		computeHash(backlog),
		computeHash(jira),
		snapshots.backlog,
		snapshots.jira,
		{ backlog, jira },
		{
			...classifyOptions,
			backlogJiraDescription: backlogDescriptionForJira(task),
		},
	);
}

/** The criteria operations a pull would apply */
function criteriaUpdates(task: BacklogTask, description: string) {
	const { addAc, removeAc, checkAc, uncheckAc } = buildBacklogUpdates(
		makeIssue(description),
		task,
		"PROJ",
	);
	return { addAc, removeAc, checkAc, uncheckAc };
}

/** The task's criteria after applying a pull's operations, as Backlog.md does */
function applyUpdates(
	task: BacklogTask,
	updates: ReturnType<typeof criteriaUpdates>,
): Criteria {
	let criteria: Criteria = (task.acceptanceCriteria ?? []).map((ac) => [
		ac.text,
		ac.checked,
	]);
	for (const index of [...(updates.removeAc ?? [])].sort((a, b) => b - a)) {
		criteria.splice(index - 1, 1);
	}
	criteria = [
		...criteria,
		...(updates.addAc ?? []).map((text): [string, boolean] => [text, false]),
	];
	for (const index of updates.checkAc ?? []) criteria[index - 1][1] = true;
	for (const index of updates.uncheckAc ?? []) criteria[index - 1][1] = false;
	return criteria;
}

const NO_CHANGES = {
	addAc: undefined,
	removeAc: undefined,
	checkAc: undefined,
	uncheckAc: undefined,
};

describe("recorded criteria round trips", () => {
	it("records descriptions exactly as push writes them", () => {
		expect(recorded.version).toBe("0.24.10");
		for (const [name, c] of Object.entries(cases)) {
			// Trimmed, as a description without text starts with blank lines
			expect(backlogDescriptionForJira(makeTask(name)).trim()).toBe(c.markdown);
		}
	});

	it("reads the adf_to_text form as the task's criteria, ending at the next heading", () => {
		const read = readAcceptanceCriteria(
			cases["ticked-with-plan-and-notes"].cloud.read,
		);
		expect(read.criteria).toEqual([
			{ text: "Done one.", checked: false },
			{ text: "Also done.", checked: false },
		]);
		expect(read.ticksKnown).toBe(false);
	});

	it("joins the lines adf_to_text splits a criterion with inline marks into", () => {
		const read = readAcceptanceCriteria(cases["inline-marks"].cloud.read);
		expect(read.criteria.map((ac) => ac.text)).toEqual([
			"Run bun test and check the docs.",
			"Second",
		]);
		expect(
			criterionKey(tasks["inline-marks"].criteria[0][0], true) ===
				criterionKey(read.criteria[0].text, true),
		).toBe(true);
	});

	it("reads ticks from the wiki-to-Markdown form", () => {
		const read = readAcceptanceCriteria(cases["mixed-ticks"].server.read);
		expect(read.criteria).toEqual([
			{ text: "Done one.", checked: true },
			{ text: "Not yet.", checked: false },
		]);
		expect(read.ticksKnown).toBe(true);
	});

	for (const name of Object.keys(cases)) {
		for (const side of ["server", "cloud"] as Side[]) {
			const record = cases[name][side];

			it(`${name} (${side}): a pushed task stays in sync, and a pull leaves its criteria alone`, () => {
				const task = makeTask(name);
				const state = classify(
					task,
					record.read,
					pushedSnapshots(task, record.read),
				);
				expect(state.state).toBe("InSync");
				expect(state.rebaseline).toBeFalsy();

				// Pulled anyway (prefer-jira on a conflict, or another field)
				expect(criteriaUpdates(task, record.read)).toEqual(NO_CHANGES);
				expect(criteriaUpdates(task, record.reread)).toEqual(NO_CHANGES);
			});

			it(`${name} (${side}): a tick changed in Backlog is still pushed`, () => {
				const task = makeTask(name);
				const snapshots = pushedSnapshots(task, record.read);
				const flipped = makeTask(
					name,
					tasks[name].criteria.map(([text, checked], i) => [
						text,
						i === 0 ? !checked : checked,
					]),
				);
				const state = classify(flipped, record.read, snapshots);
				expect(state.state).toBe("NeedsPush");
				expect(state.rebaseline).toBeFalsy();
			});

			it(`${name} (${side}): a criterion edited in Jira reaches the task, every tick kept`, () => {
				const task = makeTask(name);
				const snapshots = pushedSnapshots(task, record.read);
				const lastText = readAcceptanceCriteria(record.read).criteria[1].text;
				const edited = record.read.replace(lastText, `${lastText} Edited`);
				expect(edited).not.toBe(record.read);

				expect(classify(task, edited, snapshots).state).toBe("NeedsPull");
				const [first, second] = tasks[name].criteria;
				expect(applyUpdates(task, criteriaUpdates(task, edited))).toEqual([
					first,
					[
						`${readAcceptanceCriteria(record.read).criteria[1].text} Edited`,
						// Unknown ticks: kept by position (TASK-375)
						second[1],
					],
				]);
			});
		}
	}

	it("criteria added or removed in Jira reach the task, the others keep their ticks", () => {
		const task = makeTask("ticked-with-plan-and-notes");
		const read = cases["ticked-with-plan-and-notes"].cloud.read;

		const added = read.replace("Also done.\n", "Also done.\nNew one.\n");
		expect(applyUpdates(task, criteriaUpdates(task, added))).toEqual([
			["Done one.", true],
			["Also done.", true],
			["New one.", false],
		]);

		const removed = read.replace("Done one.\n", "");
		expect(applyUpdates(task, criteriaUpdates(task, removed))).toEqual([
			["Also done.", true],
		]);
	});

	it("a tick changed in Jira's wiki text reaches the task without re-adding criteria", () => {
		const task = makeTask("mixed-ticks");
		const read = cases["mixed-ticks"].server.read.replace(
			"-   Not yet.",
			"- x Not yet.",
		);
		expect(criteriaUpdates(task, read)).toEqual({
			...NO_CHANGES,
			checkAc: [2],
		});
	});

	it("the first sync after upgrading changes no criteria", () => {
		// Snapshots read by earlier versions: the wiki form as unticked
		// `x text` criteria, the adf_to_text form as no criteria at all
		const task = makeTask("ticked-with-plan-and-notes");
		for (const side of ["server", "cloud"] as Side[]) {
			const read = cases["ticked-with-plan-and-notes"][side].read;
			const old: NormalizedPayload = {
				...jiraPayload(read),
				acceptanceCriteria:
					side === "server"
						? [
								{ text: "x Done one.", checked: false },
								{ text: "x Also done.", checked: false },
							]
						: [],
			};
			delete old.acceptanceCriteriaTicks;
			const hash = computeHash(backlogPayload(task));
			const state = classify(task, read, {
				backlog: snapshot("backlog", hash, backlogPayload(task)),
				jira: snapshot("jira", hash, old),
			});
			expect(["InSync", "NeedsPull"]).toContain(state.state);
			expect(criteriaUpdates(task, read)).toEqual(NO_CHANGES);
		}
	});

	it("a conflict merge pushes a tick changed in Backlog, but not Jira's missing ticks", () => {
		const task = makeTask("mixed-ticks");
		const read = cases["mixed-ticks"].cloud.read;
		const base = {
			backlog: backlogPayload(task),
			jira: jiraPayload(read),
		};
		const flipped = makeTask("mixed-ticks", [
			["Done one.", true],
			["Not yet.", true],
		]);
		const state = (backlog: BacklogTask) => ({
			current: { backlog: backlogPayload(backlog), jira: jiraPayload(read) },
			base,
			frontmatter: {},
			issue: makeIssue(read),
		});
		expect(planBuiltinFieldMerge(state(flipped), [], [])).toEqual([
			{ field: "acceptanceCriteria", source: "backlog" },
		]);
		expect(planBuiltinFieldMerge(state(task), [], [])).toEqual([]);
	});
});

describe("criteria comparison", () => {
	it("matches criterion text ending in '-' with the same text without it", () => {
		for (const text of [
			"Done one -",
			"Done one-",
			"Done one - -",
			" Done one  -  ",
		]) {
			expect(criterionKey(text)).toBe("Done one");
		}
		const jira = jiraPayload("Acceptance Criteria:\n- [x] Done one -");
		const backlog = backlogPayload(
			makeTask("mixed-ticks", [["Done one", true]]),
		);
		expect(
			comparePayloads(backlog, { ...jira, description: backlog.description }),
		).toEqual([]);
	});

	it("ignores ticks only when a side's text cannot carry them", () => {
		const ticked = backlogPayload(
			makeTask("mixed-ticks", [["Done one.", true]]),
		);
		const known = jiraPayload("Acceptance Criteria:\n- [ ] Done one.");
		const unknown = jiraPayload("Acceptance Criteria:\nDone one.");
		const bullet = jiraPayload("Acceptance Criteria:\n- Done one.");
		expect(known.acceptanceCriteriaTicks).toBeUndefined();
		expect(unknown.acceptanceCriteriaTicks).toBe("unknown");
		expect(bullet.acceptanceCriteriaTicks).toBe("unknown");

		const strip = (p: NormalizedPayload) => ({ ...p, description: "" });
		expect(comparePayloads(strip(ticked), strip(known))).toEqual([
			"acceptanceCriteria",
		]);
		expect(comparePayloads(strip(ticked), strip(unknown))).toEqual([]);
		expect(comparePayloads(strip(ticked), strip(bullet))).toEqual([]);
	});

	it("keeps a tick changed in Backlog as a difference across the sides", () => {
		const before = backlogPayload(
			makeTask("mixed-ticks", [["Done one.", false]]),
		);
		const after = backlogPayload(
			makeTask("mixed-ticks", [["Done one.", true]]),
		);
		const jira = jiraPayload("Acceptance Criteria:\nDone one.");
		expect(compareSides(after, jira, undefined, before)).toContain(
			"acceptanceCriteria",
		);
		expect(compareSides(after, jira, undefined, after)).not.toContain(
			"acceptanceCriteria",
		);
	});

	it("reads no bare-line criteria after a mention of acceptance criteria in running text", () => {
		expect(
			readAcceptanceCriteria(
				"Agree the acceptance criteria with the team.\nThen ship it.",
			).criteria,
		).toEqual([]);
	});

	it("keeps hashes of payloads read from task lists, and ignores the new flag", () => {
		const payload: NormalizedPayload = {
			title: "Fix login",
			description: "Steps",
			status: "todo",
			labels: [],
			acceptanceCriteria: [
				{ text: "Done one.", checked: true },
				{ text: "Not yet.", checked: false },
			],
		};
		// Computed by the release before this change
		const earlier =
			"99f15280cc662234d6f1c9cf902a3fb7b8511a24293cf368513758235ec2e5d1";
		expect(computeHash(payload)).toBe(earlier);
		expect(
			computeHash({ ...payload, acceptanceCriteriaTicks: "unknown" }),
		).toBe(earlier);

		// A description with Markdown task items reads as it always did
		const read = jiraPayload(
			"Acceptance Criteria:\n- [x] Done one.\n- [ ] Not yet.",
		);
		expect("acceptanceCriteriaTicks" in read).toBe(false);
		expect(read.acceptanceCriteria).toEqual(payload.acceptanceCriteria);
	});
});
