import { JIRA_READER } from "../integrations/mcp-image.ts";
import type { Snapshot } from "../state/store.ts";
import {
	type FieldMapping,
	type FieldMappingDirection,
	loadFieldMappings,
	loadSprintMapping,
	type SprintMapping,
} from "./field-mapping.ts";
import { logger } from "./logger.ts";
import {
	comparePayloads,
	compareSides,
	computeHash,
	type Formatting,
	type NormalizedPayload,
} from "./normalizer.ts";
import { SPRINT_PAYLOAD_KEY } from "./sprint-payload.ts";

/**
 * Sync state classification
 */
export type SyncState =
	| "InSync" // Both sides match the last snapshot
	| "NeedsPush" // Backlog changed, Jira unchanged
	| "NeedsPull" // Jira changed, Backlog unchanged
	| "Conflict" // Both sides changed
	| "Unknown"; // No snapshot exists yet

export interface SyncStateResult {
	state: SyncState;
	backlogHash: string;
	jiraHash: string;
	baseBacklogHash?: string;
	baseJiraHash?: string;
	changedFields?: string[];
	/**
	 * Set when the snapshots alone would not classify the task InSync but
	 * both sides currently hold the same content (e.g. after a parser or
	 * normalizer change, or the same edit made on both sides): the snapshots
	 * should be refreshed from the current payloads, with nothing written to
	 * Jira or to the task file
	 */
	rebaseline?: boolean;
	/**
	 * Set when the Jira side differs from its snapshot in formatting only
	 * (see descriptionKey), which is not a Jira change: "reader" when the
	 * snapshot was written by another reader (an MCP Atlassian upgrade, see
	 * JIRA_READER) or one not recorded, "formatting" otherwise. With nothing
	 * else changed the task is rebaselined.
	 */
	jiraReread?: "reader" | "formatting";
}

export interface ClassifyOptions {
	fieldMappings?: FieldMapping[];
	sprintMapping?: SprintMapping | null;
	/**
	 * The task's description as push writes it to Jira (see
	 * backlogDescriptionForJira), compared with the Jira description when
	 * checking whether both sides hold the same content
	 */
	backlogJiraDescription?: string;
}

/**
 * Classify the sync state using 3-way merge logic
 *
 * Given current hashes and base snapshots, determines what action is needed:
 * - InSync: No changes on either side, or both sides hold the same content
 *   (then rebaseline is set when the snapshots are stale)
 * - NeedsPush: Backlog changed, Jira didn't
 * - NeedsPull: Jira changed, Backlog didn't
 * - Conflict: Both changed
 * - Unknown: No baseline exists
 */
export function classifySyncState(
	currentBacklogHash: string,
	currentJiraHash: string,
	backlogSnapshot: Snapshot | null,
	jiraSnapshot: Snapshot | null,
	currentPayloads?: { backlog: NormalizedPayload; jira: NormalizedPayload },
	options?: ClassifyOptions,
): SyncStateResult {
	const result = classifyAgainstSnapshots(
		currentBacklogHash,
		currentJiraHash,
		backlogSnapshot,
		jiraSnapshot,
		currentPayloads,
		options,
	);
	if (result.state === "InSync" && result.jiraReread) {
		// Jira was only read differently: refresh its snapshot to the new
		// reading, writing neither side
		logger.debug(
			{ jiraReread: result.jiraReread },
			"Jira side differs from its snapshot in formatting only",
		);
		return { ...result, rebaseline: true };
	}
	if (
		!currentPayloads ||
		result.state === "InSync" ||
		result.state === "Unknown"
	) {
		return result;
	}

	// Each side is compared with its own snapshot, so a change in how
	// payloads are computed, or the same edit on both sides, looks like a
	// change. Content that already matches across the sides needs no sync.
	const differing = compareSides(
		currentPayloads.backlog,
		currentPayloads.jira,
		options?.backlogJiraDescription,
		backlogSnapshot ? parseSnapshotPayload(backlogSnapshot) : null,
	);
	if (differing.length > 0) return result;

	logger.debug(
		{ classified: result.state },
		"Both sides hold the same content; snapshots are stale",
	);
	return { ...result, state: "InSync", rebaseline: true };
}

