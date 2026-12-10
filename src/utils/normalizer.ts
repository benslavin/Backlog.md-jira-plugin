import crypto from "node:crypto";
import type { BacklogTask } from "../integrations/backlog.ts";
import type { JiraIssue } from "../integrations/jira.ts";
import { mapJiraUserToBacklog } from "./assignee-mapping.ts";
import {
	canonicalMappedValue,
	type FieldMapping,
	getBacklogTargetValue,
	getMappedJiraValue,
	isCoreOverrideTarget,
	loadFieldMappings,
	readTaskFrontmatter,
} from "./field-mapping.ts";
import {
	backlogParentValue,
	jiraParentValue,
	parentLinksEnabled,
} from "./parent-payload.ts";
import {
	backlogSprintValue,
	jiraSprintValue,
	loadSprintPayloadSource,
	SPRINT_PAYLOAD_KEY,
	type SprintPayloadSource,
} from "./sprint-payload.ts";
import {
	loadStatusMapping,
	mapJiraStatusToBacklog,
	type StatusMappingConfig,
} from "./status-mapping.ts";

/**
 * Normalized payload for comparison between Backlog and Jira
 * Contains only the fields that should be synced
 */
export interface NormalizedPayload {
	title: string;
	description: string;
	status: string;
	priority?: string;
	labels: string[];
	assignee?: string;
	// AC is Backlog-specific but we normalize it for comparison
	acceptanceCriteria: Array<{ text: string; checked: boolean }>;
	// Set on Jira payloads whose description text cannot carry tick state
	// (see readAcceptanceCriteria): every criterion then reads unticked
	// and ticks are not compared. Never hashed, so hashes are unchanged.
	acceptanceCriteriaTicks?: "unknown";
	// Values of user-defined field mappings, keyed by Backlog target, in
	// canonical Backlog representation. Omitted when no mappings apply so
	// hashes for users without fieldMappings are unchanged.
	mappedFields?: Record<string, string>;
	// Parent as a Jira key (see parent-payload.ts): "" for none. Omitted when
	// parent links are off; hashed only when set, so hashes of tasks without
	// a parent are unchanged.
	parent?: string;
}

export interface NormalizeOptions {
	/** Field mappings to apply; loaded from config.json when omitted */
	fieldMappings?: FieldMapping[];
	/** Task frontmatter; read from the task file when omitted and needed */
	frontmatter?: Record<string, unknown>;
	/** Status mapping for Jira statuses; loaded from config.json when omitted */
	statusMapping?: StatusMappingConfig;
	/** Sprint sync source; loaded from config.json when omitted, null for none */
	sprint?: SprintPayloadSource | null;
	/** Whether to carry the parent; read from config.json when omitted */
	parentLinks?: boolean;
}

function getSprintSource(
	options?: Pick<NormalizeOptions, "sprint">,
): SprintPayloadSource | null {
	return options?.sprint === undefined
		? loadSprintPayloadSource()
		: options.sprint;
}

/**
 * Field mappings that contribute to the payload, in any direction.
 * Priority/labels mappings replace the core field instead of adding to
 * mappedFields. Direction is applied when classifying changes, so both sides
 * carry every mapped value and hash identically when in sync.
 */
function getMappedFieldMappings(options?: NormalizeOptions): FieldMapping[] {
	return options?.fieldMappings ?? loadFieldMappings();
}

/**
 * Normalize a Backlog task to a comparable payload
 */
