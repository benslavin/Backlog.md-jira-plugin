/**
 * TASK-375: criteria Jira reads back wrapped in dashes, the criteria a task
 * takes from Jira (never unticked because Jira's ticks are unknown), mapped
 * text fields and escaped emphasis compared by their words, and the fields
 * sync --verbose reports.
 */
import { describe, expect, it } from "bun:test";
import wikiReadings from "../../test/fixtures/mcp-roundtrip/criteria-wiki-read.json";
import { buildBacklogUpdates } from "../commands/pull.ts";
import { formatSyncChanges } from "../commands/sync.ts";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraIssue } from "../integrations/jira.ts";
import type { Snapshot } from "../state/types.ts";
import type { FieldMapping } from "./field-mapping.ts";
import {
	detectMappedFieldConflicts,
	type MappedFieldState,
	planMappedFieldMerge,
} from "./mapped-field-sync.ts";
import {
	comparePayloads,
	computeHash,
	criteriaFromJira,
	criterionKey,
	criterionMatchKey,
	descriptionKey,
	type NormalizedPayload,
	normalizeBacklogTask,
	normalizeJiraIssue,
	type ReadCriteria,
	readAcceptanceCriteria,
	sameMappedValue,
} from "./normalizer.ts";
import {
	changedFieldsSinceSnapshots,
	classifySyncState,
} from "./sync-state.ts";

const unknownTicks = (...texts: string[]): ReadCriteria => ({
	criteria: texts.map((text) => ({ text, checked: false })),
	ticksKnown: false,
});

describe("criteria wrapped in dashes (AC #1)", () => {
	it("gives -text-, -text, text- and text the same key", () => {
		for (const loose of [false, true]) {
			for (const formatting of ["exact", "words"] as const) {
				const keys = ["-text-", "-text", "text-", "text"].map((t) =>
					criterionMatchKey(t, loose, formatting),
				);
				expect(new Set(keys).size).toBe(1);
			}
		}
		expect(criterionKey("-`feature-flag` is Active-")).toBe(
			"`feature-flag` is Active",
		);
	});

	it("reads Jira Cloud's strikethrough rendering of ticked items as their text", () => {
		for (const [name, release] of [
			["done-inline-code", "0.23.1"],
			["done-inline-code", "0.24.10"],
		] as const) {
			const read = readAcceptanceCriteria(
				wikiReadings.cases[name].read[release],
			);
			expect(read.criteria.map((ac) => ac.text)).toEqual([
				"`feature-flag` is Active in staging",
				"Second one",
			]);
			// Plain bullets: the ticks are unknown
			expect(read.ticksKnown).toBe(false);
		}
		expect(
			readAcceptanceCriteria(
				wikiReadings.cases["done-and-todo"].read["0.24.10"],
			).criteria,
		).toEqual([
			{ text: "Done one.", checked: false },
			{ text: "Not yet.", checked: false },
		]);
	});

	it("leaves a '- ' list marker, --flag, inner dashes and a leading word alone", () => {
		// A dash followed by a space is a list marker, not wrapping
		expect(criterionKey("- item")).toBe("- item");
		expect(criterionKey("- item")).not.toBe(criterionKey("item"));
		expect(criterionKey("--flag is passed")).toBe("--flag is passed");
		expect(criterionKey("well-known")).toBe("well-known");
		expect(criterionKey("well-known")).not.toBe(criterionKey("wellknown"));
		expect(criterionMatchKey("well-known", false, "words")).not.toBe(
			criterionMatchKey("wellknown", false, "words"),
		);
		// Only the dash goes: the word after it, or before it, stays
		expect(criterionKey("-x marks the spot-")).toBe("x marks the spot");
		expect(criterionKey("Done -text")).toBe("Done -text");
		expect(criterionKey("Done -text")).not.toBe(criterionKey("text"));
		expect(criterionKey("x text")).toBe("x text");
	});

	it("compares descriptions holding the dash-wrapped criteria by their words", () => {
		expect(descriptionKey("Acceptance Criteria:\n- -Done one.-")).toBe(
			descriptionKey("Acceptance Criteria:\n- [x] Done one."),
		);
		expect(descriptionKey("A well-known case")).not.toBe(
			descriptionKey("A wellknown case"),
		);
	});
});