/** Classification by comparing each side with its own last snapshot */
function classifyAgainstSnapshots(
	currentBacklogHash: string,
	currentJiraHash: string,
	backlogSnapshot: Snapshot | null,
	jiraSnapshot: Snapshot | null,
	currentPayloads?: { backlog: NormalizedPayload; jira: NormalizedPayload },
	options?: ClassifyOptions,
): SyncStateResult {
	logger.debug(
		{
			currentBacklogHash,
			currentJiraHash,
			hasBacklogSnapshot: !!backlogSnapshot,
			hasJiraSnapshot: !!jiraSnapshot,
		},
		"Classifying sync state",
	);

	// If no snapshots exist, we can't determine state
	if (!backlogSnapshot || !jiraSnapshot) {
		return {
			state: "Unknown",
			backlogHash: currentBacklogHash,
			jiraHash: currentJiraHash,
		};
	}

	// Snapshots from before parents were synced: see classifyWithoutParent
	if (
		currentPayloads &&
		currentPayloads.backlog.parent !== undefined &&
		(lacksParent(backlogSnapshot) || lacksParent(jiraSnapshot))
	) {
		return classifyWithoutParent(
			currentPayloads,
			backlogSnapshot,
			jiraSnapshot,
			options,
		);
	}

	const baseBacklogHash = backlogSnapshot.hash;
	const baseJiraHash = jiraSnapshot.hash;

	// Check if either side changed
	let backlogChanged = currentBacklogHash !== baseBacklogHash;
	let jiraChanged = currentJiraHash !== baseJiraHash;

	// Owner-side corrections for one-directional mappings (see below)
	let restorePull = false;
	let restorePush = false;
	let jiraReread: SyncStateResult["jiraReread"];

	if (currentPayloads) {
		const directions = getMappingDirections(
			options?.fieldMappings,
			options?.sprintMapping,
		);

		// When the set of mapped fields differs from the snapshot (mappings were
		// added or removed), compare only the fields both know about so that the
		// config change itself isn't seen as a change on both sides.
		const adjusted = detectChangesAcrossMappingChange(
			currentPayloads,
			backlogSnapshot,
			jiraSnapshot,
			directions,
		);
		if (adjusted) {
			backlogChanged = adjusted.backlogChanged;
			jiraChanged = adjusted.jiraChanged;
		} else {
			const directional = applyMappingDirections(
				currentPayloads,
				backlogSnapshot,
				jiraSnapshot,
				directions,
				{ backlogChanged, jiraChanged },
			);
			backlogChanged = directional.backlogChanged;
			jiraChanged = directional.jiraChanged;
			restorePull = directional.restorePull;
			restorePush = directional.restorePush;
			if (directional.jiraReread) {
				jiraReread = readerChanged(jiraSnapshot) ? "reader" : "formatting";
			}
		}
	}

	logger.debug(
		{
			backlogChanged,
			jiraChanged,
			baseBacklogHash,
			baseJiraHash,
		},
		"Change detection",
	);

	// Determine state
	let state: SyncState;
	if (!backlogChanged && !jiraChanged) {
		state = "InSync";
	} else if (backlogChanged && !jiraChanged) {
		state = "NeedsPush";
	} else if (!backlogChanged && jiraChanged) {
		state = "NeedsPull";
	} else {
		// Both changed
		state = "Conflict";
	}

	// Only fields owned by the other side were edited: restore them from
	// their owner (Jira for pull-only mappings, Backlog for push-only)
	if (state === "InSync" && restorePull) {
		state = "NeedsPull";
	} else if (state === "InSync" && restorePush) {
		state = "NeedsPush";
	}

	return {
		state,
		backlogHash: currentBacklogHash,
		jiraHash: currentJiraHash,
		baseBacklogHash,
		baseJiraHash,
		...(jiraReread ? { jiraReread } : {}),
	};
}