export function normalizeBacklogTask(
	task: BacklogTask,
	options?: NormalizeOptions,
): NormalizedPayload {
	const payload: NormalizedPayload = {
		title: task.title.trim(),
		description: (task.description || "").trim(),
		status: canonicalStatus(task.status),
		priority: task.priority?.toLowerCase(),
		labels: (task.labels || []).map((l) => l.toLowerCase()).sort(),
		assignee: task.assignee?.trim().toLowerCase(),
		acceptanceCriteria: (task.acceptanceCriteria || []).map((ac) => ({
			text: ac.text.trim(),
			checked: ac.checked,
		})),
	};
	if (options?.parentLinks ?? parentLinksEnabled()) {
		payload.parent = backlogParentValue(task.parent);
	}

	const mappings = getMappedFieldMappings(options).filter(
		(m) => !isCoreOverrideTarget(m.backlog),
	);
	const sprint = getSprintSource(options);
	if (mappings.length > 0 || sprint) {
		const frontmatter = options?.frontmatter ?? readTaskFrontmatter(task.id);
		payload.mappedFields = {};
		for (const mapping of mappings) {
			payload.mappedFields[mapping.backlog] = canonicalMappedValue(
				getBacklogTargetValue(frontmatter, mapping.backlog),
				mapping.backlog,
			);
		}
		if (sprint) {
			payload.mappedFields[SPRINT_PAYLOAD_KEY] = backlogSprintValue(
				sprint,
				frontmatter.milestone,
			);
		}
	}

	return payload;
}

/**
 * Normalize a Jira issue to a comparable payload
 */
export function normalizeJiraIssue(
	issue: JiraIssue,
	options?: Pick<
		NormalizeOptions,
		"fieldMappings" | "statusMapping" | "sprint" | "parentLinks"
	>,
): NormalizedPayload {
	const criteria = readAcceptanceCriteria(issue.description || "");
	const payload: NormalizedPayload = {
		title: issue.summary.trim(),
		description: (issue.description || "").trim(),
		status: canonicalStatus(
			mapJiraStatusToBacklog(
				issue.status,
				issue.key.split("-")[0],
				options?.statusMapping ?? loadStatusMapping(),
			),
		),
		priority: issue.priority?.toLowerCase(),
		labels: (issue.labels || []).map((l) => l.toLowerCase()).sort(),
		assignee: issue.assignee?.trim().toLowerCase(),
		// Jira doesn't have AC, so we extract from description if formatted
		acceptanceCriteria: criteria.criteria,
	};
	if (!criteria.ticksKnown) payload.acceptanceCriteriaTicks = "unknown";
	if (options?.parentLinks ?? parentLinksEnabled()) {
		payload.parent = jiraParentValue(issue);
	}

	for (const mapping of getMappedFieldMappings(options)) {
		const value = getMappedJiraValue(issue, mapping);
		if (mapping.backlog === "priority") {
			// Mapped priority replaces the built-in Jira priority as the source
			payload.priority =
				typeof value === "string" ? value.toLowerCase() : undefined;
		} else if (mapping.backlog === "labels") {
			// Mapped labels replace the built-in Jira labels as the source
			payload.labels = (Array.isArray(value) ? value : [])
				.map((l) => l.toLowerCase())
				.sort();
		} else {
			payload.mappedFields = payload.mappedFields ?? {};
			payload.mappedFields[mapping.backlog] = canonicalMappedValue(
				value,
				mapping.backlog,
			);
		}
	}

	const sprint = getSprintSource(options);
	if (sprint) {
		payload.mappedFields = payload.mappedFields ?? {};
		payload.mappedFields[SPRINT_PAYLOAD_KEY] = jiraSprintValue(sprint, issue);
	}

	return payload;
}

/**
 * Canonical tokens for Backlog's default statuses. Kept so hashes stored by
 * earlier versions stay valid; other statuses are compared lower-cased.
 */
const CANONICAL_STATUS_TOKENS: Record<string, string> = {
	"to do": "todo",
	"in progress": "in_progress",
};

/**
 * Canonical form of a Backlog status for comparison. Jira statuses are first
 * resolved to their Backlog status through the configured status mapping
 * (backlog.statusMapping and projectOverrides in config.json), the same
 * mapping pull uses, so both sides compare equal exactly when pull would
 * leave the Backlog status unchanged.
 */
function canonicalStatus(status: string): string {
	const normalized = status.toLowerCase().trim();
	return CANONICAL_STATUS_TOKENS[normalized] ?? normalized;
}

/**
 * Format acceptance criteria for inclusion in Jira description
 * Converts array of AC to markdown format with checked/unchecked boxes
 */
