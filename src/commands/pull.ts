import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BacklogClient, type BacklogTask } from "../integrations/backlog.ts";
import {
	DEFAULT_SEARCH_ALL_LIMIT,
	JiraClient,
	type JiraClientOptions,
	type JiraIssue,
} from "../integrations/jira.ts";
import { FrontmatterStore } from "../state/store.ts";
import {
	autoDiscoverAndSaveMapping,
	mapJiraUserToBacklog,
} from "../utils/assignee-mapping.ts";
import {
	buildMappedFieldUpdates,
	type FieldMapping,
	hasMappedFieldUpdates,
	isCoreOverrideTarget,
	loadFieldMappings,
	loadSprintMapping,
	type MappedCliUpdates,
	readTaskFrontmatter,
	type SprintMapping,
} from "../utils/field-mapping.ts";
import {
	getTaskFilePath,
	updateFrontmatterFields,
	updateJiraMetadata,
} from "../utils/frontmatter.ts";
import { formatIdPair, resolveTaskArgs } from "../utils/id-resolver.ts";
import { getJiraClientOptions } from "../utils/jira-config.ts";
import { logger } from "../utils/logger.ts";
import {
	recordMatchingSnapshots,
	recordSyncedSnapshots,
} from "../utils/mapped-field-sync.ts";
import {
	backlogDescriptionForJira,
	comparePayloads,
	computeHash,
	criterionMatchKey,
	type Formatting,
	type NormalizedPayload,
	normalizeBacklogTask,
	normalizeJiraIssue,
	readAcceptanceCriteria,
	sameDescriptionWords,
	stripAcceptanceCriteriaFromDescription,
} from "../utils/normalizer.ts";
import { getIssueParent } from "../utils/parent-payload.ts";
import {
	createParentSyncContext,
	orderByParent,
	type ParentSyncContext,
	parentNeedsPull,
	pullTaskParent,
} from "../utils/parent-sync.ts";
import { mapJiraPriorityToBacklog } from "../utils/priority-mapping.ts";
import {
	applySprintPullScope,
	createSprintPullContext,
	pullTaskSprint,
	refreshRegisteredSprints,
	type SprintPullContext,
	sprintNeedsPull,
} from "../utils/sprint-pull.ts";
import { mapJiraStatusToBacklog } from "../utils/status-mapping.ts";
import { classifySyncState } from "../utils/sync-state.ts";
import { recordParentProblem, taskFileId } from "../utils/task-parents.ts";
import { sanitizeTitle } from "../utils/title-sanitizer.ts";

/** Placeholder task ID a dry-run import reports */
const DRY_RUN_TASK_PREFIX = "dry-run-";

export interface PullOptions {
	taskIds?: string[];
	all?: boolean;
	import?: boolean;
	jql?: string;
	force?: boolean;
	/**
	 * Resolve a conflict in Jira's favour (sync's prefer-jira): as force, the
	 * task is pulled whatever its state, but only the fields changed on
	 * either side since the last sync are written. A field neither side
	 * changed keeps the task's text, even where Jira reads it back in
	 * another formatting.
	 */
	preferJira?: boolean;
	dryRun?: boolean;
	verbose?: boolean;
	/**
	 * Sprint pull state shared across calls (sync pulls tasks one at a time
	 * in parallel and must not create a sprint's milestone twice); created
	 * per call when omitted
	 */
	sprintContext?: SprintPullContext | null;
	/**
	 * Parent sync state shared across calls (sync collects its warnings);
	 * created per call when omitted
	 */
	parentContext?: ParentSyncContext | null;
	/**
	 * Jira client shared across calls (sync pulls tasks one at a time in
	 * parallel and must not start an MCP server for each); left open for its
	 * owner. Created and closed per call when omitted
	 */
	jira?: JiraClient;
}

export interface PullResult {
	success: boolean;
	pulled: string[];
	imported: string[];
	/** Each imported task with the Jira issue it was imported from */
	importedLinks: Array<{ taskId: string; jiraKey: string }>;
	failed: Array<{ taskId: string; error: string }>;
	skipped: string[];
	/**
	 * Tasks whose sides already held the same content but whose snapshots
	 * were stale: snapshots refreshed (not under --dry-run), nothing pulled
	 */
	rebaselined: string[];
	/**
	 * Rebaselined tasks whose Jira side was only read differently, by a
	 * reader other than the one that wrote its snapshot (an MCP Atlassian
	 * upgrade, see JIRA_READER)
	 */
	readerRebaselined: string[];
	/** Problems that did not fail a task (e.g. sprint milestone updates) */
	warnings: string[];
}

/**
 * Pull Jira issues to Backlog tasks
 * Updates existing mapped tasks via CLI only (no direct file writes)
 */
