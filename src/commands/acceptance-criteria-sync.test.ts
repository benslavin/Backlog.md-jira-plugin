/**
 * Ticked acceptance criteria through push, sync --strategy prefer-jira and
 * pull --import, end to end against the installed Backlog.md CLI and an
 * in-memory Jira that reads descriptions back as MCP Atlassian 0.24.10 does
 * (recorded by test/fixtures/mcp-roundtrip/generate.py, criteria mode).
 * Skipped when `backlog` is not on the PATH.
 */
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import recorded from "../../test/fixtures/mcp-roundtrip/criteria-0.24.10.json";
import { cleanupDir, uniqueTestDir, writeJson } from "../../test/helpers/fs.ts";
import { BacklogClient } from "../integrations/backlog.ts";
import { JiraClient, type JiraIssue } from "../integrations/jira.ts";
import { FrontmatterStore } from "../state/frontmatter-store.ts";
import { getTaskFilePath } from "../utils/frontmatter.ts";
import { pull } from "./pull.ts";
import { push } from "./push.ts";
import { sync } from "./sync.ts";

const hasBacklogCli =
	spawnSync("backlog", ["--version"], { encoding: "utf-8" }).status === 0;

function backlogCli(...args: string[]): string {
	const result = spawnSync("backlog", args, { encoding: "utf-8" });
	if (result.status !== 0) {
		throw new Error(`backlog ${args.join(" ")} failed: ${result.stderr}`);
	}
	return result.stdout;
}

const recordedCase = recorded.cases["ticked-with-plan-and-notes"];

for (const side of ["cloud", "server"] as const) {
	const record = recordedCase[side];

	/** What Jira holds, as MCP Atlassian reads it back */
	const issue = { summary: "Criteria", description: "", status: "Done" };
	const jiraWrites: string[] = [];

	/** The read-back of a written description, from the recording */
	const readBack = (written: string): string => {
		const text = written.trim();
		if (text === recordedCase.markdown) return record.read;
		if (text === record.read) return record.reread;
		return text;
	};

	const toJiraIssue = (key: string): JiraIssue => ({
		key,
		id: key,
		summary: issue.summary,
		description: issue.description,
		status: issue.status,
		issueType: "Task",
		labels: [],
		created: "",
		updated: "",
		fields: { summary: issue.summary, description: issue.description },
	});

	const fakeMethods: Partial<Record<keyof JiraClient, unknown>> = {
		getIssue: async (key: string) => toJiraIssue(key),
		searchAllIssues: async () => ({
			issues: [toJiraIssue("PROJ-1")],
			truncated: false,
		}),
		updateIssue: async (
			key: string,
			updates: { summary?: string; description?: string },
		) => {
			jiraWrites.push(`update ${key}`);
			if (updates.summary) issue.summary = updates.summary;
			if (updates.description) {
				issue.description = readBack(updates.description);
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
		`ticked criteria read back from Jira (${side})`,
		() => {
			let testDir: string;
			let originalCwd: string;
			let taskId: string;
			const originals = new Map<string, unknown>();
			const taskFile = () => readFileSync(getTaskFilePath(taskId), "utf-8");
			const criteria = async () =>
				(
					(await new BacklogClient().getTask(taskId)).acceptanceCriteria ?? []
				).map((ac) => [ac.text, ac.checked]);

			beforeAll(async () => {
				originalCwd = process.cwd();
				testDir = uniqueTestDir(`criteria-sync-${side}`);
				process.chdir(testDir);
				spawnSync("git", ["init", "-q"]);
				backlogCli("init", "criteria-sync", "--defaults");
				writeJson(join(testDir, ".backlog-jira", "config.json"), {
					jira: { projectKey: "PROJ", issueType: "Task" },
					backlog: {
						statusMapping: { "To Do": ["To Do"], Done: ["Done"] },
					},
					sync: { conflictStrategy: "prefer-jira" },
				});
				for (const [name, fn] of Object.entries(fakeMethods)) {
					const proto = JiraClient.prototype as unknown as Record<
						string,
						unknown
					>;
					originals.set(name, proto[name]);
					proto[name] = fn;
				}

				const created = backlogCli(
					"task",
					"create",
					"Criteria",
					"-d",
					"Some text.",
					"-s",
					"Done",
					"--ac",
					"Done one.",
					"--ac",
					"Also done.",
					"--plain",
				);
				taskId = (created.match(/Task (TASK-\d+)/i)?.[1] ?? "").toLowerCase();
				backlogCli(
					"task",
					"edit",
					taskId,
					"--check-ac",
					"1",
					"--check-ac",
					"2",
					"--plan",
					"1. Step one\n2. Step two",
					"--notes",
					"- Added X\n- Tested Y",
				);
				const store = new FrontmatterStore();
				store.addMapping(taskId, "PROJ-1");
				store.close();

				// Pushed: Jira now holds the criteria as it reads them back
				const pushed = await push({ taskIds: [taskId], force: true });
				expect(pushed.failed).toEqual([]);
				expect(issue.description).toBe(record.read);
			});

			afterAll(() => {
				const proto = JiraClient.prototype as unknown as Record<
					string,
					unknown
				>;
				for (const [name, fn] of originals) proto[name] = fn;
				process.chdir(originalCwd);
				cleanupDir(testDir);
			});

			beforeEach(() => {
				jiraWrites.length = 0;
			});

			it("syncs under prefer-jira and pulls with no change to the task file", async () => {
				const before = taskFile();

				const planned = await sync({
					all: true,
					strategy: "prefer-jira",
					dryRun: true,
				});
				expect(planned.synced).toEqual([]);
				expect(planned.conflicts).toEqual([]);

				for (let run = 0; run < 2; run++) {
					const result = await sync({ all: true, strategy: "prefer-jira" });
					expect(result.failed).toEqual([]);
					expect(result.synced).toEqual([]);
					expect(result.conflicts).toEqual([]);
				}
				const pulled = await pull({ import: true });
				expect(pulled.failed).toEqual([]);

				expect(jiraWrites).toEqual([]);
				expect(taskFile()).toBe(before);
				expect(await criteria()).toEqual([
					["Done one.", true],
					["Also done.", true],
				]);
			});

			it("keeps the ticks when another Jira change is pulled", async () => {
				issue.summary = "Criteria renamed";

				const result = await sync({ all: true, strategy: "prefer-jira" });

				expect(result.synced).toEqual([taskId]);
				expect(taskFile()).toContain("title: Criteria renamed");
				expect(await criteria()).toEqual([
					["Done one.", true],
					["Also done.", true],
				]);
				// Settled: nothing is pushed back
				expect((await sync({ all: true })).synced).toEqual([]);
				expect(jiraWrites).toEqual([]);
			});

			it("takes a criterion edited in Jira, keeping every tick", async () => {
				issue.description = issue.description.replace(
					"Also done.",
					"Also done, edited.",
				);

				const result = await sync({ all: true, strategy: "prefer-jira" });

				expect(result.synced).toEqual([taskId]);
				expect(await criteria()).toEqual([
					["Done one.", true],
					// Cloud's ticks are unknown: the reworded criterion keeps the
					// tick at its position (TASK-375)
					["Also done, edited.", true],
				]);
			});
		},
	);
}