export function formatAcceptanceCriteriaForJira(
	acceptanceCriteria: Array<{ text: string; checked: boolean }>,
): string {
	if (!acceptanceCriteria || acceptanceCriteria.length === 0) {
		return "";
	}

	const formatted = acceptanceCriteria
		.map((ac) => {
			const checkbox = ac.checked ? "[x]" : "[ ]";
			return `- ${checkbox} ${ac.text}`;
		})
		.join("\n");

	return `\n\nAcceptance Criteria:\n${formatted}`;
}

/**
 * Remove acceptance criteria section from a description
 * Returns the description without the AC section
 */
export function stripAcceptanceCriteriaFromDescription(
	description: string,
): string {
	if (!description) return "";

	// Remove AC section (case-insensitive, handles variations)
	const withoutAc = description.replace(
		/\n\n?Acceptance Criteria:?\s*[\s\S]*?(?=\n\n|$)/i,
		"",
	);
	return withoutAc.trim();
}

/**
 * Merge description with acceptance criteria for Jira
 * Strips any existing AC section from description first, then appends formatted AC
 */
export function mergeDescriptionWithAc(
	description: string,
	acceptanceCriteria: Array<{ text: string; checked: boolean }>,
	implementationPlan?: string,
	implementationNotes?: string,
): string {
	const cleanDescription = stripAcceptanceCriteriaFromDescription(description);
	const acSection = formatAcceptanceCriteriaForJira(acceptanceCriteria);

	// Build the full description with all sections
	let fullDescription = cleanDescription + acSection;

	// Add Implementation Plan if present
	if (implementationPlan?.trim()) {
		fullDescription += `\n\nImplementation Plan:\n${implementationPlan.trim()}`;
	}

	// Add Implementation Notes if present
	if (implementationNotes?.trim()) {
		fullDescription += `\n\nImplementation Notes:\n${implementationNotes.trim()}`;
	}

	return fullDescription;
}

/** Acceptance criteria read from a Jira description */
export interface ReadCriteria {
	criteria: Array<{ text: string; checked: boolean }>;
	/**
	 * Whether the text carried every criterion's tick. MCP Atlassian returns
	 * descriptions as text that drops them: adf_to_text (Jira Cloud) writes
	 * task items as bare lines, and a plain bullet has no tick either. The
	 * criteria then all read unticked, and the ticks are unknown.
	 */
	ticksKnown: boolean;
}

/** A line holding only the "Acceptance Criteria" heading */
const AC_HEADING_LINE = /^[ \t#*_]*acceptance criteria[ \t]*:?[ \t*_]*$/im;
/** The heading anywhere in the text, as earlier versions matched it */
const AC_HEADING_INLINE = /acceptance criteria:?/i;
/** Headings of the sections push writes after the acceptance criteria */
const AC_SECTION_END =
	/^[ \t#*_]*(?:implementation plan|implementation notes|definition of done)[ \t]*:?[ \t*_]*$/i;

/**
 * The lines of the acceptance criteria section: from the heading to the
 * first blank line or the next section heading. adf_to_text joins blocks
 * with a single newline, so on Jira Cloud the section only ends at the next
 * heading (or the end of the description). Null when there is no section;
 * `ownLine` tells whether the heading stood on a line of its own.
 */
function acceptanceCriteriaLines(
	description: string,
): { lines: string[]; ownLine: boolean } | null {
	const text = description.replace(/\r\n?/g, "\n");
	const ownLine = AC_HEADING_LINE.exec(text);
	const heading = ownLine ?? AC_HEADING_INLINE.exec(text);
	if (!heading) return null;
	const lines: string[] = [];
	const rest = text.slice(heading.index + heading[0].length);
	for (const line of rest.split("\n")) {
		if (!line.trim()) {
			if (lines.length > 0) break;
			continue;
		}
		if (AC_SECTION_END.test(line)) break;
		lines.push(line);
	}
	return { lines, ownLine: ownLine !== null };
}

type CriterionLine =
	| { kind: "ticked" | "unticked" | "bullet"; text: string }
	| { kind: "text"; text: string };

function parseCriterionLine(line: string): CriterionLine {
	// Markdown task list items, as push writes them
	const box = line.match(/^\s*(?:[-*•+]\s*)?\[([xX ])\]\s*(.*)$/);
	if (box) {
		return { kind: box[1] === " " ? "unticked" : "ticked", text: box[2] };
	}
	// MCP Atlassian's wiki-to-Markdown converter (Jira Server/Data Center)
	// reads `* [x] text` back as `- x text` and `* [ ] text` as `-   text`
	const wikiTicked = line.match(/^\s*[-*] x (.*)$/);
	if (wikiTicked) return { kind: "ticked", text: wikiTicked[1] };
	const wikiUnticked = line.match(/^\s*[-*] {3}(\S.*)$/);
	if (wikiUnticked) return { kind: "unticked", text: wikiUnticked[1] };
	// `*` and `+` need a space, so a line starting with **bold** is not one
	const bullet = line.match(/^\s*(?:[-•]\s*|[*+]\s+)(.+)$/);
	if (bullet) return { kind: "bullet", text: bullet[1] };
	return { kind: "text", text: line };
}

/**
 * Join the lines adf_to_text splits a paragraph into: it writes each text
 * node of a paragraph on its own line, so a criterion with `code`, bold or a
 * link comes back as several lines. A line continues the previous one when
 * the split falls next to a space or before punctuation.
 */
function joinTextNodeLines(lines: string[]): string[] {
	const joined: string[] = [];
	for (const line of lines) {
		const previous = joined.at(-1);
		if (
			previous !== undefined &&
			(/\s$/.test(previous) || /^\s/.test(line) || /^[.,;:!?)\]]/.test(line))
		) {
			joined[joined.length - 1] = previous + line;
		} else {
			joined.push(line);
		}
	}
	return joined;
}

