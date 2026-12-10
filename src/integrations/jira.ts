import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	DEFAULT_ISSUE_FIELDS,
	getIssueFieldsParam,
	getJiraFieldValue,
	loadFieldMappings,
} from "../utils/field-mapping.ts";
import { loadHierarchyConfig } from "../utils/hierarchy-config.ts";
import { logger } from "../utils/logger.ts";
import { loadSprintPayloadSource } from "../utils/sprint-payload.ts";
import {
	findEpicLinkFieldId,
	isJiraCloudUrl,
	type JiraParentRef,
	type ParentLinkVia,
	parseIssueParent,
} from "./jira-hierarchy.ts";
import {
	findSprintFieldId,
	type JiraBoard,
	type JiraSprint,
	type JiraSprintState,
	parseBoard,
	parseSprint,
	parseSprintFieldValue,
} from "./jira-sprints.ts";
import { DEFAULT_MCP_ATLASSIAN_IMAGE } from "./mcp-image.ts";

export interface JiraIssue {
	key: string;
	id: string;
	summary: string;
	description?: string;
	status: string;
	issueType: string;
	assignee?: string;
	reporter?: string;
	priority?: string;
	labels?: string[];
	created: string;
	updated: string;
	fields?: Record<string, unknown>;
	/**
	 * Parent issue or epic, as fetched (null when the issue has none).
	 * Undefined when the parent was not requested.
	 */
	parent?: JiraParentRef | null;
}

export interface JiraSearchResult {
	issues: JiraIssue[];
	/** -1 when Jira does not report it (Jira Cloud) */
	total: number;
	startAt: number;
	maxResults: number;
	/** Token of the next page (Jira Cloud) */
	nextPageToken?: string;
}

/** Most issues searchAllIssues returns unless told otherwise */
export const DEFAULT_SEARCH_ALL_LIMIT = 1000;

/**
 * Whether an update failed because MCP Atlassian (0.24+) refuses to clear a
 * parent through the parent field on Jira Server/Data Center
 */
export function isParentClearRefusal(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /clearing an issue's parent[\s\S]*supported only on Jira Cloud/i.test(
		message,
	);
}

/** Epic Link field id per Jira site, discovered once per process */
const epicLinkFieldIds = new Map<string, Promise<string | null>>();

export interface JiraTransition {
	id: string;
	name: string;
	to: {
		id: string;
		name: string;
	};
}

/**
 * JiraClient wraps MCP Atlassian tools for Jira operations
 */
export interface JiraClientOptions {
	dockerImage?: string;
	useExternalServer?: boolean;
	serverCommand?: string;
	serverArgs?: string[];
	dockerArgs?: string[];
	fallbackToDocker?: boolean;
	silentMode?: boolean;
	extraEnv?: Record<string, string>;
}

export class JiraClient {
	private client: Client | null = null;
	/** Connection in progress, shared by calls made while it starts */
	private connecting: Promise<Client> | null = null;
	private dockerImage: string;
	private useExternalServer: boolean;
	private serverCommand: string;
	private serverArgs: string[];
	private dockerArgs: string[];
	private fallbackToDocker: boolean;
	private silentMode: boolean;
	private extraEnv: Record<string, string>;
	private sprintFieldId: string | null | undefined;
	private extraIssueFields: string[] = [];
	/** Tail of the MCP server's stderr (silent mode only) */
	private serverStderr = "";

	constructor(options: JiraClientOptions = {}) {
		this.dockerImage =
			options.dockerImage?.trim() || DEFAULT_MCP_ATLASSIAN_IMAGE;
		this.useExternalServer = options.useExternalServer || false;
		this.serverCommand = options.serverCommand || "mcp-atlassian";
		this.serverArgs = options.serverArgs || [];
		this.dockerArgs = options.dockerArgs || [];
		this.fallbackToDocker = options.fallbackToDocker !== false; // default true
		this.silentMode = options.silentMode || false;
		this.extraEnv = options.extraEnv || {};
		// In silent mode, ask the MCP server to reduce its own logs if supported
		if (this.silentMode) {
			const defaults: Record<string, string> = {
				LOG_LEVEL: "CRITICAL",
				MCP_LOG_LEVEL: "CRITICAL",
				FASTMCP_LOG_LEVEL: "CRITICAL",
				MCP_ATLASSIAN_LOG_LEVEL: "CRITICAL",
				PYTHONLOGLEVEL: "CRITICAL",
			};
			for (const [k, v] of Object.entries(defaults)) {
				if (!(k in this.extraEnv)) this.extraEnv[k] = v;
			}
		}
	}

	/**
	 * Initialize the MCP client connection, once for concurrent callers
	 */
	private async ensureConnected(): Promise<Client> {
		if (this.client && !this.connecting) {
			return this.client;
		}
		this.connecting ??= this.connect().finally(() => {
			this.connecting = null;
		});
		return this.connecting;
	}

	private async connect(): Promise<Client> {
		if (!this.silentMode) {
			logger.debug("Initializing MCP client connection to Atlassian server");
		}

		// Create MCP client
		this.client = new Client({
			name: "backlog-jira-client",
			version: "1.0.0",
		});

		// Validate credentials first
		const envVars = this.validateAndPrepareCredentials();

		// Try external server first if enabled
		if (this.useExternalServer) {
			try {
				const transport = await this.createExternalServerTransport(envVars);
				await this.client.connect(transport);
				// Wait for server initialization to complete
				await this.waitForServerReady();
				if (!this.silentMode) {
					logger.info(
						"Successfully connected to external MCP Atlassian server",
					);
				}
				return this.client;
			} catch (error) {
				// In silent mode, only log at debug level during fallback
				if (this.silentMode) {
					logger.debug(
						{ error },
						"Failed to connect to external MCP server, will try Docker",
					);
				} else {
					logger.warn({ error }, "Failed to connect to external MCP server");
				}
				if (!this.fallbackToDocker) {
					this.client = null;
					throw error;
				}
				if (!this.silentMode) {
					logger.info("Falling back to Docker-based MCP server");
				}
			}
		}

		// Use Docker approach (either as primary or fallback)
		try {
			const transport = this.createDockerTransport(envVars);
			await this.client.connect(transport);
			// Wait for server initialization to complete
			await this.waitForServerReady();
			if (!this.silentMode) {
				logger.info(
					"Successfully connected to Docker-based MCP Atlassian server",
				);
			}
			return this.client;
		} catch (error) {
			if (this.silentMode) {
				logger.debug({ error }, "Failed to connect to MCP Atlassian server");
			} else {
				logger.error({ error }, "Failed to connect to MCP Atlassian server");
			}
			this.client = null;
			throw this.withServerOutput(error);
		}
	}

