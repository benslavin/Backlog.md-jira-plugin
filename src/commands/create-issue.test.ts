import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import { join } from "node:path";
import { cleanupDir, uniqueTestDir, writeJson } from "../../test/helpers/fs.ts";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraClient, JiraIssue } from "../integrations/jira.ts";
import { createIssue } from "./create-issue.ts";

let testDir: string;
let configDir: string;
let originalCwd: string;

// Mock the dependencies
const mockBacklogClient = {
	getTask: mock(async (taskId: string): Promise<BacklogTask> => {
		if (taskId === "task-999") {
			throw new Error("Task not found");
		}
		return {
			id: taskId,
			title: "Test Task",
			status: "To Do",
			description: "Test description",
			assignee: "@testuser",
			labels: ["test", "feature"],
			priority: "High",
			acceptanceCriteria: [
				{ index: 1, text: "First criterion", checked: false },
				{ index: 2, text: "Second criterion", checked: true },
			],
		};
	}),
};

const mockJiraClient = {
	createIssue: mock(
		async (
			projectKey: string,
			issueType: string,
			summary: string,
			options?: Parameters<JiraClient["createIssue"]>[3],
		): Promise<JiraIssue> => {
			return {
				key: "TEST-123",
				id: "12345",
				summary,
				description: options?.description as string,
				status: "To Do",
				issueType,
				created: new Date().toISOString(),
				updated: new Date().toISOString(),
			};
		},
	),
	getIssue: mock(async (issueKey: string): Promise<JiraIssue> => {
		const issueType = {
			"TEST-1": "Epic",
			"TEST-100": "Story",
			"TEST-5": "Sub-task",
		}[issueKey];
		if (!issueType) throw new Error(`Issue ${issueKey} does not exist`);
		return {
			key: issueKey,
			id: issueKey,
			summary: issueKey,
			status: "To Do",
			issueType,
			created: "",
			updated: "",
			parent: null,
		};
	}),
	getEpicLinkFieldId: mock(async (): Promise<string | null> => null),
	close: mock(async () => {}),
};

// Mock the modules at file scope
mock.module("../integrations/backlog.ts", () => ({
	BacklogClient: mock(() => mockBacklogClient),
}));

mock.module("../integrations/jira.ts", () => ({
	JiraClient: mock(() => mockJiraClient),
}));

mock.module("../utils/jira-config.ts", () => ({
	getJiraClientOptions: mock(() => ({})),
}));

// Helper to create a real task file
function createTaskFile(taskId: string, title: string, jiraKey?: string): void {
	const { mkdirSync, writeFileSync } = require("node:fs");
	const tasksDir = join(testDir, "backlog", "tasks");
	mkdirSync(tasksDir, { recursive: true });

	const frontmatter: string[] = [
		`id: ${taskId}`,
		`title: ${title}`,
		"status: To Do",
		"created: 2025-01-01",
		"updated: 2025-01-01",
	];

	if (jiraKey) {
		frontmatter.push(`jira_key: ${jiraKey}`);
	}

	const content = `---\n${frontmatter.join("\n")}\n---\n\n## Description\n\nTest task\n`;
	const filePath = join(tasksDir, `${taskId} - ${title}.md`);
	writeFileSync(filePath, content, "utf-8");
}