describe("criteriaFromJira: never unticks for unknown ticks (AC #3-#5)", () => {
	const task = [
		{ text: "`feature-flag` is Active", checked: true },
		{ text: "Second one", checked: true },
		{ text: "Third one", checked: false },
	];

	it("keeps every tick and text for the dash-wrapped reading", () => {
		expect(
			criteriaFromJira(
				task,
				unknownTicks("-`feature-flag` is Active", "Second one-", "-Third one-"),
			),
		).toEqual(task);
	});

	it("keeps ticks by position when no criterion matches one to one", () => {
		expect(
			criteriaFromJira(
				task,
				unknownTicks("garbled a", "garbled b", "garbled c"),
			),
		).toEqual([
			{ text: "garbled a", checked: true },
			{ text: "garbled b", checked: true },
			{ text: "garbled c", checked: false },
		]);
	});

	it("keeps the tick of a criterion reworded in Jira, and of the others", () => {
		expect(
			criteriaFromJira(
				task,
				unknownTicks(
					"`feature-flag` is Active",
					"Second one, reworded",
					"Third one",
				),
			),
		).toEqual([
			task[0],
			{ text: "Second one, reworded", checked: true },
			task[2],
		]);
	});

	it("follows criteria Jira reordered", () => {
		expect(
			criteriaFromJira(
				task,
				unknownTicks("Third one", "`feature-flag` is Active", "Second one"),
			),
		).toEqual([task[2], task[0], task[1]]);
	});

	it("adds a criterion added in Jira unticked, the others keeping their ticks", () => {
		expect(
			criteriaFromJira(
				task,
				unknownTicks(
					"-`feature-flag` is Active-",
					"New one",
					"-Second one-",
					"Third one",
				),
			),
		).toEqual([task[0], { text: "New one", checked: false }, task[1], task[2]]);
	});

	it("drops a criterion removed in Jira, the others keeping their ticks", () => {
		expect(
			criteriaFromJira(
				task,
				unknownTicks("-`feature-flag` is Active-", "Third one"),
			),
		).toEqual([task[0], task[2]]);
	});

	it("takes ticks Jira does carry", () => {
		expect(
			criteriaFromJira(task, {
				criteria: [
					{ text: "`feature-flag` is Active", checked: false },
					{ text: "Second one", checked: true },
					{ text: "Third one", checked: true },
				],
				ticksKnown: true,
			}).map((ac) => ac.checked),
		).toEqual([false, true, true]);
	});

	it("keeps the task's text for the same words in another formatting (AC #4)", () => {
		const bold = [{ text: "**Owner**: someone", checked: true }];
		const read: ReadCriteria = {
			criteria: [{ text: "**Owner*: someone", checked: true }],
			ticksKnown: true,
		};
		expect(criteriaFromJira(bold, read)).toEqual(bold);
		expect(criteriaFromJira(bold, unknownTicks("__Owner__: someone"))).toEqual(
			bold,
		);
		// pull --force writes Jira's text
		expect(criteriaFromJira(bold, read, { jiraText: true })).toEqual(
			read.criteria,
		);
	});

	it("is what every pull path writes: pull, prefer-jira and a conflict merge", () => {
		const backlogTask: BacklogTask = {
			id: "task-1",
			title: "T",
			description: "Some text.",
			status: "Done",
			labels: [],
			acceptanceCriteria: task.map((ac, i) => ({ ...ac, index: i + 1 })),
		};
		const issue = (description: string): JiraIssue => ({
			key: "PROJ-1",
			id: "1",
			summary: "T",
			description,
			status: "Done",
			issueType: "Task",
			labels: [],
			created: "",
			updated: "",
		});
		const dashed =
			"Some text.\n\nAcceptance Criteria:\n- -`feature-flag` is Active-\n- -Second one-\n- Third one";
		// pull and sync (words), a conflict merge (exact), pull --force
		for (const options of [
			{},
			{ formatting: "exact" as const },
			{ formatting: "exact" as const, jiraText: true },
		]) {
			expect(
				buildBacklogUpdates(issue(dashed), backlogTask, "PROJ", [], options),
			).toEqual({});
		}
		// A reworded criterion replaces the list, and no tick is lost
		const updates = buildBacklogUpdates(
			issue(dashed.replace("Second one", "Second one, reworded")),
			backlogTask,
			"PROJ",
			[],
			{ formatting: "exact" },
		);
		expect(updates.addAc).toEqual([
			"`feature-flag` is Active",
			"Second one, reworded",
			"Third one",
		]);
		expect(updates.checkAc).toEqual([1, 2]);
		expect(updates.uncheckAc ?? []).toEqual([]);
	});
});

