/**
 * Upgrading MCP Atlassian (0.23.1 to 0.24.10) end to end, against the
 * installed Backlog.md CLI and an in-memory Jira: snapshots written by the
 * old reader, before snapshots recorded their reader, and an issue nobody
 * edited that the new reader reads back in another formatting. The readings
 * are those recorded in the images by test/fixtures/mcp-roundtrip/generate.py
 * (Server/DC, where the formatting changed: list indentation and malformed
 * bold). Skipped when `backlog` is not on the PATH.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import recorded from "../../test/fixtures/mcp-roundtrip/roundtrip-0.24.10.json";
import { cleanupDir, uniqueTestDir, writeJson } from "../../test/helpers/fs.ts";
import { BacklogClient } from "../integrations/backlog.ts";
import { JiraClient, type JiraIssue } from "../integrations/jira.ts";
import { JIRA_READER } from "../integrations/mcp-image.ts";
import { FrontmatterStore } from "../state/frontmatter-store.ts";
import { getTaskFilePath } from "../utils/frontmatter.ts";
import {
	computeHash,
	normalizeBacklogTask,
	normalizeJiraIssue,
} from "../utils/normalizer.ts";
import { pull } from "./pull.ts";
import { type ConflictStrategy, sync } from "./sync.ts";

const hasBacklogCli =
	spawnSync("backlog", ["--version"], { encoding: "utf-8" }).status === 0;

function backlogCli(...args: string[]): string {
	const result = spawnSync("backlog", args, { encoding: "utf-8" });
	if (result.status !== 0) {
		throw new Error(`backlog ${args.join(" ")} failed: ${result.stderr}`);
	}
	return result.stdout;
}

const recordedCase = recorded.cases["malformed-bold-bullet"];
/** The task's description, as written in Backlog and pushed */
const MARKDOWN = recordedCase.markdown;
/** What MCP Atlassian 0.23.1 read back: the snapshot holds this */
const OLD_READ = recordedCase.server.readBefore;
/** What 0.24.10 reads back from the same, unedited issue */
const NEW_READ = recordedCase.server.readAfter;

/** What Jira holds, as MCP Atlassian reads it back */
const issue: {
	summary: string;
	description: string;
	status: string;
	assignee?: string;
	labels: string[];
} = { summary: "Fields", description: NEW_READ, status: "To Do", labels: [] };
const jiraWrites: string[] = [];

const toJiraIssue = (key: string): JiraIssue => ({
	key,
	id: key,
	summary: issue.summary,
	description: issue.description,
	status: issue.status,
	assignee: issue.assignee,
	issueType: "Task",
	labels: [...issue.labels],
	created: "",
	updated: "",
	fields: { summary: issue.summary, description: issue.description },
});

const fakeMethods: Partial<Record<keyof JiraClient, unknown>> = {
	getIssue: async (key: string) => toJiraIssue(key),
	updateIssue: async (
		key: string,
		updates: { summary?: string; description?: string },
	) => {
		jiraWrites.push(`update ${key}`);
		if (updates.summary) issue.summary = updates.summary;
		// Jira reads back what was written, as 0.24.10 converts it
		if (updates.description) {
			issue.description =
				updates.description.trim() === MARKDOWN
					? NEW_READ
					: updates.description;
		}
	},
	getTransitions: async () => [],
	transitionIssue: async (key: string) => {
		jiraWrites.push(`transition ${key}`);
	},
	getEpicLinkFieldId: async () => null,
	includeIssueFields: () => {},
	close: async () => {},
};