/**
 * Whether a snapshot was written by another Jira reader than the current
 * one, or by a plugin version that did not record its reader
 */
export function readerChanged(snapshot: Snapshot): boolean {
	return snapshot.reader !== JIRA_READER;
}

/** Whether a snapshot was stored before payloads carried the parent */
function lacksParent(snapshot: Snapshot): boolean {
	const payload = parseSnapshotPayload(snapshot);
	return payload !== null && !("parent" in payload);
}

/**
 * Classification against snapshots stored before parents were synced.
 * Everything but the parent is compared as usual; a parent that differs
 * between the sides counts as a change on the side that has one (both
 * when they have different parents), since the snapshot cannot tell.
 */
function classifyWithoutParent(
	current: { backlog: NormalizedPayload; jira: NormalizedPayload },
	backlogSnapshot: Snapshot,
	jiraSnapshot: Snapshot,
	options?: ClassifyOptions,
): SyncStateResult {
	const { parent: backlogParent = "", ...backlog } = current.backlog;
	const { parent: jiraParent = "", ...jira } = current.jira;
	const inner = classifyAgainstSnapshots(
		computeHash(backlog),
		computeHash(jira),
		backlogSnapshot,
		jiraSnapshot,
		{ backlog, jira },
		options,
	);

	let backlogChanged =
		inner.state === "NeedsPush" || inner.state === "Conflict";
	let jiraChanged = inner.state === "NeedsPull" || inner.state === "Conflict";
	if (backlogParent !== jiraParent) {
		if (backlogParent) backlogChanged = true;
		if (jiraParent) jiraChanged = true;
	}

	let state: SyncState = "InSync";
	if (backlogChanged && jiraChanged) state = "Conflict";
	else if (backlogChanged) state = "NeedsPush";
	else if (jiraChanged) state = "NeedsPull";

	logger.debug(
		{ backlogParent, jiraParent, state },
		"Classified against a snapshot without parents",
	);
	return {
		...inner,
		state,
		backlogHash: computeHash(current.backlog),
		jiraHash: computeHash(current.jira),
	};
}

function mappedFieldKeys(payload: Partial<NormalizedPayload> | null): string[] {
	return Object.keys(payload?.mappedFields ?? {}).sort();
}

function parseSnapshotPayload(
	snapshot: Snapshot,
): Partial<NormalizedPayload> | null {
	try {
		return JSON.parse(snapshot.payload) as Partial<NormalizedPayload>;
	} catch {
		return null;
	}
}

function restrictMappedFields(
	payload: NormalizedPayload,
	keys: string[],
): NormalizedPayload {
	const mappedFields: Record<string, string> = {};
	for (const key of keys) {
		mappedFields[key] = payload.mappedFields?.[key] ?? "";
	}
	return { ...payload, mappedFields };
}

/**
 * Change detection for when field mappings were added or removed since the
 * last snapshot. Returns null when the mapped field set is unchanged.
 *
 * - Fields known to both the snapshot and the current config are compared as usual
 * - Newly mapped fields count as a Jira-side change when the Backlog value
 *   doesn't already match Jira (Jira is the source for pulled mappings)
 * - Fields no longer mapped are ignored
 */