/**
 * Criterion text without the dashes Jira wraps it in (see criterionKey):
 * trailing `-` runs, and a single `-` directly before the text. Jira Cloud
 * renders a ticked task item as wiki strikethrough (`* -text-`), which MCP
 * Atlassian reads back as `- -text-`. A `- ` list marker (a dash and a
 * space), `--flag` and dashes inside the text (`well-known`) are kept.
 */
function cleanCriterionText(text: string): string {
	return text
		.trim()
		.replace(/(?:\s*-)+$/, "")
		.replace(/^-(?=[^\s-])/, "")
		.trim();
}

/**
 * Read acceptance criteria from a Jira description, in any of the forms MCP
 * Atlassian returns them:
 * - `- [x] text` / `- [ ] text`: Markdown task items, ticks known;
 * - `- x text` / `-   text`: the wiki-to-Markdown form, ticks known;
 * - `- text`: plain bullets, ticks unknown;
 * - bare lines (adf_to_text on Jira Cloud): ticks unknown. The section ends
 *   at the next section heading, since there are no blank lines.
 */
export function readAcceptanceCriteria(description: string): ReadCriteria {
	const section = acceptanceCriteriaLines(description);
	if (!section) return { criteria: [], ticksKnown: true };
	const { lines, ownLine } = section;

	const parsed = lines.map(parseCriterionLine);
	const listed = parsed.filter((line) => line.kind !== "text");
	if (listed.length > 0) {
		// A list: other lines continue an item (soft line breaks) and are
		// left out, as they always were
		const criteria = listed
			.map((line) => ({
				text: cleanCriterionText(line.text),
				checked: line.kind === "ticked",
			}))
			.filter((ac) => ac.text.length > 0);
		return {
			criteria,
			ticksKnown: listed.every((line) => line.kind !== "bullet"),
		};
	}

	// Bare lines are criteria only under a heading line of its own, not
	// after a mention of acceptance criteria in running text
	if (!ownLine) return { criteria: [], ticksKnown: true };
	const criteria = joinTextNodeLines(lines)
		.map((line) => ({ text: cleanCriterionText(line), checked: false }))
		.filter((ac) => ac.text.length > 0);
	return { criteria, ticksKnown: criteria.length === 0 };
}