describe.skipIf(!hasBacklogCli)(
	"an MCP Atlassian upgrade that reads unedited issues differently",
	() => {
		let originalCwd: string;
		let testDir: string;
		let taskId: string;
		const originals = new Map<string, unknown>();
		const taskFile = () => readFileSync(getTaskFilePath(taskId), "utf-8");
		const getTask = () => new BacklogClient().getTask(taskId);
		/** The task file's Description section, as the CLI writes it */
		const descriptionSection = () =>
			taskFile().match(/## Description\n[\s\S]*?(?=\n## |$)/)?.[0];

		beforeAll(() => {
			originalCwd = process.cwd();
			const proto = JiraClient.prototype as unknown as Record<string, unknown>;
			for (const [name, fn] of Object.entries(fakeMethods)) {
				originals.set(name, proto[name]);
				proto[name] = fn;
			}
		});

		afterAll(() => {
			const proto = JiraClient.prototype as unknown as Record<string, unknown>;
			for (const [name, fn] of originals) proto[name] = fn;
		});

		beforeEach(async () => {
			testDir = uniqueTestDir("reader-upgrade");
			process.chdir(testDir);
			spawnSync("git", ["init", "-q"]);
			backlogCli("init", "reader-upgrade", "--defaults");
			writeJson(join(testDir, ".backlog-jira", "config.json"), {
				jira: { projectKey: "PROJ", issueType: "Task" },
				backlog: {
					statusMapping: { "To Do": ["To Do"], Done: ["Done"] },
				},
				sync: { conflictStrategy: "prompt" },
			});
			Object.assign(issue, {
				summary: "Fields",
				description: NEW_READ,
				status: "To Do",
				assignee: undefined,
				labels: [],
			});
			jiraWrites.length = 0;

			const created = backlogCli(
				"task",
				"create",
				"Fields",
				"-d",
				MARKDOWN,
				"--plain",
			);
			taskId = (created.match(/Task (TASK-\d+)/i)?.[1] ?? "").toLowerCase();

			// In sync under 0.3.4: pushed, and the Jira snapshot holds what
			// 0.23.1 read back, both under the pushed hash, with no reader
			const store = new FrontmatterStore();
			store.addMapping(taskId, "PROJ-1");
			const backlogPayload = normalizeBacklogTask(await getTask());
			const synced = computeHash(backlogPayload);
			store.setSnapshot(taskId, "backlog", synced, backlogPayload);
			store.setSnapshot(
				taskId,
				"jira",
				synced,
				normalizeJiraIssue({ ...toJiraIssue("PROJ-1"), description: OLD_READ }),
			);
			store.close();
			for (const side of ["backlog", "jira"]) {
				const path = join(
					testDir,
					".backlog-jira",
					"snapshots",
					`${taskId}-${side}.json`,
				);
				const { reader: _reader, ...old } = JSON.parse(
					readFileSync(path, "utf-8"),
				);
				writeFileSync(path, JSON.stringify(old, null, 2));
			}
		});

		afterEach(() => {
			process.chdir(originalCwd);
			cleanupDir(testDir);
		});

		const jiraSnapshot = () =>
			JSON.parse(
				readFileSync(
					join(testDir, ".backlog-jira", "snapshots", `${taskId}-jira.json`),
					"utf-8",
				),
			);

		for (const strategy of [
			"prefer-jira",
			"prefer-backlog",
		] satisfies ConflictStrategy[]) {
			it(`sync under ${strategy} rebaselines the unchanged issue and writes neither side`, async () => {
				const before = taskFile();

				const planned = await sync({ all: true, strategy, dryRun: true });
				expect(planned.failed).toEqual([]);
				expect(planned.synced).toEqual([]);
				expect(planned.conflicts).toEqual([]);
				expect(planned.rebaselined).toEqual([taskId]);
				expect(planned.readerRebaselined).toEqual([taskId]);
				expect(jiraSnapshot().reader).toBeUndefined();

				const result = await sync({ all: true, strategy });
				expect(result.rebaselined).toEqual([taskId]);
				expect(result.synced).toEqual([]);
				expect(taskFile()).toBe(before);
				expect(jiraWrites).toEqual([]);
				// The snapshot now holds the new reading, by the new reader
				expect(jiraSnapshot().reader).toBe(JIRA_READER);
				expect(JSON.parse(jiraSnapshot().payload).description).toBe(NEW_READ);

				// Settled
				const again = await sync({ all: true, strategy });
				expect(again.synced).toEqual([]);
				expect(again.rebaselined).toEqual([]);
				expect(taskFile()).toBe(before);
			});
		}

		it("pull rebaselines the unchanged issue and leaves the file untouched", async () => {
			const before = taskFile();

			const planned = await pull({ dryRun: true });
			expect(planned.pulled).toEqual([]);
			expect(planned.rebaselined).toEqual([taskId]);

			const result = await pull({ all: true });
			expect(result.failed).toEqual([]);
			expect(result.pulled).toEqual([]);
			expect(result.rebaselined).toEqual([taskId]);
			expect(result.readerRebaselined).toEqual([taskId]);
			expect(taskFile()).toBe(before);
			expect(jiraWrites).toEqual([]);
		});

		it("pulls an assignee changed in Jira, leaving the description byte for byte", async () => {
			const description = (await getTask()).description;
			const section = descriptionSection();
			issue.assignee = "alice";

			const result = await sync({ all: true, strategy: "prefer-backlog" });

			expect(result.failed).toEqual([]);
			expect(result.synced).toEqual([taskId]);
			expect(result.conflicts).toEqual([]);
			const task = await getTask();
			expect(task.assignee).toContain("alice");
			expect(task.description).toBe(description);
			expect(descriptionSection()).toBe(section);
			expect(task.description).toContain("**Label*: value");
			expect(task.description).not.toContain("__Label**");
			expect(jiraWrites).toEqual([]);

			// Settled: nothing is pushed back or pulled again
			const again = await sync({ all: true, strategy: "prefer-backlog" });
			expect(again.synced).toEqual([]);
			expect(jiraWrites).toEqual([]);
		});

		it("pulls labels changed in Jira and nothing else", async () => {
			const section = descriptionSection();
			issue.labels = ["backend"];

			const result = await pull({});

			expect(result.pulled).toEqual([taskId]);
			expect((await getTask()).labels).toEqual(["backend"]);
			expect(descriptionSection()).toBe(section);
		});

		it("pulls a status changed in Jira and nothing else", async () => {
			const section = descriptionSection();
			issue.status = "Done";

			const result = await sync({ all: true, strategy: "prefer-backlog" });

			expect(result.synced).toEqual([taskId]);
			expect((await getTask()).status).toBe("Done");
			expect(descriptionSection()).toBe(section);
		});

		it("pulls a real description edit made in Jira", async () => {
			issue.description = NEW_READ.replace("plain", "plain text");

			const result = await sync({ all: true, strategy: "prefer-backlog" });

			expect(result.synced).toEqual([taskId]);
			expect(result.conflicts).toEqual([]);
			expect((await getTask()).description).toBe(issue.description);
		});

		for (const strategy of [
			"prefer-jira",
			"prefer-backlog",
			"prompt",
		] satisfies ConflictStrategy[]) {
			it(`pushes a local edit when Jira was only read differently (${strategy})`, async () => {
				backlogCli(
					"task",
					"edit",
					taskId,
					"-d",
					`${MARKDOWN}\n- **Owner**: me`,
				);

				const planned = await sync({ all: true, strategy, dryRun: true });
				expect(planned.synced).toEqual([taskId]);
				expect(planned.conflicts).toEqual([]);

				const result = await sync({ all: true, strategy });
				expect(result.failed).toEqual([]);
				expect(result.synced).toEqual([taskId]);
				expect(result.conflicts).toEqual([]);
				expect(jiraWrites).toEqual(["update PROJ-1"]);
				expect(issue.description).toContain("- **Owner**: me");
				expect((await getTask()).description).toBe(
					`${MARKDOWN}\n- **Owner**: me`,
				);
			});
		}

		it("pushes a formatting-only edit made in the task", async () => {
			backlogCli(
				"task",
				"edit",
				taskId,
				"-d",
				MARKDOWN.replace("**Label*", "**Label**"),
			);

			const result = await sync({ all: true, strategy: "prefer-jira" });

			expect(result.synced).toEqual([taskId]);
			expect(jiraWrites).toEqual(["update PROJ-1"]);
			expect(issue.description).toContain("**Label**: value");
		});

		it("pull --force still writes what Jira holds", async () => {
			const result = await pull({ taskIds: [taskId], force: true });

			expect(result.pulled).toEqual([taskId]);
			expect((await getTask()).description).toBe(NEW_READ);
		});
	},
);
