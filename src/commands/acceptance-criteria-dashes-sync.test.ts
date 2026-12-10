/**
 * TASK-375 end to end, against the installed Backlog.md CLI and an in-memory
 * Jira: a Done task whose ticked criteria Jira Cloud reads back wrapped in
 * dashes (`- -text-`, its REST v2 rendering of a ticked task item as wiki
 * strikethrough, read by MCP Atlassian as recorded in
 * test/fixtures/mcp-roundtrip/criteria-wiki-read.json), with ticks unknown,
 * and snapshots written by 0.4.0 (`text-`) or 0.4.1 (`-text`). Skipped when
 * `backlog` is not on the PATH.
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
import wikiReadings from "../../test/fixtures/mcp-roundtrip/criteria-wiki-read.json";
import { cleanupDir, uniqueTestDir, writeJson } from "../../test/helpers/fs.ts";
import { BacklogClient } from "../integrations/backlog.ts";
import { JiraClient, type JiraIssue } from "../integrations/jira.ts";
import { FrontmatterStore } from "../state/frontmatter-store.ts";
import { getTaskFilePath } from "../utils/frontmatter.ts";
import {
	computeHash,
	normalizeBacklogTask,
	normalizeJiraIssue,
} from "../utils/normalizer.ts";
import { pull } from "./pull.ts";
import { push } from "./push.ts";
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

const CODE = "`feature-flag` is Active in staging";
const SECOND = "Second one";
/** What 0.24.10 reads back from Jira Cloud for the task's two ticked criteria */
const READ = wikiReadings.cases["done-inline-code"].read["0.24.10"];

/**
 * What MCP Atlassian reads back from Jira Cloud (REST v2) after a push: a
 * ticked item as strikethrough, an unticked one as a bullet, `code` as is
 */
const readBack = (written: string): string =>
	written
		.trim()
		.replace(/^- \[[xX]\] (.*)$/gm, "- -$1-")
		.replace(/^- \[ \] (.*)$/gm, "- $1");

/** What Jira holds, as MCP Atlassian reads it back */
const issue = { summary: "Rollout", description: READ, status: "Done" };
const jiraWrites: Array<{ key: string; description?: string }> = [];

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
		jiraWrites.push({ key, description: updates.description });
		if (updates.summary) issue.summary = updates.summary;
		if (updates.description) issue.description = readBack(updates.description);
	},
	getTransitions: async () => [],
	transitionIssue: async () => {},
	getEpicLinkFieldId: async () => null,
	includeIssueFields: () => {},
	close: async () => {},
};

/** The snapshot criterion text each earlier version stored for `-text-` */
const OLD_SNAPSHOTS = {
	"0.4.0": (text: string) => `${text}-`,
	"0.4.1": (text: string) => `-${text}`,
};