export async function pull(options: PullOptions = {}): Promise<PullResult> {
	// Set log level based on verbose flag
	const originalLevel = logger.level;
	if (!options.verbose) {
		logger.level = "error"; // Suppress info/debug logs in non-verbose mode
	}

	logger.info({ options }, "Starting pull operation");

	// Validate field mappings up front so config errors are reported clearly
	let fieldMappings: FieldMapping[];
	let sprintMapping: SprintMapping | null;
	try {
		fieldMappings = loadFieldMappings();
		sprintMapping = loadSprintMapping();
	} catch (error) {
		logger.level = originalLevel;
		throw error;
	}

	const store = new FrontmatterStore();
	const backlog = new BacklogClient();
	const jira =
		options.jira ??
		new JiraClient({
			...getJiraClientOptions(),
			// The MCP server's startup banner and logs only with --verbose
			silentMode: !options.verbose,
		});

	const result: PullResult = {
		success: true,
		pulled: [],
		imported: [],
		importedLinks: [],
		failed: [],
		skipped: [],
		rebaselined: [],
		readerRebaselined: [],
		warnings: [],
	};

	let sprints: SprintPullContext | null = null;
	let warningsFrom = 0;
	const parents =
		options.parentContext !== undefined
			? options.parentContext
			: createParentSyncContext(jira, store, { dryRun: options.dryRun });
	try {
		sprints =
			options.sprintContext !== undefined
				? options.sprintContext
				: await createSprintPullContext(
						sprintMapping,
						{ jira, backlog },
						{ dryRun: options.dryRun },
					);
		if (sprints && options.sprintContext) {
			// The shared context's client may differ from this call's
			jira.includeIssueFields([sprints.sprintFieldId]);
		}
		warningsFrom = sprints?.warnings.length ?? 0;
		// Bulk pulls also bring milestones of registered sprints in step with
		// the board; pulls of given tasks (as from sync) reconcile only the
		// sprints of those tasks
		if (sprints && !options.taskIds?.length) {
			try {
				await refreshRegisteredSprints(sprints);
			} catch (error) {
				sprints.warnings.push(
					`Could not refresh sprints of board ${sprints.mapping.boardId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		// Get list of tasks to pull and issues to import; given IDs may be
		// Jira keys of linked tasks
		const requested = options.taskIds?.length
			? resolveTaskArgs(options.taskIds, store)
			: null;
		for (const { input, error } of requested?.errors ?? []) {
			result.failed.push({ taskId: input, error });
			result.success = false;
		}
		const { mapped, unmapped, warnings, parentOf } = requested
			? { mapped: requested.taskIds, unmapped: [], warnings: [] }
			: await getTaskIds(options, backlog, jira, store, sprints, parents);
		result.warnings.push(...(warnings ?? []));

		logger.info(
			{ mappedCount: mapped.length, unmappedCount: unmapped.length },
			"Tasks to process",
		);

		// First, import unmapped issues if in import mode
		if (options.import && unmapped.length > 0) {
			logger.info({ count: unmapped.length }, "Importing unmapped issues");
			// Parents are imported before their children, so children can be
			// created under the tasks their parents become
			const groups = parents
				? orderByParent(unmapped, parentOf ?? new Map())
				: [unmapped];
			const batchSize = 10;
			const batches = groups.flatMap((group) => {
				const slices: string[][] = [];
				for (let i = 0; i < group.length; i += batchSize) {
					slices.push(group.slice(i, i + batchSize));
				}
				return slices;
			});
			for (const batch of batches) {
				const promises = batch.map(async (jiraKey) => {
					try {
						const taskId = await importJiraIssue(jiraKey, {
							store,
							backlog,
							jira,
							fieldMappings,
							sprints,
							parents,
							dryRun: options.dryRun || false,
						});

						result.imported.push(taskId);
						result.importedLinks.push({ taskId, jiraKey });
						logger.info({ taskId, jiraKey }, "Successfully imported issue");
					} catch (error) {
						const errorMsg =
							error instanceof Error ? error.message : String(error);
						result.failed.push({ taskId: jiraKey, error: errorMsg });
						logger.error(
							{ jiraKey, error: errorMsg },
							"Failed to import issue",
						);
						result.success = false;
					}
				});

				await Promise.all(promises);
			}
		}

		// Then, pull mapped tasks
		if (mapped.length > 0) {
			logger.info({ count: mapped.length }, "Pulling mapped tasks");
			const batchSize = 10;
			for (let i = 0; i < mapped.length; i += batchSize) {
				const batch = mapped.slice(i, i + batchSize);
				const promises = batch.map(async (taskId) => {
					try {
						const outcome = await pullTask(taskId, {
							store,
							backlog,
							jira,
							fieldMappings,
							sprints,
							parents,
							force: options.force || false,
							preferJira: options.preferJira || false,
							dryRun: options.dryRun || false,
						});

						if (outcome === "rebaselined" || outcome === "reader-rebaselined") {
							result.rebaselined.push(taskId);
							if (outcome === "reader-rebaselined") {
								result.readerRebaselined.push(taskId);
							}
						} else if (outcome === "skipped") {
							result.skipped.push(taskId);
						} else {
							result.pulled.push(taskId);
							logger.info({ taskId }, "Successfully pulled task");
						}
					} catch (error) {
						const errorMsg =
							error instanceof Error ? error.message : String(error);
						result.failed.push({ taskId, error: errorMsg });
						logger.error({ taskId, error: errorMsg }, "Failed to pull task");
						result.success = false;
					}
				});

				await Promise.all(promises);
			}
		}

		store.logOperation(
			"pull",
			null,
			null,
			result.success ? "success" : "partial",
			JSON.stringify(result),
		);
	} finally {
		if (sprints) result.warnings.push(...sprints.warnings.slice(warningsFrom));
		// A shared context's warnings are reported by its owner
		if (parents && options.parentContext === undefined) {
			result.warnings.push(...parents.warnings);
		}
		store.close();
		if (!options.jira) await jira.close();
		// Restore original log level
		logger.level = originalLevel;
	}

	logger.info({ result }, "Pull operation completed");
	return result;
}

/**
 * One line per imported issue for the pull summary: "TASK-5 ⇄ CR2-80", or
 * the issue alone in a dry run (no task is created)
 */
export function formatImportedLines(result: PullResult): string[] {
	return [...result.importedLinks]
		.sort((a, b) =>
			a.jiraKey.localeCompare(b.jiraKey, undefined, { numeric: true }),
		)
		.map(({ taskId, jiraKey }) =>
			taskId.startsWith(DRY_RUN_TASK_PREFIX)
				? `${jiraKey} (dry run: would import)`
				: formatIdPair(taskId, jiraKey),
		);
}

/**
 * Get list of task IDs to pull
 * Returns { mapped: taskIds, unmapped: jiraKeys }
 */
async function getTaskIds(
	options: PullOptions,
	backlog: BacklogClient,
	jira: JiraClient,
	store: FrontmatterStore,
	sprints: SprintPullContext | null,
	parents: ParentSyncContext | null,
): Promise<{
	mapped: string[];
	unmapped: string[];
	warnings?: string[];
	/** Jira parent of each unmapped issue (import only) */
	parentOf?: Map<string, string | null>;
}> {
	if (options.all) {
		// Get all tasks that have mappings
		const mappings = store.getAllMappings();
		return { mapped: Array.from(mappings.keys()), unmapped: [] };
	}

	// Import mode: fetch Jira issues via JQL
	if (options.import) {
		return await getIssuesForImport(
			options,
			jira,
			store,
			sprints?.mapping ?? null,
			parents !== null,
		);
	}

	// Default: get tasks that need pull (changed on Jira side)
	const mappings = store.getAllMappings();
	const needsPull: string[] = [];

	for (const [taskId, jiraKey] of mappings) {
		try {
			const task = await backlog.getTask(taskId);
			const issue = await jira.getIssue(jiraKey);

			const backlogPayload = normalizeBacklogTask(task);
			const jiraPayload = normalizeJiraIssue(issue);
			const backlogHash = computeHash(backlogPayload);
			const jiraHash = computeHash(jiraPayload);

			const snapshots = store.getSnapshots(taskId);
			const state = classifySyncState(
				backlogHash,
				jiraHash,
				snapshots.backlog,
				snapshots.jira,
				{ backlog: backlogPayload, jira: jiraPayload },
				{ backlogJiraDescription: backlogDescriptionForJira(task) },
			);

			if (
				state.state === "NeedsPull" ||
				// Matching content with stale snapshots is rebaselined
				state.rebaseline ||
				// Sprint changes are not part of the synced payload
				(state.state === "InSync" &&
					sprints &&
					sprintNeedsPull(sprints, taskId, issue)) ||
				// A Jira parent linked to a task since the last pull
				(state.state === "InSync" &&
					parents &&
					parentNeedsPull(parents, task, issue, snapshots.backlog))
			) {
				needsPull.push(taskId);
			}
		} catch (error) {
			logger.warn({ taskId, jiraKey, error }, "Failed to check sync state");
		}
	}

	return { mapped: needsPull, unmapped: [] };
}

/**
 * Get Jira issues for import using JQL filter
 */
async function getIssuesForImport(
	options: PullOptions,
	jira: JiraClient,
	store: FrontmatterStore,
	sprintMapping: SprintMapping | null,
	withParents: boolean,
): Promise<{
	mapped: string[];
	unmapped: string[];
	warnings?: string[];
	parentOf: Map<string, string | null>;
}> {
	// Get JQL from options or config
	let jql = options.jql;
	let configProjectKey: string | undefined;

	if (!jql) {
		// Try to load from config
		try {
			const configPath = join(process.cwd(), ".backlog-jira", "config.json");
			if (existsSync(configPath)) {
				const config = JSON.parse(readFileSync(configPath, "utf-8"));
				jql = config.jira?.jqlFilter;
				configProjectKey = config.jira?.projectKey;
			}
		} catch (error) {
			logger.warn({ error }, "Failed to load JQL from config");
		}
	}

	if (!jql) {
		// Default JQL: project = PROJECTKEY
		const projectKey = configProjectKey || process.env.JIRA_PROJECT;
		if (projectKey) {
			jql = `project = ${projectKey} ORDER BY created DESC`;
		} else {
			throw new Error(
				"No JQL filter provided. Use --jql, or set the import filter with 'backlog-jira configure --step filter'",
			);
		}
	}

	// pullScope "open" limits pulled issues to open sprints
	jql = applySprintPullScope(jql, sprintMapping);

	logger.info({ jql }, "Fetching Jira issues for import");

	// Search for issues, page by page
	const result = await jira.searchAllIssues(jql, {
		limit: DEFAULT_SEARCH_ALL_LIMIT,
		parents: withParents,
	});
	logger.info(
		{ count: result.issues.length, truncated: result.truncated },
		"Found Jira issues",
	);
	const warnings = result.truncated
		? [
				`More than ${DEFAULT_SEARCH_ALL_LIMIT} Jira issues match the import filter; only the first ${DEFAULT_SEARCH_ALL_LIMIT} were processed. Narrow the filter (--jql) to import the rest.`,
			]
		: [];

	// Separate mapped and unmapped issues
	const mapped: string[] = [];
	const unmapped: string[] = [];
	const parentOf = new Map<string, string | null>();

	for (const issue of result.issues) {
		const mapping = store.getMappingByJiraKey(issue.key);
		if (mapping) {
			// Already mapped - will be pulled
			mapped.push(mapping.backlogId);
		} else {
			// Unmapped - will be imported
			unmapped.push(issue.key);
			parentOf.set(issue.key.toUpperCase(), getIssueParent(issue)?.key ?? null);
		}
	}

	logger.info(
		{ mappedCount: mapped.length, unmappedCount: unmapped.length },
		"Categorized issues for import",
	);

	return { mapped, unmapped, warnings, parentOf };
}

/**
 * Get a list of unique assignees from existing Backlog tasks
 * This is used for automatic assignee discovery
 */
async function getAvailableBacklogAssignees(
	backlog: BacklogClient,
): Promise<string[]> {
	try {
		const tasks = await backlog.listTasks();
		const assignees = new Set<string>();

		for (const task of tasks) {
			if (task.assignee) {
				assignees.add(task.assignee);
			}
		}

		logger.debug(
			{ count: assignees.size, assignees: Array.from(assignees) },
			"Retrieved available Backlog assignees for auto-discovery",
		);

		return Array.from(assignees);
	} catch (error) {
		logger.warn(
			{ error },
			"Failed to retrieve Backlog assignees for auto-discovery",
		);
		return [];
	}
}

/**
 * Pull a single Jira issue to Backlog task
 */
async function pullTask(
	taskId: string,
	context: {
		store: FrontmatterStore;
		backlog: BacklogClient;
		jira: JiraClient;
		fieldMappings: FieldMapping[];
		sprints: SprintPullContext | null;
		parents: ParentSyncContext | null;
		force: boolean;
		preferJira?: boolean;
		dryRun: boolean;
	},
): Promise<"pulled" | "rebaselined" | "reader-rebaselined" | "skipped"> {
	const { store, backlog, jira, fieldMappings, sprints, parents, dryRun } =
		context;
	const preferJira = context.preferJira === true && !context.force;
	// Sprints and parents are pulled as under --force when resolving a conflict
	const force = context.force || preferJira;

	// Get mapping
	const mapping = store.getMapping(taskId);
	logger.info({ taskId, mapping }, "Retrieved mapping from store");
	if (!mapping) {
		throw new Error(`No Jira mapping found for task ${taskId}`);
	}

	// Get current state
	const task = await backlog.getTask(taskId);
	logger.info(
		{ mappingJiraKey: mapping.jiraKey, mappingKeys: Object.keys(mapping) },
		"Accessing mapping.jiraKey",
	);
	const issue = await jira.getIssue(mapping.jiraKey);

	const backlogPayload = normalizeBacklogTask(task);
	const jiraPayload = normalizeJiraIssue(issue);
	const backlogHash = computeHash(backlogPayload);
	const jiraHash = computeHash(jiraPayload);

	// The fields to write: under --force, every field whose text differs
	// from the task's. Otherwise only those Jira changed since its snapshot
	// (by their words, see descriptionKey), so a field Jira only reads back
	// in another formatting keeps the task's text.
	const snapshots = store.getSnapshots(taskId);
	let updateOptions: BacklogUpdateOptions = { formatting: "exact" };
	if (!context.force) {
		const jiraBase = parsePayload(snapshots.jira?.payload);
		const backlogBase = parsePayload(snapshots.backlog?.payload);
		const fields = jiraBase
			? new Set(comparePayloads(jiraPayload, jiraBase, "words"))
			: undefined;
		if (fields && preferJira && backlogBase) {
			// Fields changed in Backlog are reverted to Jira's
			for (const f of comparePayloads(backlogPayload, backlogBase)) {
				fields.add(f);
			}
		}
		updateOptions = { formatting: "words", fields };
	}

	// Check sync state unless force is enabled
	if (!force) {
		const state = classifySyncState(
			backlogHash,
			jiraHash,
			snapshots.backlog,
			snapshots.jira,
			{ backlog: backlogPayload, jira: jiraPayload },
			{ backlogJiraDescription: backlogDescriptionForJira(task) },
		);

		if (state.state === "Conflict") {
			throw new Error(
				`Conflict detected. Use --force to override or run 'backlog-jira sync' to resolve`,
			);
		}

		if (state.state === "NeedsPush") {
			// Jira changed nothing to pull, and the task's changes are pushed
			logger.info({ taskId }, "Changed in Backlog only; nothing to pull");
			return "skipped";
		}

		if (state.state === "InSync") {
			// Sprint changes are not part of the synced payload
			if (sprints) await pullSprint(sprints, taskId, issue, force);
			// Nor is a Jira parent that has been linked to a task since
			if (
				parents &&
				parentNeedsPull(parents, task, issue, snapshots.backlog) &&
				pullTaskParent(parents, taskId, task, issue).changed &&
				!dryRun
			) {
				const updatedTask = await backlog.getTask(taskId);
				const updatedPayload = normalizeBacklogTask(updatedTask);
				store.setSnapshot(
					taskId,
					"backlog",
					computeHash(updatedPayload),
					updatedPayload,
				);
				store.setSnapshot(taskId, "jira", jiraHash, jiraPayload);
				logger.info({ taskId }, "Pulled task parent");
				return "pulled";
			}
			if (state.rebaseline) {
				// Same content on both sides: only the snapshots were stale
				if (!dryRun) {
					recordMatchingSnapshots(store, taskId, {
						backlog: backlogPayload,
						jira: jiraPayload,
					});
				}
				logger.info(
					{ taskId, jiraReread: state.jiraReread },
					"Matching content; snapshots refreshed",
				);
				return state.jiraReread === "reader"
					? "reader-rebaselined"
					: "rebaselined";
			}
			logger.info({ taskId }, "Task already in sync, skipping");
			return "pulled";
		}
	}

	// Build CLI updates from Jira issue
	// Extract project key from Jira issue key (format: PROJECT-123)
	const projectKey = issue.key.split("-")[0];

	// Attempt auto-discovery for assignee if no mapping exists
	if (issue.assignee && !mapJiraUserToBacklog(issue.assignee)) {
		logger.info(
			{ taskId, jiraAssignee: issue.assignee },
			"No explicit mapping found for Jira user during pull, attempting auto-discovery...",
		);

		const availableAssignees = await getAvailableBacklogAssignees(backlog);
		if (availableAssignees.length > 0) {
			const discovered = autoDiscoverAndSaveMapping(
				issue.assignee,
				availableAssignees,
			);

			if (discovered) {
				logger.info(
					{ taskId, jiraAssignee: issue.assignee, backlogAssignee: discovered },
					"Successfully auto-discovered and saved assignee mapping during pull",
				);
			} else {
				logger.debug(
					{ taskId, jiraAssignee: issue.assignee },
					"No suitable match found during auto-discovery",
				);
			}
		}
	}

	const updates = buildBacklogUpdates(
		issue,
		task,
		projectKey,
		fieldMappings,
		updateOptions,
	);
	const mappedUpdates = buildMappedFieldUpdates(
		issue,
		readTaskFrontmatter(taskId),
		fieldMappings,
	);
	Object.assign(updates, mappedUpdates.cli);

	if (dryRun) {
		logger.info(
			{ taskId, updates, frontmatter: mappedUpdates.frontmatter },
			"DRY RUN: Would update Backlog task",
		);
		if (sprints) await pullSprint(sprints, taskId, issue);
		if (parents) pullTaskParent(parents, taskId, task, issue);
	} else {
		// Apply updates via Backlog CLI
		if (Object.keys(updates).length > 0) {
			await backlog.updateTask(taskId, updates);
		}

		// Plugin-owned frontmatter fields are written after the CLI edit,
		// which may rewrite the task file
		applyMappedFrontmatter(taskId, issue, fieldMappings);

		if (sprints) await pullSprint(sprints, taskId, issue, force);

		// The parent_task_id line is written last, directly
		const parent = parents
			? pullTaskParent(parents, taskId, task, issue)
			: null;

		// Update snapshots with freshly updated data
		const updatedTask = await backlog.getTask(taskId);
		const updatedPayload = normalizeBacklogTask(updatedTask);
		recordSyncedSnapshots(
			store,
			taskId,
			{
				backlog: updatedPayload,
				jira: normalizeJiraIssue(issue),
			},
			"jira",
			fieldMappings,
		);
		if (parent && !parent.applied) {
			// The task keeps its parent: its snapshot is itself, so the unpulled
			// Jira parent is not seen as a Backlog change to push
			store.setSnapshot(
				taskId,
				"backlog",
				computeHash(updatedPayload),
				updatedPayload,
			);
		}

		store.updateSyncState(taskId, {
			lastSyncAt: new Date().toISOString(),
		});

		// Update frontmatter with Jira metadata
		try {
			const filePath = getTaskFilePath(taskId);
			const jiraUrl = process.env.JIRA_URL
				? `${process.env.JIRA_URL}/browse/${mapping.jiraKey}`
				: undefined;

			updateJiraMetadata(filePath, {
				jiraKey: mapping.jiraKey,
				jiraUrl,
				jiraLastSync: new Date().toISOString(),
				jiraSyncState: "InSync",
			});

			logger.debug(
				{ taskId, jiraKey: mapping.jiraKey },
				"Updated frontmatter with Jira metadata",
			);
		} catch (error) {
			logger.error(
				{ taskId, error },
				"Failed to update frontmatter, but pull was successful",
			);
		}

		logger.info(
			{ taskId, jiraKey: mapping.jiraKey },
			"Updated Backlog task from Jira",
		);
	}
	return "pulled";
}

/**
 * Apply an issue's sprint to its task; a failure is reported as a warning
 * so the rest of the task still pulls
 */
async function pullSprint(
	sprints: SprintPullContext,
	taskId: string,
	issue: JiraIssue,
	force = false,
): Promise<void> {
	try {
		await pullTaskSprint(sprints, taskId, issue, { force });
	} catch (error) {
		sprints.warnings.push(
			`${taskId}: sprint not pulled: ${error instanceof Error ? error.message : String(error)}`,
		);
		logger.warn({ taskId, error }, "Failed to pull sprint");
	}
}

/** A snapshot's payload, or null when there is none or it cannot be read */
function parsePayload(payload: string | undefined): NormalizedPayload | null {
	if (!payload) return null;
	try {
		return JSON.parse(payload) as NormalizedPayload;
	} catch {
		return null;
	}
}

/** Which fields buildBacklogUpdates writes, and how it compares them */
export interface BacklogUpdateOptions {
	/**
	 * Payload fields to write (see comparePayloads); every field when omitted.
	 * A pull passes the fields Jira changed since its snapshot.
	 */
	fields?: ReadonlySet<string>;
	/**
	 * How the description and criteria are compared with the task's to
	 * decide whether to write them: "words" (the default) leaves them as
	 * they are when only their formatting differs (see descriptionKey);
	 * "exact" writes them whenever their text differs (--force, or fields
	 * already chosen). The text written is always Jira's own.
	 */
	formatting?: Formatting;
}

/**
 * Build Backlog CLI updates from Jira issue
 * Returns updates compatible with BacklogClient.updateTask()
 */
export function buildBacklogUpdates(
	issue: JiraIssue,
	currentTask: BacklogTask,
	projectKey?: string,
	fieldMappings: FieldMapping[] = [],
	options: BacklogUpdateOptions = {},
): MappedCliUpdates & {
	title?: string;
	description?: string;
	status?: string;
	assignee?: string;
	labels?: string[];
	priority?: string;
	addAc?: string[];
	removeAc?: number[];
	checkAc?: number[];
	uncheckAc?: number[];
} {
	const updates: Record<string, unknown> = {};
	const formatting = options.formatting ?? "words";
	const writes = (field: string) => options.fields?.has(field) ?? true;

	// Core fields replaced by a field mapping (in any direction) are handled
	// by the mapping; the built-in Jira field is then not synced
	const overridden = new Set(
		fieldMappings.map((m) => m.backlog).filter(isCoreOverrideTarget),
	);

	// Summary -> Title (sanitized for YAML safety)
	const sanitizedTitle = sanitizeTitle(issue.summary);
	if (writes("title") && sanitizedTitle !== currentTask.title) {
		updates.title = sanitizedTitle;
	}

	// Description (without AC section - AC synced separately). Jira's text is
	// written as it is; the words comparison only decides whether to write it
	const cleanJiraDesc = stripAcceptanceCriteriaFromDescription(
		issue.description || "",
	);
	const cleanTaskDesc = stripAcceptanceCriteriaFromDescription(
		currentTask.description || "",
	);

	if (
		writes("description") &&
		cleanJiraDesc !== cleanTaskDesc &&
		(formatting === "exact" ||
			!sameDescriptionWords(cleanJiraDesc, cleanTaskDesc))
	) {
		updates.description = cleanJiraDesc;
	}

	// Status (needs mapping from Jira status to Backlog status)
	if (writes("status") && issue.status !== currentTask.status) {
		updates.status = mapJiraStatusToBacklog(issue.status, projectKey);
		logger.debug(
			{
				taskId: currentTask.id,
				from: currentTask.status,
				to: updates.status,
				jiraStatus: issue.status,
			},
			"Mapped Jira status to Backlog status",
		);
	}

	// Assignee (with mapping)
	if (writes("assignee") && issue.assignee) {
		const mappedAssignee = mapJiraUserToBacklog(issue.assignee);

		if (!mappedAssignee) {
			logger.warn(
				{ taskId: currentTask.id, jiraAssignee: issue.assignee },
				"No Backlog assignee mapping found for Jira user. Configure mapping with: backlog-jira map-assignees add",
			);
			// Use Jira assignee directly as fallback
			if (issue.assignee !== currentTask.assignee) {
				updates.assignee = issue.assignee;
			}
		} else if (mappedAssignee !== currentTask.assignee) {
			updates.assignee = mappedAssignee;
			logger.debug(
				{
					taskId: currentTask.id,
					jiraAssignee: issue.assignee,
					backlogAssignee: mappedAssignee,
				},
				"Mapped Jira user to Backlog assignee",
			);
		}
	}

	// Labels
	if (
		writes("labels") &&
		!overridden.has("labels") &&
		issue.labels &&
		JSON.stringify(issue.labels) !== JSON.stringify(currentTask.labels)
	) {
		updates.labels = issue.labels;
	}

	// Priority (needs mapping from Jira priority to Backlog priority)
	if (writes("priority") && issue.priority && !overridden.has("priority")) {
		const mappedPriority = mapJiraPriorityToBacklog(issue.priority);
		if (mappedPriority && mappedPriority !== currentTask.priority) {
			updates.priority = mappedPriority;
			logger.debug(
				{
					taskId: currentTask.id,
					from: currentTask.priority,
					to: mappedPriority,
					jiraPriority: issue.priority,
				},
				"Mapped Jira priority to Backlog priority",
			);
		}
	}

	// Acceptance Criteria synchronization
	const acUpdates = writes("acceptanceCriteria")
		? syncAcceptanceCriteria(issue, currentTask, formatting)
		: {};
	if (acUpdates.addAc && acUpdates.addAc.length > 0) {
		updates.addAc = acUpdates.addAc;
	}
	if (acUpdates.removeAc && acUpdates.removeAc.length > 0) {
		updates.removeAc = acUpdates.removeAc;
	}
	if (acUpdates.checkAc && acUpdates.checkAc.length > 0) {
		updates.checkAc = acUpdates.checkAc;
	}
	if (acUpdates.uncheckAc && acUpdates.uncheckAc.length > 0) {
		updates.uncheckAc = acUpdates.uncheckAc;
	}

	return updates;
}

/**
 * Write mapped Jira values to plugin-owned frontmatter:<key> fields.
 * Compares against the file as it is now, so values dropped by an earlier
 * CLI edit are restored.
 */
function applyMappedFrontmatter(
	taskId: string,
	issue: JiraIssue,
	fieldMappings: FieldMapping[],
): void {
	if (fieldMappings.length === 0) return;

	const { frontmatter } = buildMappedFieldUpdates(
		issue,
		readTaskFrontmatter(taskId),
		fieldMappings,
	);
	if (Object.keys(frontmatter).length > 0) {
		updateFrontmatterFields(getTaskFilePath(taskId), frontmatter);
		logger.debug(
			{ taskId, fields: Object.keys(frontmatter) },
			"Applied mapped frontmatter fields",
		);
	}
}

/**
 * Sync acceptance criteria from Jira to Backlog
 * Returns operations needed to align Backlog AC with Jira AC.
 *
 * Criteria are matched by text (criterionKey). When Jira's text cannot carry
 * ticks (see readAcceptanceCriteria) the task's ticks are kept:
 * - the same criteria: nothing changes, whatever the ticks;
 * - the same criteria with ticks Jira does carry: only the ticks that differ
 *   are checked or unchecked;
 * - criteria added, removed or edited in Jira: the list is replaced, and a
 *   criterion whose text is unchanged keeps the task's text and, when Jira's
 *   ticks are unknown, the task's tick.
 */
function syncAcceptanceCriteria(
	issue: JiraIssue,
	currentTask: BacklogTask,
	formatting: Formatting = "exact",
): {
	addAc?: string[];
	removeAc?: number[];
	checkAc?: number[];
	uncheckAc?: number[];
} {
	// Extract AC from Jira description
	const read = readAcceptanceCriteria(issue.description || "");
	const jiraAc = read.criteria;
	const backlogAc = currentTask.acceptanceCriteria || [];
	const unknown = !read.ticksKnown;
	const key = (text: string) => criterionMatchKey(text, unknown, formatting);

	const addAc: string[] = [];
	const removeAc: number[] = [];
	const checkAc: number[] = [];
	const uncheckAc: number[] = [];

	const sameTexts =
		jiraAc.length === backlogAc.length &&
		jiraAc.every((ac, i) => key(ac.text) === key(backlogAc[i].text));

	if (sameTexts) {
		// Only ticks can differ, and only Jira text that carries them counts
		if (!unknown) {
			for (let i = 0; i < jiraAc.length; i++) {
				if (jiraAc[i].checked === backlogAc[i].checked) continue;
				(jiraAc[i].checked ? checkAc : uncheckAc).push(i + 1);
			}
		}
	} else {
		// Criteria changed in Jira: replace the list. Remove all existing AC
		// (in reverse order to avoid index issues), then add Jira's.
		for (let i = backlogAc.length; i > 0; i--) {
			removeAc.push(i);
		}

		// Criteria Jira still holds unchanged, by text, each matched once
		const unmatched = [...backlogAc];
		jiraAc.forEach((ac, i) => {
			const found = unmatched.findIndex((b) => key(b.text) === key(ac.text));
			const kept = found >= 0 ? unmatched.splice(found, 1)[0] : undefined;
			addAc.push(kept ? kept.text : ac.text);
			const checked = unknown ? (kept?.checked ?? false) : ac.checked;
			// AC indices are 1-based, and they'll be added in order
			if (checked) checkAc.push(i + 1);
		});
	}

	logger.debug(
		{
			taskId: currentTask.id,
			jiraAcCount: jiraAc.length,
			backlogAcCount: backlogAc.length,
			jiraTicksKnown: !unknown,
			operations: {
				addAc: addAc.length,
				removeAc: removeAc.length,
				checkAc: checkAc.length,
				uncheckAc: uncheckAc.length,
			},
		},
		"Syncing acceptance criteria from Jira",
	);

	if (
		addAc.length + removeAc.length + checkAc.length + uncheckAc.length ===
		0
	) {
		return {};
	}
	return { addAc, removeAc, checkAc, uncheckAc };
}

/**
 * Import a Jira issue as a new Backlog task
 * Creates task, maps it, and syncs initial data
 */
async function importJiraIssue(
	jiraKey: string,
	context: {
		store: FrontmatterStore;
		backlog: BacklogClient;
		jira: JiraClient;
		fieldMappings: FieldMapping[];
		sprints: SprintPullContext | null;
		parents: ParentSyncContext | null;
		dryRun: boolean;
	},
): Promise<string> {
	const { store, backlog, jira, fieldMappings, sprints, parents, dryRun } =
		context;

	// Get Jira issue
	const issue = await jira.getIssue(jiraKey);
	logger.info({ jiraKey, summary: issue.summary }, "Importing Jira issue");

	// Extract and normalize acceptance criteria from description
	const normalized = normalizeJiraIssue(issue);
	const acceptanceCriteria = normalized.acceptanceCriteria;
	const cleanDescription = stripAcceptanceCriteriaFromDescription(
		issue.description || "",
	);

	// Extract project key for status mapping
	const projectKey = issue.key.split("-")[0];

	if (dryRun) {
		logger.info(
			{
				jiraKey,
				title: issue.summary,
				status: mapJiraStatusToBacklog(issue.status, projectKey),
				assignee: issue.assignee,
				acCount: acceptanceCriteria.length,
			},
			"DRY RUN: Would import Jira issue",
		);
		return `${DRY_RUN_TASK_PREFIX}${jiraKey}`;
	}

	// Map assignee from Jira to Backlog format
	let mappedAssignee = issue.assignee
		? mapJiraUserToBacklog(issue.assignee)
		: undefined;

	// If no mapping exists, attempt automatic discovery
	if (issue.assignee && !mappedAssignee) {
		logger.info(
			{ jiraKey, jiraAssignee: issue.assignee },
			"No explicit mapping found for Jira user, attempting auto-discovery...",
		);

		// Get available Backlog assignees for matching
		const availableAssignees = await getAvailableBacklogAssignees(backlog);

		if (availableAssignees.length > 0) {
			// Attempt auto-discovery and save mapping if found
			const discovered = autoDiscoverAndSaveMapping(
				issue.assignee,
				availableAssignees,
			);

			if (discovered) {
				mappedAssignee = discovered;
				logger.info(
					{
						jiraKey,
						jiraAssignee: issue.assignee,
						backlogAssignee: discovered,
					},
					"Successfully auto-discovered and saved assignee mapping",
				);
			} else {
				logger.warn(
					{ jiraKey, jiraAssignee: issue.assignee },
					"No suitable match found during auto-discovery. Using Jira identifier as fallback. Configure explicit mapping with: backlog-jira map-assignees add",
				);
			}
		} else {
			logger.warn(
				{ jiraKey, jiraAssignee: issue.assignee },
				"No Backlog assignees available for auto-discovery. Using Jira identifier as fallback.",
			);
		}
	}

	// Built-in priority/labels are not synced when a mapping replaces them
	const overridden = new Set(
		fieldMappings.map((m) => m.backlog).filter(isCoreOverrideTarget),
	);

	// The task is created under the task its Jira parent or epic is linked to
	const jiraParent = parents ? getIssueParent(issue)?.key : undefined;
	const parentTaskId = jiraParent ? parents?.taskForJiraKey(jiraParent) : null;

	// Create Backlog task with sanitized title
	const taskId = await backlog.createTask({
		title: sanitizeTitle(issue.summary),
		description: cleanDescription,
		status: mapJiraStatusToBacklog(issue.status, projectKey),
		assignee: mappedAssignee || issue.assignee,
		labels: overridden.has("labels") ? undefined : issue.labels,
		priority: overridden.has("priority")
			? undefined
			: mapJiraPriorityToBacklog(issue.priority),
		// Add acceptance criteria during creation
		ac: acceptanceCriteria.map((ac) => ac.text),
		...(parentTaskId ? { parent: taskFileId(parentTaskId) } : {}),
	});

	logger.info({ taskId, jiraKey }, "Created Backlog task from Jira issue");

	// If AC have checked states, update them
	const checkedIndices = acceptanceCriteria
		.map((ac, idx) => (ac.checked ? idx + 1 : -1))
		.filter((idx) => idx > 0);

	if (checkedIndices.length > 0) {
		await backlog.updateTask(taskId, {
			checkAc: checkedIndices,
		});
		logger.debug(
			{ taskId, checkedIndices },
			"Updated acceptance criteria checked states",
		);
	}

	// Apply mapped fields (native fields via CLI, then frontmatter fields)
	const mappedUpdates = buildMappedFieldUpdates(
		issue,
		readTaskFrontmatter(taskId),
		fieldMappings,
	);
	if (hasMappedFieldUpdates(mappedUpdates)) {
		if (Object.keys(mappedUpdates.cli).length > 0) {
			await backlog.updateTask(taskId, mappedUpdates.cli);
		}
		applyMappedFrontmatter(taskId, issue, fieldMappings);
		logger.debug({ taskId, jiraKey }, "Applied mapped fields to imported task");
	}

	if (sprints) await pullSprint(sprints, taskId, issue);

	// Create mapping
	store.addMapping(taskId, jiraKey);
	logger.info({ taskId, jiraKey }, "Created mapping");

	// A Jira parent linked to no task is reported; a later pull sets the
	// parent once it is linked
	const parentPending = Boolean(jiraParent && !parentTaskId);
	if (parents && jiraParent && !parentTaskId) {
		const problem = `Jira parent ${jiraParent} is not linked to a Backlog task; import it (backlog-jira pull --import) or link it (backlog-jira map link <task> ${jiraParent}), then pull again`;
		parents.warnings.push(
			`${formatIdPair(taskId, jiraKey)}: imported without its parent: ${problem}`,
		);
		recordParentProblem(taskId, problem);
	}

	// Set initial snapshots
	const task = await backlog.getTask(taskId);
	const backlogPayload = normalizeBacklogTask(task);
	const syncedHash = computeHash(normalizeJiraIssue(issue));
	store.setSnapshot(
		taskId,
		"backlog",
		parentPending ? computeHash(backlogPayload) : syncedHash,
		backlogPayload,
	);
	store.setSnapshot(taskId, "jira", syncedHash, normalizeJiraIssue(issue));

	store.updateSyncState(taskId, {
		lastSyncAt: new Date().toISOString(),
	});

	// Update frontmatter with Jira metadata
	try {
		const filePath = getTaskFilePath(taskId);
		const jiraUrl = process.env.JIRA_URL
			? `${process.env.JIRA_URL}/browse/${jiraKey}`
			: undefined;

		updateJiraMetadata(filePath, {
			jiraKey,
			jiraUrl,
			jiraLastSync: new Date().toISOString(),
			jiraSyncState: "InSync",
		});

		logger.debug({ taskId, jiraKey }, "Updated frontmatter with Jira metadata");
	} catch (error) {
		logger.error(
			{ taskId, error },
			"Failed to update frontmatter, but import was successful",
		);
	}

	logger.info({ taskId, jiraKey }, "Successfully imported Jira issue");
	return taskId;
}