export function detectChangesAcrossMappingChange(
	current: { backlog: NormalizedPayload; jira: NormalizedPayload },
	backlogSnapshot: Snapshot,
	jiraSnapshot: Snapshot,
	directions: Map<string, FieldMappingDirection> = new Map(),
): { backlogChanged: boolean; jiraChanged: boolean } | null {
	const currentKeys = mappedFieldKeys(current.jira);
	const baseBacklogPayload = parseSnapshotPayload(backlogSnapshot);
	const baseJiraPayload = parseSnapshotPayload(jiraSnapshot);
	const baseKeys = mappedFieldKeys(baseJiraPayload);

	if (JSON.stringify(currentKeys) === JSON.stringify(baseKeys)) {
		return null;
	}

	const commonKeys = currentKeys.filter((k) => baseKeys.includes(k));

	// The stored hash is authoritative when the snapshot had exactly the
	// common keys; otherwise recompute it from the stored payload.
	const baseHash = (
		snapshot: Snapshot,
		payload: Partial<NormalizedPayload> | null,
	): string => {
		if (
			!payload ||
			JSON.stringify(mappedFieldKeys(payload)) === JSON.stringify(commonKeys)
		) {
			return snapshot.hash;
		}
		return computeHash(
			restrictMappedFields(payload as NormalizedPayload, commonKeys),
		);
	};

	const backlogChanged =
		computeHash(restrictMappedFields(current.backlog, commonKeys)) !==
		baseHash(backlogSnapshot, baseBacklogPayload);
	let backlogChangedResult = backlogChanged;
	let jiraChanged =
		computeHash(restrictMappedFields(current.jira, commonKeys)) !==
		baseHash(jiraSnapshot, baseJiraPayload);

	// A newly mapped field that differs is a change on its source side:
	// Backlog for push-only mappings, Jira otherwise
	const newKeys = currentKeys.filter((k) => !baseKeys.includes(k));
	for (const key of newKeys) {
		if (
			(current.backlog.mappedFields?.[key] ?? "") !==
			(current.jira.mappedFields?.[key] ?? "")
		) {
			if (directions.get(key) === "push") backlogChangedResult = true;
			else jiraChanged = true;
		}
	}

	logger.debug(
		{
			currentKeys,
			baseKeys,
			backlogChanged: backlogChangedResult,
			jiraChanged,
		},
		"Mapped field set changed since snapshot",
	);

	return { backlogChanged: backlogChangedResult, jiraChanged };
}

/**
 * Direction of each mapped payload key (the mapping's Backlog target,
 * which is also the core field name for priority/labels mappings)
 */
function getMappingDirections(
	fieldMappings?: FieldMapping[],
	sprintMapping?: SprintMapping | null,
): Map<string, FieldMappingDirection> {
	let mappings = fieldMappings;
	if (!mappings) {
		try {
			mappings = loadFieldMappings();
		} catch (error) {
			logger.debug({ error }, "Ignoring invalid fieldMappings for sync state");
			mappings = [];
		}
	}
	const directions = new Map(mappings.map((m) => [m.backlog, m.direction]));

	// The sprint is carried under the milestone key with its own direction
	let sprint = sprintMapping;
	if (sprint === undefined) {
		try {
			sprint = loadSprintMapping();
		} catch {
			sprint = null;
		}
	}
	if (sprint) directions.set(SPRINT_PAYLOAD_KEY, sprint.direction);
	return directions;
}

/**
 * Apply mapping direction to change detection.
 *
 * A side whose only changes are to fields it does not own is not treated as
 * changed: Backlog edits to pull-only fields and Jira edits to push-only
 * fields never propagate. Instead the owner's value is restored
 * (restorePull / restorePush) when nothing else needs syncing.
 *
 * A side whose payload is identical to its own snapshot payload is also not
 * treated as changed, even if its hash differs from the synced hash. This
 * happens when a pushed value comes back from Jira in a different form, and
 * applies without field mappings too: push and pull store both snapshots
 * under the synced hash, and a description read back from Jira (with
 * acceptance criteria that lost their ticks, see readAcceptanceCriteria)
 * never hashes as the task does. Every pushed task otherwise looked changed
 * in Jira and was pulled back unticked, and every pulled task looked changed
 * in Backlog and was pushed back.
 *
 * The Jira side is compared with its snapshot by words (see descriptionKey):
 * a description or criteria MCP Atlassian reads back in another formatting
 * (after an upgrade, or as a lossy read of what push wrote) are not a Jira
 * change, and jiraReread is set when that is the only difference. The
 * Backlog side is compared exactly, so a formatting edit in the task is
 * still pushed.
 */