	/**
	 * Validate credentials and prepare environment variables
	 */
	private validateAndPrepareCredentials(): Record<string, string> {
		const jiraUrl = process.env.JIRA_URL;
		const jiraUsername = process.env.JIRA_EMAIL || process.env.JIRA_USERNAME;
		const jiraApiToken = process.env.JIRA_API_TOKEN;
		const jiraPersonalToken = process.env.JIRA_PERSONAL_TOKEN;

		if (!jiraUrl) {
			throw new Error("Missing JIRA_URL environment variable.");
		}

		// Support both authentication methods
		const hasApiTokenAuth = jiraUsername && jiraApiToken;
		const hasPersonalTokenAuth = jiraPersonalToken;

		if (!hasApiTokenAuth && !hasPersonalTokenAuth) {
			throw new Error(
				"Missing required Jira credentials. Please set either:\n" +
					"  - For Jira Cloud: JIRA_URL, JIRA_EMAIL (or JIRA_USERNAME), and JIRA_API_TOKEN\n" +
					"  - For Jira Server/Data Center: JIRA_URL and JIRA_PERSONAL_TOKEN",
			);
		}

		const envVars: Record<string, string> = {
			...process.env,
			JIRA_URL: jiraUrl,
			// Merge any extra env vars from configuration (e.g., proxies)
			...this.extraEnv,
		};

		if (hasPersonalTokenAuth && jiraPersonalToken) {
			envVars.JIRA_PERSONAL_TOKEN = jiraPersonalToken;
			logger.debug("Using Personal Access Token authentication");
		} else if (jiraUsername && jiraApiToken) {
			envVars.JIRA_USERNAME = jiraUsername;
			envVars.JIRA_API_TOKEN = jiraApiToken;
			logger.debug("Using API Token authentication");
		}

		return envVars;
	}

	/**
	 * Create transport for external MCP server
	 */
	private async createExternalServerTransport(
		envVars: Record<string, string>,
	): Promise<StdioClientTransport> {
		logger.debug(
			{ command: this.serverCommand, args: this.serverArgs },
			"Connecting to external MCP server",
		);

		return this.captureStderr(
			new StdioClientTransport({
				command: this.serverCommand,
				args: this.serverArgs,
				env: envVars,
				...(this.silentMode ? { stderr: "pipe" as const } : {}),
			}),
		);
	}

	/**
	 * Create transport for Docker-based MCP server
	 */
	private createDockerTransport(
		envVars: Record<string, string>,
	): StdioClientTransport {
		const dockerArgs = ["run", "-i", "-e", "JIRA_URL"];

		if (envVars.JIRA_PERSONAL_TOKEN) {
			dockerArgs.push("-e", "JIRA_PERSONAL_TOKEN");
		} else if (envVars.JIRA_USERNAME && envVars.JIRA_API_TOKEN) {
			dockerArgs.push("-e", "JIRA_USERNAME", "-e", "JIRA_API_TOKEN");
		}

		// Pass through any extra environment variables to the container
		for (const key of Object.keys(this.extraEnv)) {
			// Avoid duplicating credentials already handled above
			if (
				[
					"JIRA_URL",
					"JIRA_PERSONAL_TOKEN",
					"JIRA_USERNAME",
					"JIRA_API_TOKEN",
				].includes(key)
			) {
				continue;
			}
			dockerArgs.push("-e", key);
		}

		// Add custom Docker arguments (e.g., --dns, --dns-search) before the image
		if (this.dockerArgs.length > 0) {
			logger.debug(
				{ customDockerArgs: this.dockerArgs },
				"Adding custom Docker arguments",
			);
			// Split arguments that contain spaces (e.g., "--dns 8.8.8.8" -> ["--dns", "8.8.8.8"])
			const splitArgs = this.dockerArgs.flatMap((arg) => arg.split(/\s+/));
			dockerArgs.push(...splitArgs);
		}

		dockerArgs.push(this.dockerImage);

		// Log the complete Docker command for debugging
		if (!this.silentMode) {
			const fullCommand = `docker ${dockerArgs.join(" ")}`;
			logger.info(
				{ command: fullCommand, dockerArgs },
				"Creating Docker-based MCP transport",
			);
		}

		return this.captureStderr(
			new StdioClientTransport({
				command: "docker",
				args: dockerArgs,
				env: envVars,
				...(this.silentMode ? { stderr: "pipe" as const } : {}),
			}),
		);
	}

	/**
	 * In silent mode the server's stderr (startup banner, warnings) is piped
	 * instead of printed; its tail explains a server that fails to start
	 */
	private captureStderr(transport: StdioClientTransport): StdioClientTransport {
		const stream = transport.stderr;
		if (stream) {
			this.serverStderr = "";
			stream.on("data", (chunk: Buffer | string) => {
				this.serverStderr = (this.serverStderr + String(chunk)).slice(-4000);
			});
		}
		return transport;
	}

	/**
	 * Add the last lines the MCP server wrote to stderr to a connection error
	 */
	private withServerOutput(error: unknown): unknown {
		const output = this.serverStderr.trim();
		if (!output || !(error instanceof Error)) return error;
		const tail = output.split("\n").slice(-10).join("\n");
		return new Error(`${error.message}\nMCP server output:\n${tail}`);
	}

	/**
	 * Wait for MCP server to be fully initialized
	 * This prevents -32602 errors from requests sent before initialization completes
	 */
	private async waitForServerReady(): Promise<void> {
		const maxRetries = 10;
		const retryDelay = 500; // ms

		for (let i = 0; i < maxRetries; i++) {
			try {
				// Try to list tools as a health check
				if (this.client) {
					await this.client.listTools();
					logger.debug("MCP server is ready");
					return;
				}
			} catch (error) {
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				if (
					errorMessage.includes("-32602") ||
					errorMessage.includes("before initialization")
				) {
					logger.debug(
						{ attempt: i + 1, maxRetries },
						"Waiting for MCP server initialization",
					);
					await new Promise((resolve) => setTimeout(resolve, retryDelay));
					continue;
				}
				// Other errors should propagate
				throw error;
			}
		}

		throw new Error(
			"MCP server failed to complete initialization after multiple retries",
		);
	}

	/**
	 * Close the MCP client connection
	 */
	async close(): Promise<void> {
		if (this.connecting) {
			await this.connecting.catch(() => {});
		}
		if (this.client) {
			await this.client.close();
			this.client = null;
			logger.debug("Closed MCP client connection");
		}
	}

