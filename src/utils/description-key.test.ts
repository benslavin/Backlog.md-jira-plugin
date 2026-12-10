import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import roundtrip from "../../test/fixtures/mcp-roundtrip/roundtrip-0.24.10.json";
import { cleanupDir, uniqueTestDir } from "../../test/helpers/fs.ts";
import {
	JIRA_READER,
	TESTED_MCP_ATLASSIAN_VERSION,
} from "../integrations/mcp-image.ts";
import { FrontmatterStore } from "../state/frontmatter-store.ts";
import type { Snapshot } from "../state/types.ts";
import {
	comparePayloads,
	compareSides,
	computeHash,
	descriptionKey,
	type NormalizedPayload,
	sameCriteria,
	sameDescriptionWords,
} from "./normalizer.ts";
import { classifySyncState, readerChanged } from "./sync-state.ts";

/**
 * Pairs the words comparison treats as equal, each with a real word change
 * of the first text that it must still tell apart
 */
const EQUIVALENT: Array<{
	name: string;
	a: string;
	b: string;
	changed: string;
}> = [
	{
		name: "table cell padding",
		a: "| a | b |\n| c | d |",
		b: "|a|b|\n|c|d|",
		changed: "| a | B |\n| c | d |",
	},
	{
		name: "table separator row spacing",
		a: "| Method | Path |\n| --- | :---: |\n| GET | /items |",
		b: "|Method|Path|\n|---|---|\n|GET|/items|",
		changed: "| Method | Path |\n| --- | :---: |\n| PUT | /items |",
	},
	{
		name: "wiki table header",
		a: "| Method | Path |\n| --- | --- |\n| GET | /items |",
		b: "||Method||Path||\n|GET|/items|",
		changed: "| Method | Route |\n| --- | --- |\n| GET | /items |",
	},
	{
		name: "{{text}} and `text`",
		a: "Call `GET /items/{id}` first.",
		b: "Call {{GET /items/{id}}} first.",
		changed: "Call `GET /items/{key}` first.",
	},
	{
		name: "a backtick moved past a brace",
		a: "Call `GET /items/{id}` first.",
		b: "Call `GET /items/{id`} first.",
		changed: "Call `GET /item/{id}` first.",
	},
	{
		name: "unbalanced bold (**Label*)",
		a: "- **Label**: value",
		b: "- **Label*: value",
		changed: "- **Label**: values",
	},
	{
		name: "bold markers gained on a round trip",
		a: "- **Label*: value",
		b: "- ****Label**: value",
		changed: "- **Lab*: value",
	},
	{
		name: "bold and italic with _ or *",
		a: "See *emphasis* and __strong__.",
		b: "See _emphasis_ and **strong**.",
		changed: "See *emphasis* and __weak__.",
	},
	{
		name: "blank lines between list items",
		a: "- First\n\n- Second\n\n- Third",
		b: "- First\n- Second\n- Third",
		changed: "- First\n\n- Second\n\n- Fourth",
	},
	{
		name: "list indentation",
		a: "- Parent\n  - Child\n    - Grandchild",
		b: "- Parent\n      - Child\n        - Grandchild",
		changed: "- Parent\n  - Child\n    - Grandparent",
	},
	{
		name: "runs of blank lines",
		a: "One.\n\n\n\nTwo.",
		b: "One.\n\nTwo.",
		changed: "One.\n\n\n\nThree.",
	},
	{
		name: "a trailing '-' on a criterion",
		a: "- [ ] Users can log in -",
		b: "- [ ] Users can log in",
		changed: "- [ ] Users can log out -",
	},
	{
		name: "escaped underscores in an identifier",
		a: "Set my_var_name.",
		b: "Set my\\_var\\_name.",
		changed: "Set my_var_names.",
	},
];