for (const [version, oldText] of Object.entries(OLD_SNAPSHOTS)) {
	describe.skipIf(!hasBacklogCli)(
		`ticked criteria Jira reads back as -text- (snapshots by ${version})`,
		() => {
			let originalCwd: string;
			let testDir: string;
			let taskId: string;
			const originals = new Map<string, unknown>();
			const taskFile = () => readFileSync(getTaskFilePath(taskId), "utf-8");
			const criteria = async () =>
				(
					(await new BacklogClient().getTask(taskId)).acceptanceCriteria ?? []
				).map((ac) => [ac.text, ac.checked]);

			beforeAll(() => {
				originalCwd = process.cwd();
				const proto = JiraClient.prototype as unknown as Record<
					string,
					unknown
				>;
				for (const [name, fn] of Object.entries(fakeMethods)) {
					originals.set(name, proto[name]);
					proto[name] = fn;
				}
			});

			afterAll(() => {
				const proto = JiraClient.prototype as unknown as Record<
					string,
					unknown
				>;
				for (const [name, fn] of originals) proto[name] = fn;
			});

			beforeEach(async () => {
				testDir = uniqueTestDir("criteria-dashes");
				process.chdir(testDir);
				spawnSync("git", ["init", "-q"]);
				backlogCli("init", "criteria-dashes", "--defaults");
				writeJson(join(testDir, ".backlog-jira", "config.json"), {
					jira: { projectKey: "PROJ", issueType: "Task" },
					backlog: {
						statusMapping: { "To Do": ["To Do"], Done: ["Done"] },
					},
					sync: { conflictStrategy: "prompt" },
				});
				Object.assign(issue, {
					summary: "Rollout",
					description: READ,
					status: "Done",
				});
				jiraWrites.length = 0;

				const created = backlogCli(
					"task",
					"create",
					"Rollout",
					"-d",
					"Some text.",
					"--ac",
					CODE,
					"--ac",
					SECOND,
					"-s",
					"Done",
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
				);

				// Synced by the earlier version: its Jira snapshot holds the
				// criteria as it stored them, both under the synced hash, with no
				// reader recorded
				const store = new FrontmatterStore();
				store.addMapping(taskId, "PROJ-1");
				const backlogPayload = normalizeBacklogTask(
					await new BacklogClient().getTask(taskId),
				);
				const jiraPayload = normalizeJiraIssue(toJiraIssue("PROJ-1"));
				jiraPayload.acceptanceCriteria = [CODE, SECOND].map((text) => ({
					text: oldText(text),
					checked: false,
				}));
				const synced = computeHash(backlogPayload);
				store.setSnapshot(taskId, "backlog", synced, backlogPayload);
				store.setSnapshot(taskId, "jira", synced, jiraPayload);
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

			for (const strategy of [
				"prefer-jira",
				"prefer-backlog",
			] as ConflictStrategy[]) {
				it(`rebaselines it under ${strategy}, leaving the task file unchanged`, async () => {
					const before = taskFile();

					const dryRun = await sync({ all: true, strategy, dryRun: true });
					expect(dryRun.rebaselined).toEqual([taskId]);
					expect(dryRun.synced).toEqual([]);
					expect(dryRun.conflicts).toEqual([]);
					expect(dryRun.changes).toEqual([
						expect.objectContaining({
							taskId,
							action: "rebaseline",
							backlogFields: [],
							jiraFields: [],
						}),
					]);

					const result = await sync({ all: true, strategy });
					expect(result.rebaselined).toEqual([taskId]);
					expect(result.synced).toEqual([]);
					expect(taskFile()).toBe(before);
					expect(jiraWrites).toEqual([]);

					// Settled
					const again = await sync({ all: true, strategy });
					expect(again.rebaselined).toEqual([]);
					expect(again.synced).toEqual([]);
					expect(taskFile()).toBe(before);
				});
			}

			it("pull and pull --import rebaseline it, leaving the task file unchanged", async () => {
				const before = taskFile();

				const pulled = await pull({ taskIds: [taskId] });
				expect(pulled.rebaselined).toEqual([taskId]);
				expect(taskFile()).toBe(before);

				const imported = await pull({ import: true });
				expect(imported.imported).toEqual([]);
				expect(taskFile()).toBe(before);
				expect(await criteria()).toEqual([
					[CODE, true],
					[SECOND, true],
				]);
			});

			for (const strategy of [
				"prefer-jira",
				"prefer-backlog",
			] as ConflictStrategy[]) {
				it(`pushes a local edit under ${strategy}, not a conflict`, async () => {
					backlogCli("task", "edit", taskId, "-t", "Rollout, edited");

					const dryRun = await sync({ all: true, strategy, dryRun: true });
					expect(dryRun.changes).toEqual([
						expect.objectContaining({
							action: "push",
							backlogFields: ["title"],
							jiraFields: [],
						}),
					]);

					const result = await sync({ all: true, strategy });
					expect(result.conflicts).toEqual([]);
					expect(result.synced).toEqual([taskId]);
					expect(issue.summary).toBe("Rollout, edited");
					expect(await criteria()).toEqual([
						[CODE, true],
						[SECOND, true],
					]);
				});
			}

			it("takes a criterion added in Jira unticked, keeping every tick and text", async () => {
				issue.description = `${READ}\n- New one`;

				const dryRun = await sync({
					all: true,
					strategy: "prefer-jira",
					dryRun: true,
				});
				expect(dryRun.changes).toEqual([
					expect.objectContaining({
						action: "pull",
						jiraFields: ["description", "acceptanceCriteria"],
					}),
				]);

				const result = await sync({ all: true, strategy: "prefer-jira" });
				expect(result.synced).toEqual([taskId]);
				expect(await criteria()).toEqual([
					[CODE, true],
					[SECOND, true],
					["New one", false],
				]);
				expect(jiraWrites).toEqual([]);
			});

			it("drops a criterion removed in Jira, keeping the other's tick", async () => {
				issue.description = READ.replace(`\n- -${SECOND}-`, "");

				await sync({ all: true, strategy: "prefer-jira" });

				expect(await criteria()).toEqual([[CODE, true]]);
			});

			it("takes a criterion reworded in Jira, keeping every tick", async () => {
				issue.description = READ.replace(SECOND, "Second one, reworded");

				await sync({ all: true, strategy: "prefer-jira" });

				expect(await criteria()).toEqual([
					[CODE, true],
					["Second one, reworded", true],
				]);
			});

			for (const strategy of ["prefer-jira", "prompt"] as ConflictStrategy[]) {
				it(`keeps every tick when ${strategy} resolves a conflict`, async () => {
					backlogCli("task", "edit", taskId, "-t", "Rollout, edited");
					issue.description = READ.replace(SECOND, "Second one, reworded");

					const result = await sync({ all: true, strategy });

					expect(result.conflicts).toEqual([
						expect.objectContaining({ taskId }),
					]);
					expect(await criteria()).toEqual([
						[CODE, true],
						["Second one, reworded", true],
					]);
				});
			}

			it("push --force rewrites the whole Jira description from the task", async () => {
				const result = await push({ taskIds: [taskId], force: true });

				expect(result.pushed).toEqual([taskId]);
				expect(jiraWrites).toEqual([
					{
						key: "PROJ-1",
						description: `Some text.\n\nAcceptance Criteria:\n- [x] ${CODE}\n- [x] ${SECOND}`,
					},
				]);
				// Read back as before, and settled
				expect(issue.description).toBe(READ);
				const again = await sync({ all: true, strategy: "prefer-jira" });
				expect(again.synced).toEqual([]);
				expect(await criteria()).toEqual([
					[CODE, true],
					[SECOND, true],
				]);
			});
		},
	);
}