	/**
	 * Call an MCP tool via MCP SDK
	 */
	private async callMcpTool(
		toolName: string,
		input: Record<string, unknown>,
	): Promise<unknown> {
		try {
			const client = await this.ensureConnected();
			if (!this.silentMode) {
				logger.info({ toolName, input }, "About to call MCP tool");
			}

			const result = await client.callTool({
				name: toolName,
				arguments: input,
			});
			if (!this.silentMode) {
				logger.info(
					{ toolName, hasContent: !!result.content },
					"MCP tool returned",
				);
			}

			const resultContent = result.content as
				| Array<{ type: string; text?: string }>
				| undefined;

			// Check if result indicates an error (isError flag)
			if (result.isError) {
				const errorText = this.extractErrorText(resultContent);
				if (this.silentMode) {
					logger.debug(
						{ toolName, error: errorText },
						"MCP tool returned error",
					);
				} else {
					logger.error(
						{ toolName, error: errorText, resultContent: result.content },
						"MCP tool returned error",
					);
				}

				// Check if this is a Jira API v2 deprecation error
				if (
					errorText.includes("/rest/api/3/search") ||
					errorText.includes("API has been removed")
				) {
					throw new Error(
						`Jira API v2 deprecated: Your Jira server has disabled the v2 REST API.\n\nThe MCP Atlassian server (${this.dockerImage}) uses the deprecated v2 API.\n\nPossible solutions:\n1. Check if a newer version of mcp-atlassian is available that supports v3\n2. Report this issue to: https://github.com/sooperset/mcp-atlassian/issues\n3. Temporarily re-enable v2 API in Jira (if possible)\n\nFor details, see: https://developer.atlassian.com/changelog/#CHANGE-2046\n\nOriginal error: ${errorText}`,
					);
				}

				// Check if this is a proxy/JSON error
				if (
					errorText.includes("Expecting value") ||
					errorText.includes("JSONDecodeError")
				) {
					throw new Error(
						`Proxy authentication required: The MCP server is receiving HTML instead of JSON from Jira.\nThis typically happens when your corporate proxy requires browser-based authentication.\n\nTo resolve this:\n1. Open your browser and navigate to your Jira URL: ${process.env.JIRA_URL || "(not set)"}\n2. Complete the proxy authentication/login\n3. Try the command again\n\nOriginal error: ${errorText}`,
					);
				}

				// Generic tool error (often hides proxy/HTML issues). Provide guidance.
				if (errorText.startsWith("Error calling tool")) {
					throw new Error(
						`MCP tool ${toolName} failed with a server-side error.\nThis can happen if Jira returned HTML (e.g., proxy login page) instead of JSON.\nTry: backlog-jira mcp start --debug to inspect logs, and consider adding HTTP(S)_PROXY/NO_PROXY to .backlog-jira/config.json -> mcp.envVars.\nIf you're behind a corporate proxy, authenticate in the browser to ${process.env.JIRA_URL || "your Jira URL"} first.\nOriginal error: ${errorText}`,
					);
				}

				throw new Error(`MCP tool ${toolName} failed: ${errorText}`);
			}

			// Extract the actual content from the MCP response
			if (resultContent && resultContent.length > 0) {
				const content = resultContent[0];
				if (content.type === "text" && content.text) {
					// Structured JSON results are judged by their error keys, not by
					// words such as "error" or "failed" appearing in field values
					const json = parseJsonObject(content.text);
					if (json !== undefined) {
						const jsonError = getJsonErrorText(json);
						if (jsonError) {
							throw new Error(`MCP tool ${toolName} failed: ${jsonError}`);
						}
						logger.debug({ toolName }, "MCP tool call succeeded");
						return json;
					}

					// Check if the text content is an error message or proxy redirect
					if (this.isErrorResponse(content.text)) {
						const errorMsg = this.formatErrorMessage(content.text, toolName);
						logger.error(
							{ toolName, response: content.text },
							"MCP tool returned error string",
						);
						throw new Error(errorMsg);
					}

					try {
						// Try to parse as JSON
						const parsed = JSON.parse(content.text);
						logger.debug({ toolName }, "MCP tool call succeeded");
						return parsed;
					} catch {
						// Return as-is if not JSON
						return content.text;
					}
				}
			}

			// If there's structured content, use that
			if (result.structuredContent) {
				logger.debug(
					{ toolName },
					"MCP tool call succeeded with structured content",
				);
				return result.structuredContent;
			}

			if (this.silentMode) {
				logger.debug({ toolName }, "MCP tool returned unexpected format");
			} else {
				logger.warn(
					{ toolName, result },
					"MCP tool returned unexpected format",
				);
			}
			return result;
		} catch (error) {
			// Enhance error message for common issues
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			const errorString = String(error);

			// Check for MCP initialization errors
			if (
				errorMessage.includes("-32602") ||
				errorMessage.includes("Invalid request parameters")
			) {
				if (this.silentMode) {
					logger.debug(
						{ error: errorMessage, toolName },
						"MCP tool call failed: Server not initialized (likely starting up)",
					);
				} else {
					logger.error(
						{ error, toolName },
						"MCP tool call failed: Server not initialized. This may indicate the MCP server is still starting up.",
					);
				}
				throw new Error(
					`MCP error -32602: Invalid request parameters. The MCP server may not be fully initialized yet. Tool: ${toolName}`,
				);
			}

			// Check for proxy/JSON parsing errors
			if (
				errorMessage.includes("Expecting value") ||
				errorMessage.includes("JSONDecodeError") ||
				errorString.includes("Expecting value: line 1 column 1")
			) {
				const proxyError = new Error(
					`Proxy authentication required: The MCP server is receiving HTML instead of JSON from Jira.\nThis typically happens when your corporate proxy requires browser-based authentication.\n\nTo resolve this:\n1. Open your browser and navigate to your Jira URL: ${process.env.JIRA_URL || "(not set)"}\n2. Complete the proxy authentication/login\n3. Try the command again\n\nAlternatively, configure proxy settings or DNS to bypass authentication for the Docker container.\n\nOriginal error: ${errorMessage}`,
				);
				if (this.silentMode) {
					logger.debug(
						{ error: proxyError.message, toolName },
						"Proxy authentication required",
					);
				} else {
					logger.error(
						{ error: proxyError, toolName },
						"Proxy authentication required",
					);
				}
				throw proxyError;
			}

			if (this.silentMode) {
				logger.debug({ error: errorMessage, toolName }, "MCP tool call failed");
			} else {
				logger.error({ error, toolName }, "MCP tool call failed");
			}
			throw error;
		}
	}

	/**
	 * Check if a text response is an error message or proxy redirect
	 */
	private isErrorResponse(text: string): boolean {
		const lowerText = text.toLowerCase();

		// Check for proxy/HTML login page indicators
		const isHtmlResponse =
			lowerText.includes("<html") ||
			lowerText.includes("<!doctype") ||
			lowerText.includes("<head>") ||
			lowerText.includes("<body>");

		const isProxyLogin =
			(lowerText.includes("login") && isHtmlResponse) ||
			lowerText.includes("authentication required") ||
			lowerText.includes("proxy authentication") ||
			(lowerText.includes("sign in") && isHtmlResponse);

		// Check for standard error indicators
		const isStandardError =
			lowerText.includes("error") ||
			lowerText.includes("failed") ||
			lowerText.includes("exception") ||
			lowerText.startsWith("expecting value:");

		return isProxyLogin || isHtmlResponse || isStandardError;
	}

	/**
	 * Extract error text from MCP response content
	 */
	private extractErrorText(
		content: Array<{ type: string; text?: string }> | undefined,
	): string {
		if (!content || content.length === 0) {
			return "Unknown error";
		}
		const firstContent = content[0];
		const text = firstContent.text || "Unknown error";
		return text.trim();
	}

	/**
	 * Format error message with specific guidance for common issues
	 */
	private formatErrorMessage(errorText: string, toolName: string): string {
		const lowerText = errorText.toLowerCase();

		// Detect proxy/HTML login page
		if (
			(lowerText.includes("<html") || lowerText.includes("<!doctype")) &&
			(lowerText.includes("login") ||
				lowerText.includes("sign in") ||
				lowerText.includes("authentication"))
		) {
			return (
				"Proxy authentication required: The MCP server is being redirected to a login page.\n" +
				"This typically happens when your corporate proxy requires browser-based authentication.\n" +
				"\nTo resolve this:\n" +
				"1. Open your browser and navigate to your Jira URL\n" +
				"2. Complete the proxy authentication/login\n" +
				"3. Try the command again\n" +
				"\nAlternatively, configure proxy settings to bypass authentication for the Docker container."
			);
		}

		// Detect JSON parsing errors (likely HTML response)
		if (
			lowerText.includes("expecting value") &&
			lowerText.includes("line 1 column 1")
		) {
			return `Invalid JSON response from Jira API (received HTML instead of JSON).\nThis often indicates:\n1. Proxy authentication is required (login in browser first)\n2. The Jira URL is incorrect or unreachable\n3. Network/DNS configuration issues\n\nCurrent tool: ${toolName}`;
		}

		// Default error message
		return `MCP tool ${toolName} failed: ${errorText}`;
	}

