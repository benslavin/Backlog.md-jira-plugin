import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
	getJsonErrorText,
	JiraClient,
	type JiraClientOptions,
	toJiraUserMatch,
} from "./jira.ts";
import { DEFAULT_MCP_ATLASSIAN_IMAGE } from "./mcp-image.ts";

describe("JiraClient", () => {
	describe("searchIssues", () => {
		it("should search issues with correct parameters", async () => {
			const client = new JiraClient();

			const mockResult = {
				issues: [
					{
						key: "PROJ-1",
						id: "10001",
						fields: {
							summary: "Test Issue",
							description: "Test description",
							status: { name: "To Do" },
							issuetype: { name: "Task" },
							assignee: { displayName: "Alice" },
							reporter: { displayName: "Bob" },
							priority: { name: "High" },
							labels: ["backend", "bug"],
							created: "2025-01-01T10:00:00.000Z",
							updated: "2025-01-02T15:30:00.000Z",
						},
					},
				],
				total: 1,
				startAt: 0,
				maxResults: 50,
			};

			const callMcpToolMock = mock(() => Promise.resolve(mockResult));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			const result = await client.searchIssues("project = PROJ", {
				maxResults: 10,
			});

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_search", {
				jql: "project = PROJ",
				start_at: 0,
				limit: 10,
			});

			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toMatchObject({
				key: "PROJ-1",
				summary: "Test Issue",
				status: "To Do",
				assignee: "Alice",
				priority: "High",
			});
		});
	});

	describe("getIssue", () => {
		it("should get issue with correct parameters", async () => {
			const client = new JiraClient();

			// Mock the MCP tool response - it returns fields at the top level, not nested
			const mockResult = {
				key: "PROJ-1",
				id: "10001",
				summary: "Test Issue",
				description: "Test description",
				status: { name: "To Do" },
				issue_type: { name: "Task" },
				created: "2025-01-01T10:00:00.000Z",
				updated: "2025-01-02T15:30:00.000Z",
			};

			const callMcpToolMock = mock(() => Promise.resolve(mockResult));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			const issue = await client.getIssue("PROJ-1");

			// The parent is always requested so parent links can be synced
			expect(callMcpToolMock).toHaveBeenCalledWith("jira_get_issue", {
				issue_key: "PROJ-1",
				fields: expect.stringMatching(/(^|,)parent(,|$)/),
			});

			expect(issue).toMatchObject({
				key: "PROJ-1",
				summary: "Test Issue",
				status: "To Do",
				parent: null,
			});
		});
	});

	describe("updateIssue", () => {
		it("should update issue with correct parameters", async () => {
			const client = new JiraClient();

			const callMcpToolMock = mock(() => Promise.resolve({}));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			await client.updateIssue("PROJ-1", {
				summary: "New Summary",
				description: "New description",
				assignee: "alice",
				priority: "High",
				labels: ["backend", "api"],
			});

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_update_issue", {
				issue_key: "PROJ-1",
				fields: JSON.stringify({
					summary: "New Summary",
					description: "New description",
					assignee: "alice",
					priority: { name: "High" },
					labels: ["backend", "api"],
				}),
			});
		});
	});

	describe("searchAssignableUsers", () => {
		// MCP Atlassian 0.24.10 answers through the real callMcpTool path, so a
		// fake MCP client returns the tool's text content
		function clientAnswering(text: string) {
			const client = new JiraClient();
			const callTool = mock(async () => ({
				content: [{ type: "text", text }],
			}));
			(client as unknown as { ensureConnected: unknown }).ensureConnected =
				mock(async () => ({ callTool }));
			return { client, callTool };
		}

		it("calls jira_search_assignable_users scoped to the project", async () => {
			const { client, callTool } = clientAnswering(
				JSON.stringify({ success: true, count: 0, users: [] }),
			);
			await client.searchAssignableUsers("jane", "PROJ");
			expect(callTool).toHaveBeenCalledWith({
				name: "jira_search_assignable_users",
				arguments: { query: "jane", project_key: "PROJ", limit: 20 },
			});
		});

		it("maps Cloud users to account IDs", async () => {
			const { client } = clientAnswering(
				JSON.stringify({
					success: true,
					count: 1,
					users: [
						{
							account_id: "557058:abc-123",
							display_name: "Jane Doe",
							name: "Jane Doe",
							email: "jane@example.com",
							avatar_url: null,
						},
					],
				}),
			);
			expect(await client.searchAssignableUsers("jane", "PROJ")).toEqual([
				{
					displayName: "Jane Doe",
					emailAddress: "jane@example.com",
					accountId: "557058:abc-123",
				},
			]);
		});

		it("maps Server/DC users to their username and key", async () => {
			const { client } = clientAnswering(
				JSON.stringify({
					success: true,
					count: 1,
					users: [
						{
							account_id: null,
							display_name: "John Smith",
							name: "jsmith",
							email: null,
							avatar_url: null,
							key: "JIRAUSER10100",
						},
					],
				}),
			);
			expect(await client.searchAssignableUsers("smith", "PROJ")).toEqual([
				{ displayName: "John Smith", name: "jsmith", key: "JIRAUSER10100" },
			]);
		});

		it("returns no users when nothing matches", async () => {
			const { client } = clientAnswering(
				JSON.stringify({ success: true, count: 0, users: [] }),
			);
			expect(await client.searchAssignableUsers("nobody", "PROJ")).toEqual([]);
		});

		it("throws the tool's error", async () => {
			const { client } = clientAnswering(
				JSON.stringify({
					success: false,
					error: "Authentication/Permission Error: 403 Forbidden",
					query: "jane",
				}),
			);
			await expect(
				client.searchAssignableUsers("jane", "NOPE"),
			).rejects.toThrow(
				"MCP tool jira_search_assignable_users failed: Authentication/Permission Error: 403 Forbidden",
			);
		});

		it("skips entries that name nobody", () => {
			expect(toJiraUserMatch(null)).toBeNull();
			expect(toJiraUserMatch({ display_name: "Unassigned" })).toBeNull();
		});
	});

	describe("setIssueParent", () => {
		// MCP Atlassian 0.24.10's refusal, as callMcpTool reports it
		const refusal = new Error(
			"MCP tool jira_update_issue failed with a server-side error.\nOriginal error: Error calling tool 'update_issue': Clearing an issue's parent with parent=None, parent='', or {\"parent\": null} is supported only on Jira Cloud. Jira Server/Data Center rejects this parent update format. To clear an Epic Link on Server/DC, update its custom field directly, for example {\"customfield_10014\": null}, using the field ID returned by jira_search_fields.",
		);

		function clientRefusingClear(epicLinkFieldId: string | null) {
			const client = new JiraClient();
			const internal = client as unknown as {
				callMcpTool: unknown;
				getEpicLinkFieldId: unknown;
			};
			internal.callMcpTool = mock(() => Promise.reject(refusal));
			internal.getEpicLinkFieldId = mock(async () => epicLinkFieldId);
			return client;
		}

		it("clears a parent through the parent field", async () => {
			const client = new JiraClient();
			const callMcpToolMock = mock(() => Promise.resolve({}));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;
			await client.setIssueParent("PROJ-2", null, "parent");
			expect(callMcpToolMock).toHaveBeenCalledWith("jira_update_issue", {
				issue_key: "PROJ-2",
				fields: JSON.stringify({ parent: null }),
			});
		});

		it("reports the Epic Link path when Server/DC refuses to clear the parent field", async () => {
			const withField = clientRefusingClear("customfield_10014");
			const error = await withField
				.setIssueParent("PROJ-2", null, "parent")
				.catch((e: Error) => e);
			expect(String(error)).toContain(
				"Jira Server/Data Center cannot clear PROJ-2's parent through the parent field",
			);
			expect(String(error)).toContain(
				"Clear the Epic Link (customfield_10014)",
			);
			expect(String(error)).not.toContain("Error calling tool");

			const withoutField = clientRefusingClear(null);
			await expect(
				withoutField.setIssueParent("PROJ-2", null, "parent"),
			).rejects.toThrow("Set jira.epicLinkField");
		});

		it("passes other parent errors through", async () => {
			const client = clientRefusingClear(null);
			await expect(
				client.setIssueParent("PROJ-2", "PROJ-1", "parent"),
			).rejects.toBe(refusal);
		});
	});

	describe("getTransitions", () => {
		it("should get transitions with correct parameters", async () => {
			const client = new JiraClient();

			const mockResult = {
				transitions: [
					{
						id: "11",
						name: "To Do",
						to: {
							id: "1",
							name: "To Do",
						},
					},
					{
						id: "21",
						name: "In Progress",
						to: {
							id: "2",
							name: "In Progress",
						},
					},
				],
			};

			const callMcpToolMock = mock(() => Promise.resolve(mockResult));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			const transitions = await client.getTransitions("PROJ-1");

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_get_transitions", {
				issue_key: "PROJ-1",
			});

			expect(transitions).toHaveLength(2);
			expect(transitions[0]).toMatchObject({
				id: "11",
				name: "To Do",
			});
		});
	});

	describe("searchAllIssues", () => {
		const issues = (from: number, count: number) =>
			Array.from({ length: count }, (_, i) => ({
				key: `CR2-${from + i}`,
				id: String(from + i),
				fields: { summary: "x", status: { name: "To Do" } },
			}));
		function clientWith(tool: (input: Record<string, unknown>) => unknown) {
			const client = new JiraClient();
			const calls: Array<Record<string, unknown>> = [];
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async (_name: string, input: Record<string, unknown>) => {
					calls.push(input);
					return tool(input);
				},
			);
			return { client, calls };
		}

		it("follows page tokens on Jira Cloud (no total)", async () => {
			const { client, calls } = clientWith((input) =>
				input.page_token === "p2"
					? { issues: issues(51, 22), total: -1 }
					: { issues: issues(1, 50), total: -1, next_page_token: "p2" },
			);

			const result = await client.searchAllIssues("project = CR2");

			expect(result.issues).toHaveLength(72);
			expect(result.truncated).toBe(false);
			expect(calls.map((c) => c.page_token)).toEqual([undefined, "p2"]);
		});

		it("pages by offset on Server/Data Center", async () => {
			const { client, calls } = clientWith((input) => {
				const start = input.start_at as number;
				return {
					issues: issues(start + 1, Math.min(50, 72 - start)),
					total: 72,
					start_at: start,
				};
			});

			const result = await client.searchAllIssues("project = CR2");

			expect(result.issues.map((i) => i.key).at(-1)).toBe("CR2-72");
			expect(calls.map((c) => c.start_at)).toEqual([0, 50]);
		});

		it("stops when the server ignores the offset", async () => {
			const { client, calls } = clientWith(() => ({
				issues: issues(1, 50),
				total: -1,
			}));

			const result = await client.searchAllIssues("project = CR2");

			expect(result.issues).toHaveLength(50);
			expect(calls).toHaveLength(2);
		});

		it("reports truncation at the limit", async () => {
			const { client } = clientWith((input) => ({
				issues: issues((input.start_at as number) + 1, 50),
				total: 500,
			}));

			const result = await client.searchAllIssues("project = CR2", {
				limit: 60,
			});

			expect(result.issues).toHaveLength(60);
			expect(result.truncated).toBe(true);
		});

		it("is not truncated when the last page fills the limit exactly", async () => {
			const { client } = clientWith((input) => ({
				issues: issues((input.start_at as number) + 1, 50),
				total: 100,
			}));

			const result = await client.searchAllIssues("project = CR2", {
				limit: 100,
			});

			expect(result.issues).toHaveLength(100);
			expect(result.truncated).toBe(false);
		});
	});

	describe("getAllProjects", () => {
		it("accepts the plain array MCP Atlassian returns", async () => {
			const client = new JiraClient();
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async () => [{ key: "WEB", name: "Website", id: 10001 }],
			);
			expect(await client.getAllProjects()).toEqual([
				{ key: "WEB", name: "Website", id: "10001" },
			]);
		});

		it("accepts a projects wrapper", async () => {
			const client = new JiraClient();
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async () => ({ projects: [{ key: "API", name: "Backend", id: "2" }] }),
			);
			expect(await client.getAllProjects()).toEqual([
				{ key: "API", name: "Backend", id: "2" },
			]);
		});
	});

	describe("getTransitions to_status", () => {
		it("uses the to_status name MCP Atlassian returns", async () => {
			const client = new JiraClient();
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async () => [{ id: "31", name: "Finish", to_status: "Done" }],
			);

			const [transition] = await client.getTransitions("PROJ-1");

			expect(transition.to).toEqual({ id: "", name: "Done" });
		});
	});

	describe("checkConnection", () => {
		const names = [
			"JIRA_URL",
			"JIRA_EMAIL",
			"JIRA_USERNAME",
			"JIRA_API_TOKEN",
			"JIRA_PERSONAL_TOKEN",
		];
		let saved: Record<string, string | undefined>;
		beforeEach(() => {
			saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
			for (const n of names) delete process.env[n];
		});
		afterEach(() => {
			for (const [n, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[n];
				else process.env[n] = v;
			}
		});

		it("returns the underlying error message", async () => {
			const client = new JiraClient({ silentMode: true });
			const result = await client.checkConnection();
			expect(result).toEqual({
				ok: false,
				error: "Missing JIRA_URL environment variable.",
			});
		});

		it("returns tool errors and closes the connection", async () => {
			const client = new JiraClient({ silentMode: true });
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async () => {
					throw new Error("MCP tool jira_search_fields failed: 401");
				},
			);
			const close = mock(async () => {});
			client.close = close;

			expect(await client.checkConnection()).toEqual({
				ok: false,
				error: "MCP tool jira_search_fields failed: 401",
			});
			expect(await client.test()).toBe(false);
			expect(close).toHaveBeenCalledTimes(2);
		});

		it("succeeds when Jira lists fields", async () => {
			const client = new JiraClient({ silentMode: true });
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async () => [{ id: "summary", name: "Summary" }],
			);
			expect(await client.checkConnection()).toEqual({ ok: true });
		});

		it("treats an empty field list as a failure and reports the search error", async () => {
			const client = new JiraClient({ silentMode: true });
			const callMcpTool = mock(async (tool: string) => {
				if (tool === "jira_search_fields") return [];
				throw new Error("Error searching issues: Name does not resolve");
			});
			(client as unknown as { callMcpTool: unknown }).callMcpTool = callMcpTool;

			expect(await client.checkConnection()).toEqual({
				ok: false,
				error: "Error searching issues: Name does not resolve",
			});
			expect(callMcpTool.mock.calls[1][0]).toBe("jira_search");
		});

		it("fails when Jira lists no fields even if the search succeeds", async () => {
			const client = new JiraClient({ silentMode: true });
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(
				async (tool: string) =>
					tool === "jira_search_fields" ? { fields: [] } : { issues: [] },
			);
			const result = await client.checkConnection();
			expect(result.ok).toBe(false);
			expect(result.error).toContain("Jira returned no fields");
		});
	});

	describe("transitionIssue", () => {
		it("should transition issue with correct parameters", async () => {
			const client = new JiraClient();

			const callMcpToolMock = mock(() => Promise.resolve({}));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			await client.transitionIssue("PROJ-1", "21", {
				comment: "Moving to In Progress",
			});

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_transition_issue", {
				issue_key: "PROJ-1",
				transition_id: "21",
				comment: "Moving to In Progress",
			});
		});
	});

	describe("createIssue", () => {
		it("should create issue with correct parameters", async () => {
			const client = new JiraClient();

			const mockResult = {
				key: "PROJ-2",
				id: "10002",
				fields: {
					summary: "New Issue",
					description: "New description",
					status: { name: "To Do" },
					issuetype: { name: "Task" },
					created: "2025-01-03T10:00:00.000Z",
					updated: "2025-01-03T10:00:00.000Z",
				},
			};

			const callMcpToolMock = mock(() => Promise.resolve(mockResult));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			const issue = await client.createIssue("PROJ", "Task", "New Issue", {
				description: "New description",
				assignee: "alice",
				priority: "High",
				labels: ["backend"],
			});

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_create_issue", {
				project_key: "PROJ",
				issue_type: "Task",
				summary: "New Issue",
				description: "New description",
				assignee: "alice",
				additional_fields: JSON.stringify({
					priority: { name: "High" },
					labels: ["backend"],
				}),
			});

			expect(issue).toMatchObject({
				key: "PROJ-2",
				summary: "New Issue",
				status: "To Do",
			});
		});

		it("unwraps MCP Atlassian's { message, issue } response", async () => {
			const client = new JiraClient();
			const mockResult = {
				message: "Issue created successfully",
				issue: {
					id: "13330",
					key: "CR2-83",
					summary: "Created summary",
					description: "Created description",
					status: { name: "To Do", category: "To Do", color: "blue-gray" },
					issue_type: { name: "Task" },
					priority: { name: "High" },
					parent: { id: "13257", key: "CR2-10", fields: {} },
					created: "2026-10-01 11:58:40 UTC",
					updated: "2026-10-01 11:58:40 UTC",
				},
			};
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(() =>
				Promise.resolve(mockResult),
			);

			const issue = await client.createIssue("CR2", "Task", "Input summary");

			expect(issue).toMatchObject({
				key: "CR2-83",
				id: "13330",
				summary: "Created summary",
				description: "Created description",
				status: "To Do",
				issueType: "Task",
				created: "2026-10-01 11:58:40 UTC",
				updated: "2026-10-01 11:58:40 UTC",
			});
			expect(issue.fields).toEqual(mockResult.issue);
		});

		it("rejects a wrapped response without key and id", async () => {
			const client = new JiraClient();
			(client as unknown as { callMcpTool: unknown }).callMcpTool = mock(() =>
				Promise.resolve({ message: "Issue created successfully", issue: {} }),
			);

			await expect(
				client.createIssue("CR2", "Task", "Input summary"),
			).rejects.toThrow("missing required fields (key, id)");
		});
	});

	describe("shared connection", () => {
		it("starts one MCP server for concurrent calls", async () => {
			const client = new JiraClient();
			const fakeClient = {
				callTool: mock(() =>
					Promise.resolve({ content: [{ type: "text", text: "{}" }] }),
				),
				close: mock(() => Promise.resolve()),
			};
			const connect = mock(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				(client as unknown as { client: unknown }).client = fakeClient;
				return fakeClient;
			});
			(client as unknown as { connect: unknown }).connect = connect;
			const ensureConnected = () =>
				(
					client as unknown as { ensureConnected: () => Promise<unknown> }
				).ensureConnected();

			const clients = await Promise.all([
				ensureConnected(),
				ensureConnected(),
				ensureConnected(),
			]);

			expect(connect).toHaveBeenCalledTimes(1);
			expect(new Set(clients).size).toBe(1);
			await ensureConnected();
			expect(connect).toHaveBeenCalledTimes(1);

			await client.close();
			expect(fakeClient.close).toHaveBeenCalledTimes(1);
		});

		it("retries the connection after a failed start", async () => {
			const client = new JiraClient();
			const connect = mock(() => Promise.reject(new Error("timed out")));
			(client as unknown as { connect: unknown }).connect = connect;
			const ensureConnected = () =>
				(
					client as unknown as { ensureConnected: () => Promise<unknown> }
				).ensureConnected();

			await expect(ensureConnected()).rejects.toThrow("timed out");
			await expect(ensureConnected()).rejects.toThrow("timed out");
			expect(connect).toHaveBeenCalledTimes(2);
		});
	});

	describe("JSON string arguments", () => {
		it("sends create-issue priority, labels and parent as one JSON string", async () => {
			const client = new JiraClient();
			const callMcpToolMock = mock(() =>
				Promise.resolve({
					key: "PROJ-3",
					id: "10003",
					fields: { summary: "Child", status: { name: "To Do" } },
				}),
			);
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			await client.createIssue("PROJ", "Subtask", "Child", {
				priority: "High",
				labels: ["api"],
				fields: { parent: "PROJ-1" },
			});

			const input = (
				callMcpToolMock.mock.calls[0] as unknown as [
					string,
					Record<string, unknown>,
				]
			)[1];
			expect(typeof input.additional_fields).toBe("string");
			expect(JSON.parse(input.additional_fields as string)).toEqual({
				priority: { name: "High" },
				labels: ["api"],
				parent: "PROJ-1",
			});
		});

		it("omits additional_fields when there are none", async () => {
			const client = new JiraClient();
			const callMcpToolMock = mock(() =>
				Promise.resolve({ key: "PROJ-4", id: "10004", fields: {} }),
			);
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			await client.createIssue("PROJ", "Task", "Plain");

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_create_issue", {
				project_key: "PROJ",
				issue_type: "Task",
				summary: "Plain",
			});
		});

		it("sends transition fields as a JSON string", async () => {
			const client = new JiraClient();
			const callMcpToolMock = mock(() => Promise.resolve({}));
			(client as unknown as { callMcpTool: unknown }).callMcpTool =
				callMcpToolMock;

			await client.transitionIssue("PROJ-1", "31", {
				fields: { resolution: { name: "Done" } },
			});

			expect(callMcpToolMock).toHaveBeenCalledWith("jira_transition_issue", {
				issue_key: "PROJ-1",
				transition_id: "31",
				fields: JSON.stringify({ resolution: { name: "Done" } }),
			});
		});
	});

	describe("External MCP Server Configuration", () => {
		let originalEnv: Record<string, string | undefined>;

		beforeEach(() => {
			// Save original environment
			originalEnv = {
				JIRA_URL: process.env.JIRA_URL,
				JIRA_USERNAME: process.env.JIRA_USERNAME,
				JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
				JIRA_EMAIL: process.env.JIRA_EMAIL,
				JIRA_PERSONAL_TOKEN: process.env.JIRA_PERSONAL_TOKEN,
			};

			// Set test environment
			process.env.JIRA_URL = "https://test.atlassian.net";
			process.env.JIRA_USERNAME = "test@example.com";
			process.env.JIRA_API_TOKEN = "test-token";
		});

		afterEach(() => {
			// Restore original environment
			for (const [key, value] of Object.entries(originalEnv)) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		});

		it("should create client with default Docker configuration", () => {
			const client = new JiraClient();
			expect(client).toBeDefined();
			// Access private fields for testing
			const clientInternal = client as unknown as {
				useExternalServer: boolean;
				dockerImage: string;
				fallbackToDocker: boolean;
			};
			expect(clientInternal.useExternalServer).toBe(false);
			expect(clientInternal.dockerImage).toBe(DEFAULT_MCP_ATLASSIAN_IMAGE);
			expect(clientInternal.dockerImage).toBe(
				"ghcr.io/sooperset/mcp-atlassian:0.24.10@sha256:e8e3f1be949fca69f41727fda254fe6ec62ff0793987b0a31af93be00a255e23",
			);
			expect(clientInternal.fallbackToDocker).toBe(true);
		});

		it("runs an overridden Docker image", () => {
			const client = new JiraClient({
				dockerImage: "ghcr.io/sooperset/mcp-atlassian:0.23.1",
			});
			expect((client as unknown as { dockerImage: string }).dockerImage).toBe(
				"ghcr.io/sooperset/mcp-atlassian:0.23.1",
			);
		});

		it("should create client with external server configuration", () => {
			const options: JiraClientOptions = {
				useExternalServer: true,
				serverCommand: "mcp-atlassian-server",
				serverArgs: ["--debug"],
				fallbackToDocker: false,
			};
			const client = new JiraClient(options);
			expect(client).toBeDefined();

			// Access private fields for testing
			const clientInternal = client as unknown as {
				useExternalServer: boolean;
				serverCommand: string;
				serverArgs: string[];
				fallbackToDocker: boolean;
			};
			expect(clientInternal.useExternalServer).toBe(true);
			expect(clientInternal.serverCommand).toBe("mcp-atlassian-server");
			expect(clientInternal.serverArgs).toEqual(["--debug"]);
			expect(clientInternal.fallbackToDocker).toBe(false);
		});

		it("should validate credentials correctly", () => {
			const client = new JiraClient();

			// Access private method for testing
			const clientInternal = client as unknown as {
				validateAndPrepareCredentials(): Record<string, string>;
			};

			const envVars = clientInternal.validateAndPrepareCredentials();
			expect(envVars.JIRA_URL).toBe("https://test.atlassian.net");
			expect(envVars.JIRA_USERNAME).toBe("test@example.com");
			expect(envVars.JIRA_API_TOKEN).toBe("test-token");
		});

		it("should throw error for missing JIRA_URL", () => {
			delete process.env.JIRA_URL;
			const client = new JiraClient();

			const clientInternal = client as unknown as {
				validateAndPrepareCredentials(): Record<string, string>;
			};

			expect(() => clientInternal.validateAndPrepareCredentials()).toThrow(
				"Missing JIRA_URL environment variable.",
			);
		});

		it("should throw error for missing authentication credentials", () => {
			delete process.env.JIRA_USERNAME;
			delete process.env.JIRA_API_TOKEN;
			delete process.env.JIRA_EMAIL;
			delete process.env.JIRA_PERSONAL_TOKEN;
			const client = new JiraClient();

			const clientInternal = client as unknown as {
				validateAndPrepareCredentials(): Record<string, string>;
			};

			expect(() => clientInternal.validateAndPrepareCredentials()).toThrow(
				"Missing required Jira credentials",
			);
		});
	});
});

describe("getJsonErrorText", () => {
	it("treats regular results as success even if values mention errors", () => {
		expect(
			getJsonErrorText({ key: "PROJ-1", summary: "Fix error handling" }),
		).toBeNull();
		expect(getJsonErrorText([{ error: "not a top-level error" }])).toBeNull();
	});

	it("extracts Jira and MCP error payloads", () => {
		expect(getJsonErrorText({ error: "Issue not found" })).toBe(
			"Issue not found",
		);
		expect(
			getJsonErrorText({
				errorMessages: [],
				errors: { customfield_10016: "Field cannot be set" },
			}),
		).toBe("customfield_10016: Field cannot be set");
	});
});