/**
 * The text a criterion is matched by: trimmed, whitespace collapsed, and
 * without a trailing `-` and the whitespace around it, so `text -` matches
 * `text`, and without a single `-` directly before the text, so `-text-`,
 * `-text`, `text-` and `text` all match (see cleanCriterionText). With
 * `loose`, used when one side was read from text that cannot carry Markdown
 * (adf_to_text), inline code, bold markers and link targets are dropped too.
 */
export function criterionKey(text: string, loose = false): string {
	let key = text;
	if (loose) {
		key = key.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "");
	}
	return cleanCriterionText(key.replace(/\s+/g, " "));
}

/** A letter or digit, around which `*` and `_` are part of a word */
const WORD_CHAR = /[\p{L}\p{N}]/u;
/** Inline code: `code`, or Jira's {{code}} (whose text may end in `}`) */
const INLINE_CODE = /\{\{([\s\S]*?)\}\}(?!\})|`([^`]*)`/g;
/** A table separator row, as Markdown writes it or a converter reads it */
const TABLE_SEPARATOR_ROW = /^\|?(?:\s*:?-+:?\s*\|)+\s*(?::?-+:?\s*)?\|?$/;
/** List item markers: bullets, numbers and task boxes */
const LIST_MARKER = /^(?:•\s*|[-+*]\s+|\d+[.)]\s+|\[[ xX]\]\s*)/;

/** Text outside inline code: emphasis markers dropped (see descriptionKey) */
function withoutEmphasis(text: string): string {
	return text
		.replace(/[*_]+/g, (run, offset: number, whole: string) =>
			WORD_CHAR.test(whole[offset - 1] ?? "") &&
			WORD_CHAR.test(whole[offset + run.length] ?? "")
				? "_"
				: "",
		)
		.replace(/`/g, "");
}

/**
 * The words of a description, as compared to decide whether it changed:
 * formatting that MCP Atlassian's readers write differently from release to
 * release, or from the Markdown the task holds, is left out. Never written
 * anywhere; only keys are compared. Equal keys mean the same words:
 * - backslash escapes are dropped (`my\_var` is `my_var`);
 * - lines are compared without their indentation, list markers (`-`, `*`,
 *   `+`, `1.`, `[ ]`, `[x]`) and the dashes around a criterion (`-text-`,
 *   as criterionKey), and
 *   blank lines and line breaks are not compared at all;
 * - table separator rows are dropped and cell padding is ignored
 *   (`| a | b |` is `|a|b|`, and `||a||` is `|a|`);
 * - inline code keeps its text without its markers, so `x` and {{x}} are
 *   the same, as is a closing backtick a converter moved past a `}`;
 * - outside code, runs of `*` and `_` are dropped, so bold and italic
 *   markers of any count (balanced or not, `**Label*`) are ignored. A run
 *   between two letters or digits is part of a word and is kept as one `_`,
 *   so `snake_case` still differs from `snakecase` and from `snake case`;
 * - whitespace is collapsed, and none is kept before closing punctuation.
 */
export function descriptionKey(text: string): string {
	const lines = text
		.replace(/\r\n?/g, "\n")
		.replace(/\\([^\p{L}\p{N}\s])/gu, "$1")
		.split("\n")
		.map((line) => {
			let item = line.trim();
			if (item.includes("|") && TABLE_SEPARATOR_ROW.test(item)) return "";
			for (let prev = ""; prev !== item; ) {
				prev = item;
				item = item.replace(LIST_MARKER, "");
			}
			return cleanCriterionText(item.replace(/\s*\|+\s*/g, "|"));
		})
		.filter((line) => line.length > 0);

	let key = "";
	let last = 0;
	const joined = lines.join(" ");
	for (const match of joined.matchAll(INLINE_CODE)) {
		key += withoutEmphasis(joined.slice(last, match.index));
		key += match[1] ?? match[2];
		last = match.index + match[0].length;
	}
	key += withoutEmphasis(joined.slice(last));
	return key
		.replace(/\s+/g, " ")
		.replace(/ (?=[.,;:!?)\]])/g, "")
		.trim();
}

/** Whether two descriptions hold the same words (see descriptionKey) */
export function sameDescriptionWords(a: string, b: string): boolean {
	return descriptionKey(a) === descriptionKey(b);
}