	/**
	 * Test if MCP Jira tools are accessible
	 */
	async test(): Promise<boolean> {
		return (await this.checkConnection()).ok;
	}

	/**
	 * Test the MCP server and Jira credentials, returning the underlying error
	 * message (missing credentials, Docker or server start failure, Jira API
	 * error) when the check fails. Always closes the connection.
	 */
	async checkConnection(): Promise<{ ok: boolean; error?: string }> {
		try {
			// MCP Atlassian answers field and project listings with an empty
			// list when Jira is unreachable or rejects the credentials, but every
			// Jira site has system fields
			const fields = await this.callMcpTool("jira_search_fields", {
				keyword: "",
				limit: 1,
			});
			const list = Array.isArray(fields)
				? fields
				: (fields as { fields?: unknown[] } | null)?.fields;
			if (Array.isArray(list) && list.length > 0) {
				logger.debug("MCP Jira tools are accessible");
				return { ok: true };
			}
			// Issue search reports the underlying error (DNS, TLS, HTTP status)
			await this.callMcpTool("jira_search", {
				jql: "updated >= -1d ORDER BY updated DESC",
				limit: 1,
				fields: "summary",
			});
			return {
				ok: false,
				error:
					"Jira returned no fields. Check that JIRA_URL points to your Jira site and the credentials are valid.",
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (this.silentMode) {
				logger.debug({ error }, "MCP Jira tools test failed");
			} else {
				logger.error({ error }, "MCP Jira tools test failed");
			}
			return { ok: false, error: message || "Unknown error" };
		} finally {
			// Always close the connection after testing
			await this.close().catch(() => {});
		}
	}

	/**
	 * Get all accessible Jira projects
	 */
	async getAllProjects(): Promise<
		Array<{ key: string; name: string; id: string }>
	> {
		try {
			const result = await this.callMcpTool("jira_get_all_projects", {});
			// MCP Atlassian returns a plain array; older versions wrap it
			const projects = (
				Array.isArray(result)
					? result
					: ((result as { projects?: unknown[] } | null)?.projects ?? [])
			) as Array<{ key: string; name: string; id: string | number }>;
			const parsed = projects
				.filter((p) => p && typeof p.key === "string")
				.map((p) => ({
					key: p.key,
					name: String(p.name ?? p.key),
					id: String(p.id ?? ""),
				}));

			logger.info({ count: parsed.length }, "Retrieved Jira projects");
			return parsed;
		} catch (error) {
			logger.error({ error }, "Failed to get Jira projects");
			throw error;
		}
	}

	/**
	 * Fields to request so mapped custom fields, the sprint and the parent
	 * (with the Epic Link field on Server/Data Center) are present on fetched
	 * issues. Undefined when the server defaults are enough.
	 */
	private async getMappedIssueFields(): Promise<string | undefined> {
		let fields: string | undefined;
		try {
			fields = getIssueFieldsParam(loadFieldMappings());
		} catch (error) {
			// Invalid mappings are reported when they are applied
			logger.debug({ error }, "Ignoring invalid fieldMappings for getIssue");
		}
		// Sync payloads carry the sprint whenever sprint sync is configured
		const sprintFieldId = loadSprintPayloadSource()?.sprintFieldId;
		const extra = sprintFieldId
			? [...this.extraIssueFields, sprintFieldId]
			: [...this.extraIssueFields];
		extra.push(...(await this.getHierarchyFieldIds()));
		if (extra.length === 0) return fields;
		const list = (fields ?? DEFAULT_ISSUE_FIELDS.join(",")).split(",");
		for (const id of extra) {
			if (!list.includes(id)) list.push(id);
		}
		return list.join(",");
	}

	/**
	 * Fields carrying an issue's parent: `parent`, plus the Epic Link field
	 * where epics are linked through it. None when parent links are off.
	 */
	private async getHierarchyFieldIds(): Promise<string[]> {
		if (!loadHierarchyConfig().parentLinks) return [];
		const epicLinkFieldId = await this.getEpicLinkFieldId();
		return epicLinkFieldId ? ["parent", epicLinkFieldId] : ["parent"];
	}

	/**
	 * Id of the Epic Link custom field when epics are linked through it:
	 * as configured (jira.epicLinkField), else discovered on Jira
	 * Server/Data Center. Null on Jira Cloud, where epics are parents, and
	 * when the site has no Epic Link field.
	 */
	async getEpicLinkFieldId(): Promise<string | null> {
		const configured = loadHierarchyConfig().epicLinkField;
		if (configured) return configured === "parent" ? null : configured;
		const url = process.env.JIRA_URL ?? "";
		if (isJiraCloudUrl(url)) return null;

		let discovered = epicLinkFieldIds.get(url);
		if (!discovered) {
			discovered = this.searchFields("epic link", 50)
				.then((fields) => findEpicLinkFieldId(fields))
				.catch((error) => {
					logger.debug({ error }, "Could not discover the Epic Link field");
					epicLinkFieldIds.delete(url);
					return null;
				});
			epicLinkFieldIds.set(url, discovered);
		}
		const id = await discovered;
		logger.debug({ epicLinkFieldId: id }, "Epic Link field");
		return id;
	}

	/**
	 * Set or clear an issue's parent, through the parent field or the Epic
	 * Link field. Clearing a parent through the parent field only works on
	 * Jira Cloud (MCP Atlassian refuses it elsewhere).
	 */
	async setIssueParent(
		issueKey: string,
		parentKey: string | null,
		via: ParentLinkVia,
	): Promise<void> {
		if (via === "parent") {
			try {
				await this.updateIssue(issueKey, { fields: { parent: parentKey } });
			} catch (error) {
				if (parentKey !== null || !isParentClearRefusal(error)) throw error;
				// MCP Atlassian 0.24+ refuses parent: null on Server/DC, where
				// epics are linked by the Epic Link field
				const fieldId = await this.getEpicLinkFieldId().catch(() => null);
				throw new Error(
					`Jira Server/Data Center cannot clear ${issueKey}'s parent through the parent field; its epic is cleared through the Epic Link field. ${
						fieldId
							? `Clear the Epic Link (${fieldId}) of ${issueKey} in Jira, then pull.`
							: 'Set jira.epicLinkField in .backlog-jira/config.json to the Epic Link field id (find it with: backlog-jira map-fields discover --search "epic link"), then push again, or clear the Epic Link in Jira and pull.'
					}`,
				);
			}
			return;
		}
		const fieldId = await this.getEpicLinkFieldId();
		if (!fieldId) {
			throw new Error(
				"This Jira site has no Epic Link field; set jira.epicLinkField in .backlog-jira/config.json",
			);
		}
		await this.updateIssue(issueKey, { fields: { [fieldId]: parentKey } });
	}

	/**
	 * Also request these fields (e.g. the Sprint field) when fetching issues
	 */
	includeIssueFields(fieldIds: string[]): void {
		for (const id of fieldIds) {
			if (!this.extraIssueFields.includes(id)) this.extraIssueFields.push(id);
		}
	}

	/**
	 * Search Jira fields (system and custom) by keyword
	 * An empty keyword lists all fields
	 */
	async searchFields(
		keyword = "",
		limit = 500,
	): Promise<
		Array<{
			id: string;
			name: string;
			custom?: boolean;
			schema?: {
				type?: string;
				items?: string;
				system?: string;
				custom?: string;
			};
		}>
	> {
		try {
			const result = await this.callMcpTool("jira_search_fields", {
				keyword,
				limit,
			});
			const fields = Array.isArray(result)
				? result
				: ((result as { fields?: unknown[] })?.fields ?? []);
			logger.debug({ keyword, count: fields.length }, "Searched Jira fields");
			return fields as Array<{
				id: string;
				name: string;
				custom?: boolean;
				schema?: {
					type?: string;
					items?: string;
					system?: string;
					custom?: string;
				};
			}>;
		} catch (error) {
			logger.error({ error, keyword }, "Failed to search Jira fields");
			throw error;
		}
	}

	/**
	 * Id of the Jira Software Sprint custom field, discovered by its gh-sprint
	 * schema since the customfield id differs between sites.
	 * Returns null when the site has no Sprint field.
	 */
	async getSprintFieldId(): Promise<string | null> {
		if (this.sprintFieldId !== undefined) return this.sprintFieldId;
		const fields = await this.searchFields("sprint", 50);
		this.sprintFieldId = findSprintFieldId(fields);
		logger.debug(
			{ sprintFieldId: this.sprintFieldId },
			"Discovered Jira Sprint field",
		);
		return this.sprintFieldId;
	}

	/**
	 * Call an MCP tool from the jira_agile toolset, explaining how to enable
	 * the toolset when the server does not expose it
	 */
	private async callAgileTool(
		toolName: string,
		input: Record<string, unknown>,
	): Promise<unknown> {
		try {
			return await this.callMcpTool(toolName, input);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/unknown tool|tool .*not found/i.test(message)) {
				throw new Error(
					`MCP tool ${toolName} is not available. Sprint sync needs the MCP Atlassian "jira_agile" toolset; if TOOLSETS is set for the MCP server, include jira_agile (e.g. TOOLSETS=default,jira_agile) in .backlog-jira/config.json -> mcp.envVars.\nOriginal error: ${message}`,
				);
			}
			throw error;
		}
	}