export function applyMappingDirections(
	current: { backlog: NormalizedPayload; jira: NormalizedPayload },
	backlogSnapshot: Snapshot,
	jiraSnapshot: Snapshot,
	directions: Map<string, FieldMappingDirection>,
	changed: { backlogChanged: boolean; jiraChanged: boolean },
): {
	backlogChanged: boolean;
	jiraChanged: boolean;
	restorePull: boolean;
	restorePush: boolean;
	jiraReread: boolean;
} {
	const result = {
		...changed,
		restorePull: false,
		restorePush: false,
		jiraReread: false,
	};

	// Fields that differ from the side's own snapshot payload, or null when
	// the snapshot payload is unavailable
	const changedKeys = (
		payload: NormalizedPayload,
		snapshot: Snapshot,
		formatting: Formatting = "exact",
	): string[] | null => {
		const base = parseSnapshotPayload(snapshot);
		return base
			? comparePayloads(payload, base as NormalizedPayload, formatting)
			: null;
	};

	if (changed.backlogChanged) {
		const keys = changedKeys(current.backlog, backlogSnapshot);
		if (keys?.every((k) => directions.get(k) === "pull")) {
			// No field differs from the snapshot (hash-only difference), or only
			// pull-only fields were edited in Backlog
			result.backlogChanged = false;
			result.restorePull = keys.length > 0;
		}
	}
	if (changed.jiraChanged) {
		const keys = changedKeys(current.jira, jiraSnapshot, "words");
		const base = parseSnapshotPayload(jiraSnapshot);
		if (
			keys?.length === 0 &&
			base &&
			computeHash(current.jira) !== computeHash(base as NormalizedPayload)
		) {
			// Read in another formatting, but the same words (a criterion
			// whose key is the same, such as `-text-` and `text`, included)
			result.jiraReread = true;
		}
		if (keys?.every((k) => directions.get(k) === "push")) {
			// No field differs from the snapshot (e.g. a pushed value Jira
			// reports in a different form), or only push-only fields were
			// edited in Jira
			result.jiraChanged = false;
			result.restorePush = keys.length > 0;
		}
	}

	if (result.restorePull || result.restorePush) {
		logger.debug(result, "Applied field mapping directions");
	}
	return result;
}

/**
 * Determine if a conflict can be auto-resolved
 * Returns the resolution strategy if possible, null otherwise
 */
export function canAutoResolveConflict(
	backlogPayload: unknown,
	jiraPayload: unknown,
	baseBacklogPayload: unknown,
	baseJiraPayload: unknown,
): { canResolve: boolean; strategy?: "use_backlog" | "use_jira" | "merge" } {
	// Simple heuristics for auto-resolution:
	// 1. If changes don't overlap fields, can merge
	// 2. If one side has more complete data, prefer it
	// 3. Otherwise, requires manual resolution

	// For now, be conservative and require manual resolution
	// This can be enhanced later with field-level merge logic

	logger.debug(
		"Auto-resolution not yet implemented, defaulting to manual resolution",
	);

	return { canResolve: false };
}

/**
 * Fields each side changed since its snapshot, for diagnostics (sync -v):
 * the Backlog side compared exactly, the Jira side by its words, as
 * classifySyncState compares them, plus the Jira fields only read
 * differently (same words, other text). A side without a readable snapshot
 * is null.
 */
export function changedFieldsSinceSnapshots(
	current: { backlog: NormalizedPayload; jira: NormalizedPayload },
	snapshots: { backlog?: Snapshot | null; jira?: Snapshot | null },
): {
	backlog: string[] | null;
	jira: string[] | null;
	jiraReadDifferently: string[];
} {
	const base = (snapshot?: Snapshot | null) =>
		snapshot ? parseSnapshotPayload(snapshot) : null;
	const backlogBase = base(snapshots.backlog);
	const jiraBase = base(snapshots.jira);
	const jira = jiraBase
		? comparePayloads(current.jira, jiraBase as NormalizedPayload, "words")
		: null;
	return {
		backlog: backlogBase
			? comparePayloads(current.backlog, backlogBase as NormalizedPayload)
			: null,
		jira,
		jiraReadDifferently: jiraBase
			? comparePayloads(current.jira, jiraBase as NormalizedPayload).filter(
					(f) => !jira?.includes(f),
				)
			: [],
	};
}