type CriteriaSide = Pick<
	Partial<NormalizedPayload>,
	"acceptanceCriteria" | "acceptanceCriteriaTicks"
>;

/** Whether either side's ticks were not read from Jira (see readAcceptanceCriteria) */
export function ticksUnknown(...sides: CriteriaSide[]): boolean {
	return sides.some((side) => side.acceptanceCriteriaTicks === "unknown");
}

/**
 * Whether two payloads hold the same acceptance criteria: the same texts in
 * order (compared by criterionKey) and, when both sides know their ticks,
 * the same ticks. A side whose ticks are unknown matches any ticks, so a
 * tick-only difference is never a change read from Jira.
 */
export function sameCriteria(
	a: CriteriaSide,
	b: CriteriaSide,
	formatting: Formatting = "exact",
): boolean {
	const left = a.acceptanceCriteria ?? [];
	const right = b.acceptanceCriteria ?? [];
	if (left.length !== right.length) return false;
	const unknown = ticksUnknown(a, b);
	const key = (text: string) => criterionMatchKey(text, unknown, formatting);
	return left.every(
		(ac, i) =>
			key(ac.text) === key(right[i].text) &&
			(unknown || ac.checked === right[i].checked),
	);
}

/**
 * How text is compared: "exact" (whitespace aside) or "words", ignoring the
 * formatting MCP Atlassian's readers change (see descriptionKey). "words"
 * only ever decides whether something changed: the text written to the
 * task or to Jira is always the side's own.
 */
export type Formatting = "exact" | "words";

/** The key a criterion is matched by (criterionKey, or its words) */
export function criterionMatchKey(
	text: string,
	loose: boolean,
	formatting: Formatting = "exact",
): string {
	const key = criterionKey(text, loose);
	return formatting === "words" ? descriptionKey(key) : key;
}

/**
 * Whether the task's criteria differ from the issue's. As sameCriteria, but
 * when Jira's ticks are unknown a tick changed in Backlog since its snapshot
 * (backlogBase) still counts: Jira cannot show whether it holds that tick,
 * so the change must be pushed rather than taken as matching.
 */
export function criteriaDiffer(
	backlog: CriteriaSide,
	jira: CriteriaSide,
	backlogBase?: CriteriaSide | null,
	formatting: Formatting = "exact",
): boolean {
	if (!sameCriteria(backlog, jira, formatting)) return true;
	return (
		ticksUnknown(jira) && !!backlogBase && ticksChanged(backlog, backlogBase)
	);
}

type Criterion = { text: string; checked: boolean };

/**
 * The acceptance criteria a task takes from Jira: Jira's list, each matched
 * to a criterion of the task. Every pull path (pull, pull --import of a
 * linked task, sync, and prefer-jira or a Jira choice resolving a conflict)
 * builds the task's criteria from this, so its guarantees hold on each:
 * - matching, each task criterion used once: by text (criterionKey), then
 *   by words (descriptionKey), then, when both lists have as many criteria,
 *   the rest in order (a criterion reworded in Jira);
 * - when Jira's ticks are unknown (see readAcceptanceCriteria), each takes
 *   the tick of the task criterion it matches, and only one with no match
 *   (added in Jira) is unticked: a tick is never lost because Jira cannot
 *   show it. Ticks Jira does carry are taken from Jira;
 * - a criterion matched by text or by words keeps the task's text, so a
 *   different formatting of the same words is never written. With
 *   `jiraText` (pull --force), one matched by words takes Jira's text.
 */