	/**
	 * A board by id, with its type and whether it supports sprints.
	 * Returns null when the board is not found or not accessible.
	 */
	async getBoard(
		boardId: string | number,
		options?: { projectKey?: string },
	): Promise<JiraBoard | null> {
		const id = String(boardId);
		const limit = 50;
		for (let startAt = 0; startAt < MAX_AGILE_RESULTS; startAt += limit) {
			const input: Record<string, unknown> = { start_at: startAt, limit };
			if (options?.projectKey) input.project_key = options.projectKey;
			const result = await this.callAgileTool("jira_get_agile_boards", input);
			const values = agileValues(result);
			const board = values
				.map((value) => parseBoard(value))
				.find((b) => b?.id === id);
			if (board) {
				logger.debug({ board }, "Retrieved Jira board");
				return board;
			}
			if (values.length < limit) break;
		}
		logger.debug({ boardId: id }, "Jira board not found");
		return null;
	}

	/**
	 * Agile boards, optionally only those of a project
	 */
	async listBoards(options?: { projectKey?: string }): Promise<JiraBoard[]> {
		const limit = 50;
		const boards: JiraBoard[] = [];
		for (let startAt = 0; startAt < MAX_AGILE_RESULTS; startAt += limit) {
			const input: Record<string, unknown> = { start_at: startAt, limit };
			if (options?.projectKey) input.project_key = options.projectKey;
			const values = agileValues(
				await this.callAgileTool("jira_get_agile_boards", input),
			);
			for (const value of values) {
				const board = parseBoard(value);
				if (board) boards.push(board);
			}
			if (values.length < limit) break;
		}
		return boards;
	}

	/**
	 * All sprints of a board (future, active and closed unless filtered by state)
	 */
	async getBoardSprints(
		boardId: string | number,
		options?: { state?: JiraSprintState | JiraSprintState[] },
	): Promise<JiraSprint[]> {
		const limit = 50;
		const sprints: JiraSprint[] = [];
		const seen = new Set<string>();
		const state = Array.isArray(options?.state)
			? options.state.join(",")
			: options?.state;
		for (let startAt = 0; startAt < MAX_AGILE_RESULTS; startAt += limit) {
			const input: Record<string, unknown> = {
				board_id: String(boardId),
				start_at: startAt,
				limit,
			};
			if (state) input.state = state;
			const values = agileValues(
				await this.callAgileTool("jira_get_sprints_from_board", input),
			);
			for (const value of values) {
				const sprint = parseSprint(value);
				if (sprint && !seen.has(sprint.id)) {
					seen.add(sprint.id);
					sprints.push({ boardId: String(boardId), ...sprint });
				}
			}
			if (values.length < limit) break;
		}
		logger.debug(
			{ boardId, count: sprints.length },
			"Retrieved Jira board sprints",
		);
		return sprints;
	}

	/**
	 * Create a future sprint on a board.
	 * MCP Atlassian requires a start date that is not in the past, so it
	 * defaults to a minute from now; the sprint stays in the future state.
	 */
	async createSprint(
		boardId: string | number,
		sprint: {
			name: string;
			endDate?: string;
			goal?: string;
			startDate?: string;
		},
	): Promise<JiraSprint> {
		const startDate =
			sprint.startDate ?? new Date(Date.now() + 60_000).toISOString();
		if (
			sprint.endDate &&
			!(Date.parse(sprint.endDate) > Date.parse(startDate))
		) {
			throw new Error(
				`Cannot create sprint "${sprint.name}": end date ${sprint.endDate} must be after its start date ${startDate}`,
			);
		}
		const input: Record<string, unknown> = {
			board_id: String(boardId),
			name: sprint.name,
			start_date: startDate,
			end_date: sprint.endDate ?? "",
		};
		if (sprint.goal) input.goal = sprint.goal;

		const created = parseSprint(
			await this.callAgileTool("jira_create_sprint", input),
		);
		if (!created) {
			throw new Error(
				`Invalid response from jira_create_sprint for "${sprint.name}"`,
			);
		}
		logger.info(
			{ boardId, sprintId: created.id, name: created.name },
			"Created Jira sprint",
		);
		return { boardId: String(boardId), ...created };
	}

	/**
	 * Move an issue into a sprint
	 */
	async moveIssueToSprint(
		issueKey: string,
		sprintId: string | number,
	): Promise<void> {
		await this.callAgileTool("jira_add_issues_to_sprint", {
			sprint_id: String(sprintId),
			issue_keys: issueKey,
		});
		logger.info({ issueKey, sprintId }, "Moved Jira issue to sprint");
	}

	/**
	 * Move an issue out of its sprint back to the backlog
	 */
	async moveIssueToBacklog(issueKey: string): Promise<void> {
		await this.callAgileTool("jira_move_issues_to_backlog", {
			issue_keys: issueKey,
		});
		logger.info({ issueKey }, "Moved Jira issue to backlog");
	}

	/**
	 * Typed sprints of an issue's Sprint field (discovered when not given)
	 */
	async getIssueSprints(
		issue: JiraIssue,
		sprintFieldId?: string,
	): Promise<JiraSprint[]> {
		const fieldId = sprintFieldId ?? (await this.getSprintFieldId());
		if (!fieldId) return [];
		return parseSprintFieldValue(getJiraFieldValue(issue, fieldId));
	}