describe("mapped text fields compared by their words (AC #6, #7)", () => {
	it("compares text values by words and lists exactly", () => {
		expect(
			sameMappedValue("**Note**: ship it", "__Note__: ship it", "words"),
		).toBe(true);
		expect(sameMappedValue("**Note**: ship it", "__Note__: ship it")).toBe(
			false,
		);
		expect(sameMappedValue("Note: ship it", "Note: hold it", "words")).toBe(
			false,
		);
		expect(sameMappedValue('["**a**"]', '["a"]', "words")).toBe(false);
	});

	it("gives escaped emphasis the description key of its markers", () => {
		for (const text of [
			"\\*\\*text\\*\\*",
			"\\_\\_text\\_\\_",
			"**text**",
			"__text__",
		]) {
			expect(descriptionKey(text)).toBe("text");
		}
		expect(descriptionKey("Run \\*\\*now\\*\\*: ok")).toBe(
			descriptionKey("Run __now__: ok"),
		);
		expect(descriptionKey("my\\_var")).not.toBe(descriptionKey("myvar"));
	});

	const comments: FieldMapping = {
		backlog: "frontmatter:jira_comments",
		jira: "comment",
		type: "string",
		direction: "pull",
	};
	const task: BacklogTask = {
		id: "task-1",
		title: "T",
		description: "D",
		status: "To Do",
		labels: [],
		acceptanceCriteria: [],
	};
	const issue = (body: string): JiraIssue => ({
		key: "PROJ-1",
		id: "1",
		summary: "T",
		description: "D",
		status: "To Do",
		issueType: "Task",
		labels: [],
		created: "",
		updated: "",
		fields: { comments: [{ body, author: { display_name: "Ann" } }] },
	});
	const snap = (side: "backlog" | "jira", p: NormalizedPayload): Snapshot => ({
		backlogId: "task-1",
		side,
		hash: computeHash(p),
		payload: JSON.stringify(p),
		updatedAt: "",
	});
	const payloads = (stored: string, now: string) => {
		const frontmatter = { jira_comments: `Ann: ${stored}` };
		const options = {
			fieldMappings: [comments],
			sprint: null,
			parentLinks: false,
		};
		return {
			backlog: normalizeBacklogTask(task, { ...options, frontmatter }),
			jiraBase: normalizeJiraIssue(issue(stored), options),
			jira: normalizeJiraIssue(issue(now), options),
			frontmatter,
		};
	};
	const classify = (stored: string, now: string) => {
		const p = payloads(stored, now);
		return classifySyncState(
			computeHash(p.backlog),
			computeHash(p.jira),
			snap("backlog", p.backlog),
			snap("jira", p.jiraBase),
			{ backlog: p.backlog, jira: p.jira },
			{ fieldMappings: [comments], sprintMapping: null },
		);
	};

	it("does not pull a comment read back with other bold markers", () => {
		const state = classify("**Ship** it", "__Ship__ it");
		expect(state.state).toBe("InSync");
		expect(state.rebaseline).toBe(true);
		const escaped = classify("**Ship** it", "\\*\\*Ship\\*\\* it");
		expect(escaped.state).toBe("InSync");
		const p = payloads("**Ship** it", "__Ship__ it");
		expect(comparePayloads(p.jira, p.jiraBase, "words")).toEqual([]);
		expect(comparePayloads(p.jira, p.jiraBase)).toEqual([
			"frontmatter:jira_comments",
		]);
	});

	it("still pulls a real word change", () => {
		expect(classify("**Ship** it", "**Hold** it").state).toBe("NeedsPull");
	});

	it("neither conflicts nor merges a mapped value Jira only reformatted", () => {
		const both = { ...comments, direction: "both" as const };
		const p = payloads("**Ship** it", "__Ship__ it");
		const state: MappedFieldState = {
			current: {
				backlog: { ...p.backlog, title: "Edited" },
				jira: p.jira,
			},
			base: { backlog: p.backlog, jira: p.jiraBase },
			frontmatter: p.frontmatter,
			issue: issue("__Ship__ it"),
		};
		expect(detectMappedFieldConflicts(state, [both])).toEqual([]);
		expect(planMappedFieldMerge(state, [both], new Map())).toEqual([]);
	});
});

describe("fields behind a sync decision (AC #8)", () => {
	const payload = (extra: Partial<NormalizedPayload>): NormalizedPayload => ({
		title: "T",
		description: "D",
		status: "todo",
		labels: [],
		acceptanceCriteria: [],
		...extra,
	});
	const snap = (side: "backlog" | "jira", p: NormalizedPayload): Snapshot => ({
		backlogId: "task-1",
		side,
		hash: computeHash(p),
		payload: JSON.stringify(p),
		updatedAt: "",
	});

	it("names the fields each side changed, and those Jira only read differently", () => {
		const base = payload({ description: "Fields:\n  - __Label**: value" });
		const fields = changedFieldsSinceSnapshots(
			{
				backlog: payload({ title: "New" }),
				jira: payload({
					assignee: "ann",
					description: "Fields:\n- **Label*: value",
				}),
			},
			{ backlog: snap("backlog", payload({})), jira: snap("jira", base) },
		);
		expect(fields).toEqual({
			backlog: ["title"],
			jira: ["assignee"],
			jiraReadDifferently: ["description"],
		});
		expect(
			changedFieldsSinceSnapshots(
				{ backlog: payload({}), jira: payload({}) },
				{ backlog: null, jira: null },
			),
		).toEqual({ backlog: null, jira: null, jiraReadDifferently: [] });
	});

	it("prints one line per task", () => {
		expect(
			formatSyncChanges([
				{
					taskId: "task-10",
					jiraKey: "PROJ-7",
					action: "conflict",
					backlogFields: ["title"],
					jiraFields: ["title", "acceptanceCriteria"],
					jiraReadDifferently: [],
					conflictFields: ["title/summary"],
				},
				{
					taskId: "task-2",
					jiraKey: "PROJ-3",
					action: "rebaseline",
					backlogFields: [],
					jiraFields: [],
					jiraReadDifferently: ["acceptanceCriteria"],
				},
			]),
		).toEqual([
			"  TASK-2 ⇄ PROJ-3 rebaseline (Backlog: none; Jira: none; Jira read differently: acceptanceCriteria)",
			"  TASK-10 ⇄ PROJ-7 conflict (Backlog: title; Jira: title, acceptanceCriteria; both: title/summary)",
		]);
	});
});