describe("createIssue", () => {
	beforeEach(() => {
		// Save original working directory
		originalCwd = process.cwd();

		// Create unique test directory and config
		testDir = uniqueTestDir("create-issue-test");
		configDir = join(testDir, ".backlog-jira");

		// Change to test directory so FrontmatterStore can find task files
		process.chdir(testDir);

		// Create real config file
		const configPath = join(configDir, "config.json");
		writeJson(configPath, {
			jira: {
				projectKey: "TEST",
				issueType: "Task",
			},
		});

		// Create real task files for testing
		createTaskFile("task-123", "Test Task");
		createTaskFile("task-mapped", "Mapped Task", "TEST-100");

		// Reset all mocks before each test
		mockBacklogClient.getTask.mockClear();
		mockJiraClient.createIssue.mockClear();
		mockJiraClient.getIssue.mockClear();
		mockJiraClient.close.mockClear();
	});

	afterEach(() => {
		// Restore original working directory
		process.chdir(originalCwd);

		// Cleanup test directory
		cleanupDir(testDir);
	});

	it("should create a Jira issue for an unmapped task", async () => {
		const result = await createIssue({
			taskId: "task-123",
			configDir,
		});

		expect(result.success).toBe(true);
		expect(result.jiraKey).toBe("TEST-123");
		expect(result.taskId).toBe("task-123");

		// Verify Backlog client was called
		expect(mockBacklogClient.getTask).toHaveBeenCalledWith("task-123");

		// Verify Jira client was called
		expect(mockJiraClient.createIssue).toHaveBeenCalled();
		const createCall = mockJiraClient.createIssue.mock.calls[0];
		expect(createCall[0]).toBe("TEST"); // projectKey
		expect(createCall[1]).toBe("Task"); // issueType
		expect(createCall[2]).toBe("Test Task"); // summary

		// Verify storage operations by checking task file
		const {
			getJiraMetadata,
			getTaskFilePath,
		} = require("../utils/frontmatter.ts");
		const taskPath = getTaskFilePath("task-123");
		const metadata = getJiraMetadata(taskPath);
		expect(metadata.jiraKey).toBe("TEST-123");

		// Verify cleanup
		expect(mockJiraClient.close).toHaveBeenCalled();
	});

	it("should return error if task does not exist", async () => {
		const result = await createIssue({
			taskId: "task-999",
			configDir,
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain("not found");
		expect(result.jiraKey).toBeUndefined();

		// Should not create Jira issue
		expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
	});

	it("resolves the Jira key of a linked issue to its task", async () => {
		createTaskFile("task-200", "Linked Task", "TEST-200");
		const result = await createIssue({ taskId: "TEST-200", configDir });

		expect(result.success).toBe(false);
		expect(result.taskId).toBe("task-200");
		expect(result.error).toBe(
			"Task task-200 is already mapped to Jira issue TEST-200",
		);
		expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
	});

	it("reports a Jira key linked to no task", async () => {
		const result = await createIssue({ taskId: "TEST-999", configDir });

		expect(result.success).toBe(false);
		expect(result.error).toContain("not linked to any Backlog task");
		expect(mockBacklogClient.getTask).not.toHaveBeenCalled();
	});

	it("should return error if task is already mapped", async () => {
		const result = await createIssue({
			taskId: "task-mapped",
			configDir,
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain("already mapped");
		expect(result.error).toContain("TEST-100");

		// Should not create Jira issue
		expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
	});

	it("should support dry-run mode", async () => {
		const result = await createIssue({
			taskId: "task-123",
			dryRun: true,
			configDir,
		});

		expect(result.success).toBe(true);
		expect(result.jiraKey).toBeUndefined();

		// Should not create Jira issue in dry-run
		expect(mockJiraClient.createIssue).not.toHaveBeenCalled();

		// Verify no mapping was created in dry-run
		const {
			getJiraMetadata,
			getTaskFilePath,
		} = require("../utils/frontmatter.ts");
		const taskPath = getTaskFilePath("task-123");
		const metadata = getJiraMetadata(taskPath);
		expect(metadata.jiraKey).toBeUndefined();
	});

	it("should support custom issue type", async () => {
		const result = await createIssue({
			taskId: "task-123",
			issueType: "Bug",
			configDir,
		});

		expect(result.success).toBe(true);

		// Verify custom issue type was used
		const createCall = mockJiraClient.createIssue.mock.calls[0];
		expect(createCall[1]).toBe("Bug");
	});

	it("should merge description with acceptance criteria", async () => {
		await createIssue({
			taskId: "task-123",
			configDir,
		});

		// Verify description includes AC
		const createCall = mockJiraClient.createIssue.mock.calls[0];
		const options = createCall[3];
		expect(options?.description).toContain("Test description");
		expect(options?.description).toContain("Acceptance Criteria");
		expect(options?.description).toContain("First criterion");
		expect(options?.description).toContain("Second criterion");
	});

	it("should map priority correctly", async () => {
		await createIssue({
			taskId: "task-123",
			configDir,
		});

		// Verify priority was mapped
		const createCall = mockJiraClient.createIssue.mock.calls[0];
		const options = createCall[3];
		expect(options?.priority).toBe("High");
	});

	it("should handle assignee correctly", async () => {
		await createIssue({
			taskId: "task-123",
			configDir,
		});

		// Verify assignee was extracted (@ prefix removed)
		const createCall = mockJiraClient.createIssue.mock.calls[0];
		const options = createCall[3];
		expect(options?.assignee).toBe("testuser");
	});

	it("sends the mapped Jira user for a mapped assignee", async () => {
		writeJson(join(configDir, "config.json"), {
			jira: { projectKey: "TEST", issueType: "Task" },
			backlog: { assigneeMapping: { testuser: "jane@example.com" } },
		});
		const result = await createIssue({ taskId: "task-123", configDir });
		expect(result.success).toBe(true);
		expect(mockJiraClient.createIssue.mock.calls[0][3]?.assignee).toBe(
			"jane@example.com",
		);
	});

	it("creates the issue unassigned when Jira cannot resolve the assignee", async () => {
		mockJiraClient.createIssue.mockImplementationOnce(async () => {
			throw new Error(
				"MCP tool jira_create_issue failed with a server-side error.\nOriginal error: Error calling tool 'create_issue': Could not resolve assignee: No user found matching 'testuser'",
			);
		});
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const result = await createIssue({ taskId: "task-123", configDir });

			expect(result.success).toBe(true);
			expect(result.jiraKey).toBe("TEST-123");
			const calls = mockJiraClient.createIssue.mock.calls;
			expect(calls).toHaveLength(2);
			expect(calls[0][3]?.assignee).toBe("testuser");
			expect(calls[1][3]?.assignee).toBeUndefined();
			expect(calls[1][3]?.labels).toEqual(["test", "feature"]);
			const warning = warn.mock.calls.map((c) => String(c[0])).join("\n");
			expect(warning).toContain('could not resolve the assignee "testuser"');
			expect(warning).toContain("TEST-123 was created unassigned");

			// The Jira snapshot records the issue as unassigned, so the next
			// pull does not clear the task's assignee
			const { FrontmatterStore } = require("../state/store.ts");
			const snapshots = new FrontmatterStore().getSnapshots("task-123");
			expect(snapshots.jira.hash).not.toBe(snapshots.backlog.hash);
			expect(JSON.parse(snapshots.backlog.payload).assignee).toBe("@testuser");
		} finally {
			warn.mockRestore();
		}
	});

	it("does not retry a create that failed for another reason", async () => {
		mockJiraClient.createIssue.mockImplementationOnce(async () => {
			throw new Error(
				"MCP tool jira_create_issue failed: Field 'x' is invalid",
			);
		});
		const result = await createIssue({ taskId: "task-123", configDir });
		expect(result.success).toBe(false);
		expect(mockJiraClient.createIssue).toHaveBeenCalledTimes(1);
	});

	it("should pass labels to Jira", async () => {
		await createIssue({
			taskId: "task-123",
			configDir,
		});

		// Verify labels were passed
		const createCall = mockJiraClient.createIssue.mock.calls[0];
		const options = createCall[3];
		expect(options?.labels).toEqual(["test", "feature"]);
	});

	describe("field mappings", () => {
		function configureMappings(fieldMappings: unknown[]): void {
			writeJson(join(configDir, "config.json"), {
				jira: { projectKey: "TEST", issueType: "Task" },
				fieldMappings,
			});
		}

		function addFrontmatter(taskId: string, lines: string[]): void {
			const { readFileSync, writeFileSync } = require("node:fs");
			const { getTaskFilePath } = require("../utils/frontmatter.ts");
			const path = getTaskFilePath(taskId);
			const content = readFileSync(path, "utf-8") as string;
			writeFileSync(
				path,
				content.replace("---\n", `---\n${lines.join("\n")}\n`),
				"utf-8",
			);
		}

		it("includes push/both mapped values when creating the issue", async () => {
			configureMappings([
				{
					backlog: "frontmatter:story_points",
					jira: "customfield_10016",
					type: "number",
					direction: "both",
				},
				{
					backlog: "frontmatter:team",
					jira: "customfield_10020",
					type: "option",
					direction: "push",
					valueMap: { "Platform Team": "platform" },
				},
				{
					backlog: "frontmatter:sprint",
					jira: "customfield_10030",
					type: "string",
					direction: "pull",
				},
			]);
			addFrontmatter("task-123", [
				"story_points: 5",
				"team: platform",
				"sprint: S1",
			]);

			const result = await createIssue({ taskId: "task-123", configDir });

			expect(result.success).toBe(true);
			const options = mockJiraClient.createIssue.mock.calls[0][3];
			// pull-only mappings are never written to Jira
			expect(options?.fields).toEqual({
				customfield_10016: 5,
				customfield_10020: { value: "Platform Team" },
			});
		});

		it("sends priority through the mapping instead of the built-in field", async () => {
			configureMappings([
				{
					backlog: "priority",
					jira: "customfield_10050",
					type: "option",
					direction: "both",
					valueMap: { P1: "high" },
				},
			]);
			addFrontmatter("task-123", ["priority: high"]);

			await createIssue({ taskId: "task-123", configDir });

			const options = mockJiraClient.createIssue.mock.calls[0][3];
			expect(options?.priority).toBeUndefined();
			expect(options?.fields).toEqual({ customfield_10050: { value: "P1" } });
		});

		it("reports an invalid mapping configuration", async () => {
			configureMappings([{ backlog: "frontmatter:id", jira: "x", type: "?" }]);

			const result = await createIssue({ taskId: "task-123", configDir });

			expect(result.success).toBe(false);
			expect(result.error).toContain("Invalid fieldMappings");
			expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
		});
	});

	describe("parents (--parent and the task's parent)", () => {
		it("creates a subtask under the Jira issue given by key", async () => {
			const result = await createIssue({
				taskId: "task-123",
				parent: "TEST-100",
				configDir,
			});

			expect(result).toMatchObject({
				success: true,
				issueType: "Subtask",
				parentKey: "TEST-100",
			});
			const [, issueType, , options] = mockJiraClient.createIssue.mock.calls[0];
			expect(issueType).toBe("Subtask");
			expect(options?.fields).toEqual({ parent: "TEST-100" });
			// The parent was looked up before anything was created
			expect(mockJiraClient.getIssue).toHaveBeenCalledWith("TEST-100");
		});

		it("creates a standard issue of the configured type under an epic", async () => {
			const result = await createIssue({
				taskId: "task-123",
				parent: "TEST-1",
				configDir,
			});

			expect(result).toMatchObject({ success: true, issueType: "Task" });
			const options = mockJiraClient.createIssue.mock.calls[0][3];
			expect(options?.fields).toEqual({ parent: "TEST-1" });
		});

		it("makes the task a subtask of the task linked to the parent", async () => {
			createTaskFile("task-200", "Parent Task", "TEST-100");
			await createIssue({
				taskId: "task-123",
				parent: "task-200",
				configDir,
			});

			const { readTaskParents } = require("../utils/task-parents.ts");
			expect(readTaskParents().get("task-123")).toBe("task-200");
			const options = mockJiraClient.createIssue.mock.calls[0][3];
			expect(options?.fields).toEqual({ parent: "TEST-100" });
		});

		it("uses the issue linked to the task's own parent", async () => {
			createTaskFile("task-200", "Parent Task", "TEST-100");
			const { setTaskParent } = require("../utils/task-parents.ts");
			setTaskParent("task-123", "task-200");
			mockBacklogClient.getTask.mockImplementationOnce(async (id: string) => ({
				id,
				title: "Test Task",
				status: "To Do",
				parent: "task-200",
			}));

			const result = await createIssue({ taskId: "task-123", configDir });

			expect(result).toMatchObject({
				success: true,
				issueType: "Subtask",
				parentKey: "TEST-100",
			});
		});

		it("refuses a parent that does not exist in Jira, creating nothing", async () => {
			const result = await createIssue({
				taskId: "task-123",
				parent: "TEST-404",
				configDir,
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain("TEST-404 could not be fetched");
			expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
		});

		it("refuses a subtask as parent", async () => {
			const result = await createIssue({
				taskId: "task-123",
				parent: "TEST-5",
				configDir,
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain("cannot nest issues under a subtask");
			expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
		});

		it("refuses a parent task that is not linked to Jira", async () => {
			createTaskFile("task-7", "Unlinked Parent");
			const result = await createIssue({
				taskId: "task-123",
				parent: "task-7",
				configDir,
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain("backlog-jira create-issue TASK-7");
			expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
		});

		it("shows the parent in a dry run", async () => {
			const result = await createIssue({
				taskId: "task-123",
				parent: "TEST-100",
				dryRun: true,
				configDir,
			});

			expect(result).toMatchObject({
				success: true,
				issueType: "Subtask",
				parentKey: "TEST-100",
			});
			expect(mockJiraClient.createIssue).not.toHaveBeenCalled();
		});
	});
});