	/**
	 * Issue types available in a project
	 */
	async getProjectIssueTypes(
		projectKey: string,
	): Promise<Array<{ id: string; name: string }>> {
		const result = await this.callMcpTool("jira_get_project_issue_types", {
			project_key: projectKey,
		});
		const types = Array.isArray(result)
			? result
			: ((result as { issue_types?: unknown[] })?.issue_types ?? []);
		return (types as Array<{ id: string | number; name: string }>).map((t) => ({
			id: String(t.id),
			name: t.name,
		}));
	}

	/**
	 * IDs of the fields on the create screen of a project's issue type.
	 * Used to check that mapped fields can be written.
	 */
	async getCreateFieldIds(
		projectKey: string,
		issueTypeId: string,
	): Promise<string[]> {
		const result = await this.callMcpTool("jira_get_create_fields", {
			project_key: projectKey,
			issue_type_id: issueTypeId,
		});
		const fields = Array.isArray(result)
			? result
			: ((result as { fields?: unknown[] })?.fields ?? []);
		return (
			fields as Array<{ field_id?: string; fieldId?: string; key?: string }>
		)
			.map((f) => f.field_id ?? f.fieldId ?? f.key)
			.filter((id): id is string => typeof id === "string");
	}

	/**
	 * Search for Jira issues using JQL
	 */
	async searchIssues(
		jql: string,
		options?: {
			startAt?: number;
			maxResults?: number;
			fields?: string;
			/** Jira Cloud pages by token; start_at is ignored there */
			pageToken?: string;
			/** Also fetch each issue's parent (and Epic Link) */
			parents?: boolean;
		},
	): Promise<JiraSearchResult> {
		try {
			const input: Record<string, unknown> = {
				jql,
				start_at: options?.startAt || 0,
				limit: options?.maxResults || 50,
			};
			if (options?.pageToken) {
				input.page_token = options.pageToken;
			}

			let fieldsParam = options?.fields;
			const hierarchyFields = options?.parents
				? await this.getHierarchyFieldIds()
				: [];
			if (hierarchyFields.length > 0) {
				const list = (fieldsParam ?? DEFAULT_ISSUE_FIELDS.join(",")).split(",");
				for (const id of hierarchyFields) {
					if (!list.includes(id)) list.push(id);
				}
				fieldsParam = list.join(",");
			}
			if (fieldsParam) {
				input.fields = fieldsParam;
			}
			const epicLinkFieldId = hierarchyFields.find((id) => id !== "parent");

			const result = (await this.callMcpTool("jira_search", input)) as {
				issues: Array<Record<string, unknown>>;
				total: number;
				startAt?: number;
				start_at?: number;
				maxResults?: number;
				max_results?: number;
				next_page_token?: string;
				nextPageToken?: string;
			};

			// Validate the result has the expected structure
			if (!result || !Array.isArray(result.issues)) {
				logger.error({ result }, "Invalid response from jira_search");
				throw new Error(
					"Invalid response from Jira API: missing or invalid 'issues' array",
				);
			}

			const issues: JiraIssue[] = result.issues.map((issue) => {
				// MCP Atlassian returns fields at top level, not nested under 'fields'
				// Handle both formats for compatibility
				const hasNestedFields =
					issue.fields && typeof issue.fields === "object";
				const fields = hasNestedFields
					? (issue.fields as Record<string, unknown>)
					: issue;

				// Extract status
				const status = fields.status as
					| { name: string }
					| { id: string; name: string }
					| undefined;
				const statusName = status?.name || "Unknown";

				// Extract issue type
				const issueType = fields.issue_type as { name: string } | undefined;
				const issueTypeName =
					issueType?.name ||
					(fields.issuetype as { name: string } | undefined)?.name ||
					"Task";

				// Extract assignee
				const assignee = fields.assignee as
					| { display_name?: string; displayName?: string }
					| undefined;
				const assigneeName = assignee?.display_name || assignee?.displayName;

				// Extract reporter
				const reporter = fields.reporter as
					| { display_name?: string; displayName?: string }
					| undefined;
				const reporterName = reporter?.display_name || reporter?.displayName;

				// Extract priority
				const priority = fields.priority as { name: string } | undefined;
				const priorityName = priority?.name;

				return {
					key: issue.key as string,
					id: issue.id as string,
					summary: fields.summary as string,
					description: fields.description as string | undefined,
					status: statusName,
					issueType: issueTypeName,
					assignee: assigneeName,
					reporter: reporterName,
					priority: priorityName,
					labels: (fields.labels as string[]) || [],
					created: fields.created as string,
					updated: fields.updated as string,
					fields: fields as Record<string, unknown>,
					...(hierarchyFields.length > 0
						? { parent: parseIssueParent(fields, epicLinkFieldId) }
						: {}),
				};
			});

			logger.info(
				{ jql, count: issues.length, total: result.total },
				"Searched Jira issues",
			);

			return {
				issues,
				total: result.total,
				startAt: result.startAt || result.start_at || 0,
				maxResults: result.maxResults || result.max_results || 50,
				nextPageToken:
					result.next_page_token || result.nextPageToken || undefined,
			};
		} catch (error) {
			logger.error({ error, jql }, "Failed to search Jira issues");
			throw error;
		}
	}

	/**
	 * All issues matching a JQL query, up to limit. MCP Atlassian returns at
	 * most 50 issues per call, so pages are fetched by token (Jira Cloud) or
	 * by offset (Server/Data Center). truncated is true when more issues
	 * matched than limit.
	 */
	async searchAllIssues(
		jql: string,
		options: {
			fields?: string;
			limit?: number;
			pageSize?: number;
			parents?: boolean;
		} = {},
	): Promise<{ issues: JiraIssue[]; truncated: boolean }> {
		const limit = options.limit ?? DEFAULT_SEARCH_ALL_LIMIT;
		const pageSize = options.pageSize ?? 50;
		const issues: JiraIssue[] = [];
		const seen = new Set<string>();
		let startAt = 0;
		let pageToken: string | undefined;
		let more = true;

		while (more) {
			const page = await this.searchIssues(jql, {
				startAt,
				maxResults: pageSize,
				fields: options.fields,
				pageToken,
				parents: options.parents,
			});
			let added = 0;
			for (const issue of page.issues) {
				if (seen.has(issue.key)) continue;
				if (issues.length === limit) return { issues, truncated: true };
				seen.add(issue.key);
				issues.push(issue);
				added++;
			}

			if (page.issues.length === 0 || added === 0) {
				// Empty page, or the server ignored the offset
				more = false;
			} else if (page.nextPageToken) {
				pageToken = page.nextPageToken;
			} else if (pageToken) {
				// Last page of a token-paged (Cloud) search
				more = false;
			} else if (page.total >= 0) {
				startAt += page.issues.length;
				more = startAt < page.total;
			} else {
				// Total unknown and no token: a full page may have a successor
				startAt += page.issues.length;
				more = page.issues.length >= pageSize;
			}
			if (more && issues.length === limit) {
				return { issues, truncated: true };
			}
		}
		return { issues, truncated: false };
	}