export function criteriaFromJira(
	task: readonly Criterion[],
	read: ReadCriteria,
	options: { jiraText?: boolean } = {},
): Criterion[] {
	const jira = read.criteria;
	const unknown = !read.ticksKnown;
	const pairs: Array<{ index: number; by: "text" | "words" | "order" }> = [];
	const used = new Set<number>();
	for (const formatting of ["exact", "words"] as const) {
		const key = (text: string) => criterionMatchKey(text, unknown, formatting);
		const taskKeys = task.map((ac) => key(ac.text));
		jira.forEach((ac, i) => {
			if (pairs[i]) return;
			const jiraKey = key(ac.text);
			const index = taskKeys.findIndex((k, t) => !used.has(t) && k === jiraKey);
			if (index < 0) return;
			used.add(index);
			pairs[i] = { index, by: formatting === "exact" ? "text" : "words" };
		});
	}
	if (jira.length === task.length) {
		const rest = task.map((_, t) => t).filter((t) => !used.has(t));
		jira.forEach((_, i) => {
			if (pairs[i]) return;
			const index = rest.shift();
			if (index !== undefined) pairs[i] = { index, by: "order" };
		});
	}

	return jira.map((ac, i) => {
		const pair = pairs[i];
		const kept = pair ? task[pair.index] : undefined;
		const keepText =
			pair?.by === "text" || (pair?.by === "words" && !options.jiraText);
		return {
			text: kept && keepText ? kept.text : ac.text,
			checked: unknown ? (kept?.checked ?? false) : ac.checked,
		};
	});
}