describe("descriptionKey", () => {
	for (const { name, a, b, changed } of EQUIVALENT) {
		it(`treats ${name} as equal, but not a word change`, () => {
			expect(sameDescriptionWords(a, b)).toBe(true);
			expect(sameDescriptionWords(changed, a)).toBe(false);
			expect(sameDescriptionWords(changed, b)).toBe(false);
		});
	}

	it("keeps _ inside identifiers, so different words stay different", () => {
		expect(sameDescriptionWords("my_var_name", "myvarname")).toBe(false);
		expect(sameDescriptionWords("my_var_name", "my var name")).toBe(false);
		expect(sameDescriptionWords("max_retries", "max_retry")).toBe(false);
		// The Server reader writes snake_case escaped, as `*` before 0.24.10
		expect(sameDescriptionWords("my_var_name", "my\\*var\\*name")).toBe(true);
		// Inside code, markers are text
		expect(sameDescriptionWords("`__init__`", "`init`")).toBe(false);
	});

	it("treats * bullets as list markers, not emphasis, and keeps their words", () => {
		expect(sameDescriptionWords("* First\n* Second", "- First\n- Second")).toBe(
			true,
		);
		expect(sameDescriptionWords("* First\n* Second", "- First\n- Third")).toBe(
			false,
		);
		expect(sameDescriptionWords("* *Bold* item", "- **Bold** item")).toBe(true);
		expect(sameDescriptionWords("* *Bold* item", "- **Bolder** item")).toBe(
			false,
		);
	});

	it("keeps leading dashes that are not list markers", () => {
		expect(sameDescriptionWords("--force flag", "force flag")).toBe(false);
	});

	it("is only a key: words, never text to write", () => {
		expect(descriptionKey("| a | b |\n|---|---|\n- **x*")).toBe("|a|b| x");
	});

	it("matches the old and new readings recorded in the images", () => {
		const reread = Object.entries(roundtrip.cases).filter(
			([, c]) =>
				c.server.readBefore !== c.server.readAfter &&
				sameDescriptionWords(c.server.readBefore, c.server.readAfter),
		);
		expect(reread.map(([name]) => name)).toEqual([
			"nested-list",
			"malformed-bold-bullet",
			"loose-nested-list",
			"snake-case",
		]);
		// And the Server reading of each Markdown description, where only the
		// formatting is lost
		for (const name of [
			"table",
			"inline-code-braces",
			"malformed-bold-bullet",
			"loose-nested-list",
			"snake-case",
		] as const) {
			const c = roundtrip.cases[name];
			expect(sameDescriptionWords(c.markdown, c.server.readAfter)).toBe(true);
		}
	});
});

describe("comparisons by words", () => {
	const payload = (
		description: string,
		extra: Partial<NormalizedPayload> = {},
	): NormalizedPayload => ({
		title: "T",
		description,
		status: "todo",
		labels: [],
		acceptanceCriteria: [],
		...extra,
	});

	it("comparePayloads compares descriptions and criteria by words only when asked", () => {
		const before = payload("| a | b |", {
			acceptanceCriteria: [{ text: "**Label**: x", checked: false }],
		});
		const after = payload("|a|b|", {
			acceptanceCriteria: [{ text: "**Label*: x", checked: false }],
		});
		expect(comparePayloads(after, before)).toEqual([
			"description",
			"acceptanceCriteria",
		]);
		expect(comparePayloads(after, before, "words")).toEqual([]);
		expect(
			comparePayloads(payload("|a|c|"), payload("| a | b |"), "words"),
		).toEqual(["description"]);
		expect(
			sameCriteria(
				{ acceptanceCriteria: [{ text: "Users log in", checked: false }] },
				{ acceptanceCriteria: [{ text: "Users log out", checked: false }] },
				"words",
			),
		).toBe(false);
	});

	it("compareSides matches a Jira reading of the task's unchanged description", () => {
		const task = payload("| a | b |");
		expect(compareSides(task, payload("|a|b|"), undefined, task)).toEqual([]);
		// A formatting edit in the task since its snapshot is compared exactly
		expect(
			compareSides(task, payload("|a|b|"), undefined, payload("|a|b|")),
		).toEqual(["description"]);
	});
});