	/**
	 * Get a specific Jira issue by key
	 */
	async getIssue(
		issueKey: string,
		options?: { fields?: string; expand?: string },
	): Promise<JiraIssue> {
		try {
			logger.info({ issueKey, options }, "getIssue called with parameters");
			const input: Record<string, unknown> = {
				issue_key: issueKey,
			};
			logger.info({ input }, "Built input object");

			const fields = options?.fields ?? (await this.getMappedIssueFields());
			if (fields) {
				input.fields = fields;
			}
			if (options?.expand) {
				input.expand = options.expand;
			}

			const result = await this.callMcpTool("jira_get_issue", input);

			// Validate response structure
			if (typeof result !== "object" || result === null) {
				logger.error(
					{ result, issueKey },
					"Invalid response from jira_get_issue: not an object",
				);
				throw new Error(
					`Invalid response from jira_get_issue for ${issueKey}: expected object, got ${typeof result}`,
				);
			}

			const typedResult = result as {
				key?: string;
				id?: string;
				summary?: string;
				description?: string;
				status?: { name?: string; category?: string; color?: string } | null;
				issue_type?: { name?: string } | null;
				assignee?: { display_name?: string } | null;
				reporter?: { display_name?: string } | null;
				priority?: { name?: string } | null;
				labels?: string[];
				created?: string;
				updated?: string;
				[key: string]: unknown;
			};

			// Validate required fields
			if (!typedResult.key || !typedResult.id) {
				logger.error(
					{ result: typedResult, issueKey },
					"Invalid response: missing key or id",
				);
				throw new Error(
					`Invalid response from jira_get_issue for ${issueKey}: missing required fields (key, id)`,
				);
			}

			const issue: JiraIssue = {
				key: typedResult.key,
				id: typedResult.id,
				summary: typedResult.summary || "",
				description: typedResult.description,
				status: typedResult.status?.name || "Unknown",
				issueType: typedResult.issue_type?.name || "Task",
				assignee: typedResult.assignee?.display_name,
				reporter: typedResult.reporter?.display_name,
				priority: typedResult.priority?.name,
				labels: typedResult.labels || [],
				created: typedResult.created || "",
				updated: typedResult.updated || "",
				fields: typedResult as Record<string, unknown>,
			};
			// The parent is only known when it was requested
			if (
				loadHierarchyConfig().parentLinks &&
				(!options?.fields || /\bparent\b/.test(options.fields))
			) {
				issue.parent = parseIssueParent(
					typedResult,
					await this.getEpicLinkFieldId(),
				);
			}

			logger.info({ issueKey }, "Retrieved Jira issue");
			return issue;
		} catch (error) {
			if (this.silentMode) {
				logger.debug(
					{
						issueKey,
						err: error instanceof Error ? error.message : String(error),
					},
					"Failed to get Jira issue",
				);
			} else {
				logger.error({ error, issueKey }, "Failed to get Jira issue");
			}
			throw error;
		}
	}

	/**
	 * Update a Jira issue
	 */
	async updateIssue(
		issueKey: string,
		updates: {
			summary?: string;
			description?: string;
			assignee?: string;
			priority?: string;
			labels?: string[];
			fields?: Record<string, unknown>;
		},
	): Promise<void> {
		try {
			const fields: Record<string, unknown> = {};

			if (updates.summary) {
				fields.summary = updates.summary;
			}
			if (updates.description) {
				fields.description = updates.description;
			}
			if (updates.assignee) {
				fields.assignee = updates.assignee;
			}
			if (updates.priority) {
				fields.priority = { name: updates.priority };
			}
			if (updates.labels) {
				fields.labels = updates.labels;
			}
			if (updates.fields) {
				Object.assign(fields, updates.fields);
			}

			// MCP Atlassian takes fields as a JSON string
			const result = await this.callMcpTool("jira_update_issue", {
				issue_key: issueKey,
				fields: JSON.stringify(fields),
			});

			// Newer MCP Atlassian versions report field update errors in the
			// result instead of failing the tool call
			const failed = (result as { operations_failed?: unknown } | null)
				?.operations_failed;
			if (Array.isArray(failed) && failed.length > 0) {
				throw new Error(
					`MCP tool jira_update_issue failed: ${failed.map(String).join("; ")}`,
				);
			}

			logger.info({ issueKey, updates }, "Updated Jira issue");
		} catch (error) {
			if (this.silentMode) {
				logger.debug(
					{
						issueKey,
						err: error instanceof Error ? error.message : String(error),
					},
					"Failed to update Jira issue",
				);
			} else {
				logger.error(
					{ error, issueKey, updates },
					"Failed to update Jira issue",
				);
			}
			throw error;
		}
	}

	/**
	 * Get available transitions for an issue
	 */
	async getTransitions(issueKey: string): Promise<JiraTransition[]> {
		try {
			const result = await this.callMcpTool("jira_get_transitions", {
				issue_key: issueKey,
			});

			// Handle different response formats from MCP server
			let transitions: Array<{
				id: string | number;
				name: string;
				to?: {
					id: string;
					name: string;
				};
				to_status?: unknown;
			}>;

			if (Array.isArray(result)) {
				// MCP server returns a plain array
				transitions = result;
			} else if (
				result &&
				typeof result === "object" &&
				"transitions" in result
			) {
				// Alternative format with transitions wrapper
				transitions = (result as { transitions: typeof transitions })
					.transitions;
			} else {
				logger.error(
					{ result, issueKey },
					"Unexpected response format from jira_get_transitions",
				);
				throw new Error(
					`Invalid response format from jira_get_transitions for ${issueKey}`,
				);
			}

			// Map to JiraTransition format, providing placeholder 'to' field if missing
			const mapped: JiraTransition[] = transitions.map((t) => {
				return {
					id: String(t.id),
					name: t.name,
					// MCP Atlassian reports the target status as to_status
					to: t.to || {
						id: "",
						// Empty names are matched by transition name instead
						name: typeof t.to_status === "string" ? t.to_status : "",
					},
				};
			});

			logger.debug(
				{ issueKey, count: mapped.length, transitions: mapped },
				"Retrieved Jira transitions",
			);
			return mapped;
		} catch (error) {
			if (this.silentMode) {
				logger.debug(
					{
						issueKey,
						err: error instanceof Error ? error.message : String(error),
					},
					"Failed to get Jira transitions",
				);
			} else {
				logger.error({ error, issueKey }, "Failed to get Jira transitions");
			}
			throw error;
		}
	}

	/**
	 * Transition an issue to a new status
	 */
	async transitionIssue(
		issueKey: string,
		transitionId: string,
		options?: {
			comment?: string;
			fields?: Record<string, unknown>;
		},
	): Promise<void> {
		try {
			const input: Record<string, unknown> = {
				issue_key: issueKey,
				transition_id: transitionId,
			};

			if (options?.comment) {
				input.comment = options.comment;
			}
			if (options?.fields) {
				// MCP Atlassian takes fields as a JSON string
				input.fields = JSON.stringify(options.fields);
			}

			await this.callMcpTool("jira_transition_issue", input);
			logger.info({ issueKey, transitionId }, "Transitioned Jira issue");
		} catch (error) {
			if (this.silentMode) {
				logger.debug(
					{
						issueKey,
						transitionId,
						err: error instanceof Error ? error.message : String(error),
					},
					"Failed to transition Jira issue",
				);
			} else {
				logger.error(
					{ error, issueKey, transitionId },
					"Failed to transition Jira issue",
				);
			}
			throw error;
		}
	}

	/**
	 * Add a comment to an issue
	 */
	async addComment(issueKey: string, comment: string): Promise<void> {
		try {
			await this.callMcpTool("jira_add_comment", {
				issue_key: issueKey,
				comment,
			});
			logger.info({ issueKey }, "Added comment to Jira issue");
		} catch (error) {
			logger.error({ error, issueKey }, "Failed to add comment to Jira issue");
			throw error;
		}
	}