/** A canonical mapped value holding a list (see canonicalMappedValue) */
const MAPPED_LIST = /^\[(?:"|\])/;

/**
 * Whether two canonical mapped field values are the same. With "words", a
 * text value is compared by its words like a description (see
 * descriptionKey), so a comment Jira reads back with other bold markers is
 * the same; lists and every value under "exact" are compared exactly.
 */
export function sameMappedValue(
	a: string,
	b: string,
	formatting: Formatting = "exact",
): boolean {
	if (a === b) return true;
	if (formatting === "exact" || MAPPED_LIST.test(a) || MAPPED_LIST.test(b)) {
		return false;
	}
	return sameDescriptionWords(a, b);
}

/**
 * Whether a criterion of `current` has a different tick from the criterion
 * with the same text in `base`
 */
function ticksChanged(current: CriteriaSide, base: CriteriaSide): boolean {
	const baseTicks = new Map<string, boolean>();
	for (const ac of base.acceptanceCriteria ?? []) {
		baseTicks.set(criterionKey(ac.text), ac.checked);
	}
	return (current.acceptanceCriteria ?? []).some((ac) => {
		const before = baseTicks.get(criterionKey(ac.text));
		return before !== undefined && before !== ac.checked;
	});
}

/**
 * Compute a hash of a normalized payload for change detection
 * Uses stable JSON serialization and SHA-256
 */
export function computeHash(payload: NormalizedPayload): string {
	// Sort object keys for stable hashing
	const stable = {
		acceptanceCriteria: payload.acceptanceCriteria,
		assignee: payload.assignee || "",
		description: payload.description,
		labels: payload.labels,
		priority: payload.priority || "",
		status: payload.status,
		title: payload.title,
	};

	// Only include mapped fields when present, so hashes for users without
	// fieldMappings stay identical to earlier versions
	const mappedKeys = Object.keys(payload.mappedFields ?? {}).sort();
	if (mappedKeys.length > 0) {
		const mappedFields: Record<string, string> = {};
		for (const key of mappedKeys) {
			mappedFields[key] = (payload.mappedFields as Record<string, string>)[key];
		}
		(stable as Record<string, unknown>).mappedFields = mappedFields;
	}
	if (payload.parent) {
		(stable as Record<string, unknown>).parent = payload.parent;
	}

	const json = JSON.stringify(stable);
	return crypto.createHash("sha256").update(json).digest("hex");
}

/**
 * Compare two normalized payloads field by field
 * Returns a list of changed fields. With "words", descriptions, criteria and
 * text mapped fields (see sameMappedValue) are compared by their words (see
 * descriptionKey): use it to compare a
 * Jira payload with an earlier one, which MCP Atlassian may have read
 * differently, and never for Backlog payloads, whose formatting edits are
 * changes to push.
 */
export function comparePayloads(
	a: NormalizedPayload,
	b: NormalizedPayload,
	formatting: Formatting = "exact",
): string[] {
	const changes: string[] = [];

	if (a.title !== b.title) changes.push("title");
	if (
		formatting === "words"
			? !sameDescriptionWords(a.description, b.description)
			: a.description !== b.description
	) {
		changes.push("description");
	}
	if (a.status !== b.status) changes.push("status");
	if (a.priority !== b.priority) changes.push("priority");
	if (a.assignee !== b.assignee) changes.push("assignee");
	if ((a.parent ?? "") !== (b.parent ?? "")) changes.push("parent");

	// Compare arrays
	if (JSON.stringify(a.labels) !== JSON.stringify(b.labels)) {
		changes.push("labels");
	}
	// By text, and by tick only when both sides know their ticks
	if (!sameCriteria(a, b, formatting)) changes.push("acceptanceCriteria");

	const mappedKeys = new Set([
		...Object.keys(a.mappedFields ?? {}),
		...Object.keys(b.mappedFields ?? {}),
	]);
	for (const key of [...mappedKeys].sort()) {
		if (
			!sameMappedValue(
				a.mappedFields?.[key] ?? "",
				b.mappedFields?.[key] ?? "",
				formatting,
			)
		) {
			changes.push(key);
		}
	}

	return changes;
}

/**
 * A description with its whitespace normalized for comparison: line endings
 * as LF, no trailing spaces, runs of blank lines as one, trimmed. Text is
 * otherwise compared as is: Markdown/Jira conversion differences remain.
 */
export function normalizeDescriptionWhitespace(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * The Jira description push writes for a task: its description with the
 * acceptance criteria, implementation plan and notes appended
 */
export function backlogDescriptionForJira(task: BacklogTask): string {
	return task.acceptanceCriteria
		? mergeDescriptionWithAc(
				task.description || "",
				task.acceptanceCriteria,
				task.implementationPlan,
				task.implementationNotes,
			)
		: task.description || "";
}

/**
 * Fields whose current Backlog and Jira values differ, comparing across the
 * sides rather than with a snapshot. Fields are compared as in
 * comparePayloads, except that:
 * - descriptions are compared with whitespace normalized, the Backlog side
 *   as push writes it to Jira (backlogJiraDescription) when given;
 * - descriptions and criteria the task has not changed since its snapshot
 *   (backlogBase) are compared by their words (see descriptionKey), since
 *   Jira reads them back in its own formatting. A formatting edit made in
 *   the task is compared exactly, so it is still pushed;
 * - a Jira assignee matches the Backlog assignee it maps to, as pull reads it;
 * - when the Jira ticks are unknown (see readAcceptanceCriteria), criteria
 *   match on text, unless a tick changed in Backlog since its snapshot
 *   (backlogBase): Jira cannot show whether it holds that tick, so the
 *   change is kept for push rather than taken as matching.
 */
export function compareSides(
	backlog: NormalizedPayload,
	jira: NormalizedPayload,
	backlogJiraDescription?: string,
	backlogBase?: Partial<NormalizedPayload> | null,
): string[] {
	const sameAssignee =
		backlog.assignee === jira.assignee ||
		(!!backlog.assignee &&
			!!jira.assignee &&
			mapJiraUserToBacklog(jira.assignee)?.toLowerCase() === backlog.assignee);
	const backlogDescription = normalizeDescriptionWhitespace(
		backlogJiraDescription ?? backlog.description,
	);
	const jiraDescription = normalizeDescriptionWhitespace(jira.description);
	const descriptionUnchanged =
		!!backlogBase &&
		backlogBase.description === backlog.description &&
		sameCriteria(backlog, backlogBase);
	const differing = comparePayloads(
		{ ...backlog, description: backlogDescription },
		{
			...jira,
			description:
				descriptionUnchanged &&
				sameDescriptionWords(backlogDescription, jiraDescription)
					? backlogDescription
					: jiraDescription,
			assignee: sameAssignee ? backlog.assignee : jira.assignee,
		},
	);
	// Criteria are compared on their own (criteriaDiffer), by their words
	// when the task has not changed them
	const withoutCriteria = differing.filter((f) => f !== "acceptanceCriteria");
	if (
		criteriaDiffer(
			backlog,
			jira,
			backlogBase,
			descriptionUnchanged ? "words" : "exact",
		)
	) {
		withoutCriteria.push("acceptanceCriteria");
	}
	return withoutCriteria;
}