describe("classifySyncState with a Jira side read differently", () => {
	const payload = (
		description: string,
		extra: Partial<NormalizedPayload> = {},
	): NormalizedPayload => ({
		title: "T",
		description,
		status: "todo",
		labels: [],
		acceptanceCriteria: [],
		...extra,
	});
	const snap = (
		side: "backlog" | "jira",
		p: NormalizedPayload,
		reader?: string,
	): Snapshot => ({
		backlogId: "task-1",
		side,
		hash: computeHash(p),
		payload: JSON.stringify(p),
		updatedAt: "",
		...(reader ? { reader } : {}),
	});
	const classify = (
		backlog: NormalizedPayload,
		jira: NormalizedPayload,
		backlogBase: NormalizedPayload,
		jiraBase: NormalizedPayload,
		reader?: string,
	) =>
		classifySyncState(
			computeHash(backlog),
			computeHash(jira),
			snap("backlog", backlogBase),
			snap("jira", jiraBase, reader),
			{ backlog, jira },
			{ fieldMappings: [], sprintMapping: null },
		);

	const task = payload("Fields:\n\n- **Label*: value\n- **Other**: plain");
	const oldRead = payload("Fields:\n  - __Label**: value\n  - **Other*: plain");
	const newRead = payload("Fields:\n- **Label*: value\n- **Other**: plain");

	it("rebaselines an unchanged issue read by a new reader", () => {
		const result = classify(task, newRead, task, oldRead);
		expect(result.state).toBe("InSync");
		expect(result.rebaseline).toBe(true);
		expect(result.jiraReread).toBe("reader");
	});

	it("tells a formatting-only difference under the same reader apart", () => {
		const result = classify(task, newRead, task, oldRead, JIRA_READER);
		expect(result.rebaseline).toBe(true);
		expect(result.jiraReread).toBe("formatting");
	});

	it("pushes a task edited locally, never a conflict", () => {
		const edited = payload(`${task.description}\n- New: line`);
		const result = classify(edited, newRead, task, oldRead);
		expect(result.state).toBe("NeedsPush");
	});

	it("pushes a formatting-only edit made in the task", () => {
		const reformatted = payload(
			"Fields:\n\n- **Label**: value\n- **Other**: plain",
		);
		const result = classify(reformatted, newRead, task, newRead);
		expect(result.state).toBe("NeedsPush");
	});

	it("pulls a real Jira change alongside a reread", () => {
		const assigned = { ...newRead, assignee: "someone" };
		expect(classify(task, assigned, task, oldRead).state).toBe("NeedsPull");
		const reworded = payload("Fields:\n- **Label*: values\n- **Other**: plain");
		expect(classify(task, reworded, task, oldRead).state).toBe("NeedsPull");
	});
});

describe("the reader recorded in snapshots", () => {
	it("records the pinned MCP Atlassian release in every snapshot", () => {
		expect(JIRA_READER).toBe(`mcp-atlassian ${TESTED_MCP_ATLASSIAN_VERSION}`);
		const dir = uniqueTestDir("snapshot-reader");
		try {
			const store = new FrontmatterStore(dir);
			const payload = {
				title: "T",
				description: "d",
				status: "todo",
				labels: [],
				acceptanceCriteria: [],
			};
			store.setSnapshot("task-1", "jira", "h", payload);
			const raw = JSON.parse(
				readFileSync(join(dir, "snapshots", "task-1-jira.json"), "utf-8"),
			);
			// Older versions read only hash and payload, which are unchanged
			expect(raw.hash).toBe("h");
			expect(JSON.parse(raw.payload)).toEqual(payload);
			expect(raw.reader).toBe(JIRA_READER);
			const snapshot = store.getSnapshot("task-1", "jira");
			expect(snapshot && readerChanged(snapshot)).toBe(false);
		} finally {
			cleanupDir(dir);
		}
	});

	it("reads a snapshot without a reader as written by an older one", () => {
		const old: Snapshot = {
			backlogId: "task-1",
			side: "jira",
			hash: "h",
			payload: "{}",
			updatedAt: "",
		};
		expect(readerChanged(old)).toBe(true);
		expect(readerChanged({ ...old, reader: "mcp-atlassian 0.23.1" })).toBe(
			true,
		);
	});
});