	/**
	 * Search for Jira users by name or email
	 */
	async searchUsers(query: string): Promise<
		Array<{
			displayName: string;
			emailAddress?: string;
			accountId: string;
		}>
	> {
		try {
			// Use jira_search_user MCP tool with CQL query
			const cql = `user.fullname ~ "${query.replace(/"/g, '\\"')}"`;
			const result = (await this.callMcpTool("jira_search_user", {
				query: cql,
				limit: 10,
			})) as {
				results: Array<{
					user: {
						displayName: string;
						emailAddress?: string;
						accountId: string;
					};
				}>;
			};

			logger.debug(
				{ query, count: result.results.length },
				"Searched Jira users",
			);
			return result.results.map((r) => r.user);
		} catch (error) {
			logger.error({ error, query }, "Failed to search Jira users");
			throw error;
		}
	}

	/**
	 * Resolve a user identifier (displayName, email, or accountId) to a Jira account ID
	 * This handles cases where the mapping config stores displayNames or emails instead of account IDs
	 */
	async resolveUserToAccountId(userIdentifier: string): Promise<string | null> {
		try {
			// If it looks like an account ID already (format: 557058:xxx or 5-digit string), return it
			if (
				/^[0-9a-f]{24}$/.test(userIdentifier) ||
				/^[0-9]{5,}:[a-f0-9-]+$/.test(userIdentifier)
			) {
				logger.debug(
					{ userIdentifier },
					"User identifier appears to be an account ID already",
				);
				return userIdentifier;
			}

			// Try to search for the user
			const users = await this.searchUsers(userIdentifier);

			if (users.length === 0) {
				logger.warn(
					{ userIdentifier },
					"No Jira user found matching identifier",
				);
				return null;
			}

			// If we get an exact match by displayName or email, use that
			const exactMatch = users.find(
				(u) =>
					u.displayName === userIdentifier || u.emailAddress === userIdentifier,
			);

			if (exactMatch) {
				logger.debug(
					{ userIdentifier, accountId: exactMatch.accountId },
					"Resolved user identifier to account ID (exact match)",
				);
				return exactMatch.accountId;
			}

			// Otherwise, take the first result (fuzzy match)
			const firstMatch = users[0];
			logger.debug(
				{
					userIdentifier,
					accountId: firstMatch.accountId,
					displayName: firstMatch.displayName,
				},
				"Resolved user identifier to account ID (first match)",
			);
			return firstMatch.accountId;
		} catch (error) {
			logger.error(
				{ error, userIdentifier },
				"Failed to resolve user to account ID",
			);
			return null;
		}
	}

	/**
	 * Create a new Jira issue
	 */
	async createIssue(
		projectKey: string,
		issueType: string,
		summary: string,
		options?: {
			description?: string;
			assignee?: string;
			priority?: string;
			labels?: string[];
			components?: string;
			fields?: Record<string, unknown>;
		},
	): Promise<JiraIssue> {
		try {
			const input: Record<string, unknown> = {
				project_key: projectKey,
				issue_type: issueType,
				summary,
			};

			if (options?.description) {
				input.description = options.description;
			}
			if (options?.assignee) {
				input.assignee = options.assignee;
			}
			if (options?.components) {
				input.components = options.components;
			}
			const additionalFields: Record<string, unknown> = {
				...(options?.priority ? { priority: { name: options.priority } } : {}),
				...(options?.labels ? { labels: options.labels } : {}),
				...options?.fields,
			};
			// MCP Atlassian takes additional_fields as a JSON string
			if (Object.keys(additionalFields).length > 0) {
				input.additional_fields = JSON.stringify(additionalFields);
			}

			const result = await this.callMcpTool("jira_create_issue", input);

			// Validate response structure
			if (!result || typeof result !== "object") {
				logger.error(
					{ result, projectKey, issueType },
					"Invalid response from jira_create_issue: not an object",
				);
				throw new Error(
					`Invalid response from jira_create_issue: expected object, got ${typeof result}`,
				);
			}

			// MCP Atlassian wraps the created issue as { message, issue } in the
			// flat shape jira_get_issue returns; the REST shape has key, id and fields
			const wrapped = result as { issue?: unknown };
			const typedResult = (
				wrapped.issue && typeof wrapped.issue === "object"
					? wrapped.issue
					: result
			) as {
				key?: string;
				id?: string;
				summary?: string;
				description?: string;
				status?: { name?: string } | null;
				issue_type?: { name?: string } | null;
				created?: string;
				updated?: string;
				fields?: {
					summary?: string;
					description?: string;
					status?: { name?: string };
					issuetype?: { name?: string };
					created?: string;
					updated?: string;
					[key: string]: unknown;
				};
				[key: string]: unknown;
			};

			// Validate required fields
			if (!typedResult.key || !typedResult.id) {
				logger.error(
					{ result, projectKey },
					"Invalid response: missing key or id",
				);
				throw new Error(
					"Invalid response from jira_create_issue: missing required fields (key, id)",
				);
			}

			const fields = typedResult.fields;
			const issue: JiraIssue = {
				key: typedResult.key,
				id: typedResult.id,
				summary: fields?.summary || typedResult.summary || summary, // Fallback to input summary
				description: fields?.description ?? typedResult.description,
				status: fields?.status?.name || typedResult.status?.name || "Unknown",
				issueType:
					fields?.issuetype?.name || typedResult.issue_type?.name || issueType, // Fallback to input issueType
				created:
					fields?.created || typedResult.created || new Date().toISOString(),
				updated:
					fields?.updated || typedResult.updated || new Date().toISOString(),
				fields: fields ?? typedResult,
			};

			logger.info(
				{ issueKey: issue.key, projectKey, issueType },
				"Created Jira issue",
			);
			return issue;
		} catch (error) {
			logger.error(
				{ error, projectKey, issueType, summary },
				"Failed to create Jira issue",
			);
			throw error;
		}
	}
}

/** Upper bound on paginated Agile results, guarding against endless paging */
const MAX_AGILE_RESULTS = 5000;

/**
 * List items of an Agile tool result: a plain array (MCP Atlassian) or an
 * Agile API page ({ values: [...] })
 */
function agileValues(result: unknown): unknown[] {
	if (Array.isArray(result)) return result;
	const values = (result as { values?: unknown } | null)?.values;
	return Array.isArray(values) ? values : [];
}

/**
 * Parse text as a JSON object or array; undefined when it is not one
 */
function parseJsonObject(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
	try {
		const parsed = JSON.parse(trimmed);
		return parsed !== null && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Error text of a JSON error payload ({ error }, { errorMessages, errors }),
 * or null when the payload is a regular result
 */
export function getJsonErrorText(json: unknown): string | null {
	if (!json || typeof json !== "object" || Array.isArray(json)) return null;
	const obj = json as Record<string, unknown>;
	if (typeof obj.error === "string" && obj.error) return obj.error;
	const messages: string[] = [];
	if (Array.isArray(obj.errorMessages)) {
		messages.push(...obj.errorMessages.map(String));
	}
	if (
		obj.errors &&
		typeof obj.errors === "object" &&
		!Array.isArray(obj.errors)
	) {
		for (const [field, message] of Object.entries(obj.errors)) {
			messages.push(`${field}: ${String(message)}`);
		}
	}
	return messages.length > 0 ? messages.join("; ") : null;
}
