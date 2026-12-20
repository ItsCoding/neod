import {
	type ParseCaps,
	VIEW_CAPS,
	VIEW_PATCH_LINE_CHARS,
	VIEW_PATCH_LINES,
} from "./caps.js";
import { cap, stripAnsi } from "./parse.js";

// A whitelisted projection of the record-level `toolUseResult` and `permissionDecision` of a tool_result record. The raw objects
// carry whole files (`originalFile`, `file.content`, `base64`), routed message text and tmux details, so nothing is copied by
// spreading: every field is picked by name and type, and every string, list and patch is capped. The projection only improves a
// card; a card works from `input` and the result text alone.

export interface PatchHunk {
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: string[];
}

export interface ToolResultView {
	// Bash
	stdout?: string;
	stderr?: string;
	interrupted?: boolean;
	isImage?: boolean;
	noOutputExpected?: boolean;
	backgroundTaskId?: string;
	// Read
	file?: {
		filePath?: string;
		numLines?: number;
		startLine?: number;
		totalLines?: number;
		image?: { type?: string; width?: number; height?: number };
	};
	// Edit, Write
	filePath?: string;
	structuredPatch?: PatchHunk[];
	patchTruncated?: boolean;
	/** The file name of an output Claude Code saved (`tool-results/<name>` of this session): `terminal.claude.full` field `saved`. */
	savedName?: string;
	userModified?: boolean;
	replaceAll?: boolean;
	writeType?: "create" | "update";
	// Grep, Glob
	filenames?: string[];
	numFiles?: number;
	numLines?: number;
	mode?: string;
	truncated?: boolean;
	// WebFetch
	url?: string;
	code?: number;
	codeText?: string;
	bytes?: number;
	durationMs?: number;
	// WebSearch
	query?: string;
	searchCount?: number;
	durationSeconds?: number;
	links?: { title?: string; url: string }[];
	// Agent
	status?: string;
	agentId?: string;
	isAsync?: boolean;
	agentType?: string;
	name?: string;
	color?: string;
	resolvedModel?: string;
	description?: string;
	// TaskCreate (`task`), TaskUpdate (`taskId`, `statusChange`, `updatedFields`), TeamCreate (`teamName`)
	task?: { id: string; subject?: string };
	statusChange?: { from?: string; to?: string };
	updatedFields?: string[];
	teamName?: string;
	// AskUserQuestion
	answers?: Record<string, string>;
	// SendMessage (routing.target, routing.summary)
	success?: boolean;
	target?: string;
	summary?: string;
	// TaskStop, Monitor, Skill, ToolSearch
	taskType?: string;
	command?: string;
	message?: string;
	taskId?: string;
	commandName?: string;
	matches?: number;
}

export interface PermissionView {
	decision: "accept" | "reject";
	source?: string;
	reasonType?: string;
}

export const PROJECTION = {
	string: 500,
	patchLines: VIEW_PATCH_LINES,
	links: 20,
	filenames: 200,
	answers: 8,
} as const;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const text = (
	v: unknown,
	max: number = PROJECTION.string,
): string | undefined =>
	typeof v === "string" ? cap(stripAnsi(v), max).text : undefined;
const num = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;
const bool = (v: unknown): boolean | undefined =>
	typeof v === "boolean" ? v : undefined;

/** Copies the defined values of `fields` onto `out` (keys with an undefined value are never set). */
function put(out: Rec, fields: Rec): void {
	for (const [key, value] of Object.entries(fields))
		if (value !== undefined) out[key] = value;
}

function projectFile(raw: unknown): ToolResultView["file"] | undefined {
	if (!isRec(raw)) return undefined;
	const out: Rec = {};
	put(out, {
		filePath: text(raw.filePath),
		numLines: num(raw.numLines),
		startLine: num(raw.startLine),
		totalLines: num(raw.totalLines),
	});
	const dimensions = isRec(raw.dimensions) ? raw.dimensions : undefined;
	const type = text(raw.type, 100);
	if (
		(type?.startsWith("image/") ?? false) ||
		typeof raw.base64 === "string" ||
		dimensions
	) {
		const image: Rec = {};
		put(image, {
			type,
			width: num(dimensions?.originalWidth) ?? num(dimensions?.displayWidth),
			height: num(dimensions?.originalHeight) ?? num(dimensions?.displayHeight),
		});
		out.image = image;
	}
	return Object.keys(out).length > 0
		? (out as ToolResultView["file"])
		: undefined;
}

function projectPatch(
	raw: unknown,
	caps: ParseCaps,
): {
	hunks: PatchHunk[];
	truncated: boolean;
} | null {
	if (!Array.isArray(raw)) return null;
	const hunks: PatchHunk[] = [];
	let budget: number = caps.patchLines;
	const lineChars = caps.patchLineChars ?? VIEW_PATCH_LINE_CHARS;
	let truncated = false;
	for (const hunk of raw) {
		if (!isRec(hunk) || !Array.isArray(hunk.lines)) continue;
		const all = hunk.lines.filter((l): l is string => typeof l === "string");
		const kept = all.slice(0, Math.max(0, budget));
		if (kept.length < all.length) truncated = true;
		if (kept.length === 0 && all.length > 0) continue;
		budget -= kept.length;
		hunks.push({
			oldStart: num(hunk.oldStart) ?? 0,
			oldLines: num(hunk.oldLines) ?? 0,
			newStart: num(hunk.newStart) ?? 0,
			newLines: num(hunk.newLines) ?? 0,
			lines: kept.map((l) => text(l, lineChars) ?? ""),
		});
	}
	return { hunks, truncated };
}

function projectLinks(raw: unknown): ToolResultView["links"] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const links: { title?: string; url: string }[] = [];
	for (const result of raw) {
		if (!isRec(result) || !Array.isArray(result.content)) continue;
		for (const item of result.content) {
			if (links.length >= PROJECTION.links) break;
			if (!isRec(item) || typeof item.url !== "string") continue;
			const title = text(item.title);
			links.push({
				...(title !== undefined ? { title } : {}),
				url: text(item.url, 2_000) ?? "",
			});
		}
	}
	return links.length > 0 ? links : undefined;
}

function projectAnswers(raw: unknown): Record<string, string> | undefined {
	if (!isRec(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [question, answer] of Object.entries(raw)) {
		if (Object.keys(out).length >= PROJECTION.answers) break;
		if (typeof answer === "string")
			out[question.slice(0, PROJECTION.string)] = text(answer) ?? "";
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function projectFilenames(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const names = raw
		.filter((n): n is string => typeof n === "string")
		.slice(0, PROJECTION.filenames)
		.map((n) => text(n) ?? "");
	return names.length > 0 ? names : undefined;
}

export function projectToolUseResult(
	raw: unknown,
	caps: ParseCaps = VIEW_CAPS,
): ToolResultView | undefined {
	if (!isRec(raw)) return undefined;
	const out: Rec = {};
	// Bash
	put(out, {
		stdout: text(raw.stdout, caps.result),
		stderr: text(raw.stderr, caps.result),
		interrupted: bool(raw.interrupted),
		isImage: bool(raw.isImage),
		noOutputExpected: bool(raw.noOutputExpected),
		backgroundTaskId: text(raw.backgroundTaskId),
	});
	// Read (file), Edit and Write
	put(out, { file: projectFile(raw.file), filePath: text(raw.filePath) });
	const patch = projectPatch(raw.structuredPatch, caps);
	if (patch) {
		out.structuredPatch = patch.hunks;
		if (patch.truncated) out.patchTruncated = true;
	}
	const writeType =
		raw.type === "create" || raw.type === "update"
			? raw.type
			: raw.originalFile === null
				? "create"
				: undefined;
	put(out, {
		userModified: bool(raw.userModified),
		replaceAll: bool(raw.replaceAll),
		writeType,
	});
	// Grep, Glob
	put(out, {
		filenames: projectFilenames(raw.filenames),
		numFiles: num(raw.numFiles),
		numLines: num(raw.numLines),
		mode: text(raw.mode),
		truncated: bool(raw.truncated),
	});
	// WebFetch, WebSearch
	put(out, {
		url: text(raw.url, 2_000),
		code: num(raw.code),
		codeText: text(raw.codeText),
		bytes: num(raw.bytes),
		durationMs: num(raw.durationMs),
		query: text(raw.query),
		searchCount: num(raw.searchCount),
		durationSeconds: num(raw.durationSeconds),
		links: projectLinks(raw.results),
	});
	// Agent (the `tmux_*`, prompt and outputFile fields are never copied)
	put(out, {
		status: text(raw.status),
		agentId: text(raw.agentId) ?? text(raw.agent_id),
		isAsync: bool(raw.isAsync),
		agentType: text(raw.agentType) ?? text(raw.agent_type),
		name: text(raw.name),
		color: text(raw.color),
		resolvedModel: text(raw.resolvedModel),
		description: text(raw.description),
	});
	// AskUserQuestion, SendMessage
	const routing = isRec(raw.routing) ? raw.routing : undefined;
	put(out, {
		answers: projectAnswers(raw.answers),
		success: bool(raw.success),
		target: text(routing?.target),
		summary: text(routing?.summary),
	});
	// the task tools: TaskCreate {task:{id,subject}}, TaskUpdate {taskId, statusChange{from,to}, updatedFields[]}, TeamCreate {team_name}
	const task = isRec(raw.task) ? raw.task : undefined;
	const taskId =
		typeof task?.id === "string" || typeof task?.id === "number"
			? String(task.id)
			: undefined;
	const change = isRec(raw.statusChange) ? raw.statusChange : undefined;
	put(out, {
		task:
			taskId !== undefined
				? {
						id: taskId.slice(0, 32),
						...(text(task?.subject, 200)
							? { subject: text(task?.subject, 200) }
							: {}),
					}
				: undefined,
		statusChange: change
			? {
					...(text(change.from, 40) ? { from: text(change.from, 40) } : {}),
					...(text(change.to, 40) ? { to: text(change.to, 40) } : {}),
				}
			: undefined,
		updatedFields: Array.isArray(raw.updatedFields)
			? raw.updatedFields
					.flatMap((f) => (typeof f === "string" ? [f.slice(0, 40)] : []))
					.slice(0, 20)
			: undefined,
		teamName: text(raw.team_name, 64) ?? text(raw.teamName, 64),
	});
	// TaskStop, Monitor, Skill, ToolSearch
	put(out, {
		taskType: text(raw.task_type) ?? text(raw.taskType),
		command: text(raw.command),
		message: text(raw.message),
		taskId: text(raw.taskId) ?? text(raw.task_id),
		commandName: text(raw.commandName),
		matches: Array.isArray(raw.matches) ? raw.matches.length : undefined,
	});
	return Object.keys(out).length > 0 ? (out as ToolResultView) : undefined;
}

export function projectPermission(raw: unknown): PermissionView | undefined {
	if (!isRec(raw)) return undefined;
	if (raw.decision !== "accept" && raw.decision !== "reject") return undefined;
	const source = text(raw.source, 40);
	const reasonType = text(raw.reasonType, 40);
	return {
		decision: raw.decision,
		...(source !== undefined ? { source } : {}),
		...(reasonType !== undefined ? { reasonType } : {}),
	};
}

/** `<persisted-output> Output too large (15.8KB). Full output saved to: ...` gives "15.8KB". */
export function persistedSize(value: string): string | undefined {
	if (!value.includes("<persisted-output>")) return undefined;
	return /Output too large \(([^)]{1,20})\)/.exec(value)?.[1];
}

/**
 * The file name of the output Claude Code saved to a file, from the text of the result: `... Full output saved to:
 * /home/u/.claude/projects/<folder>/<session id>/tool-results/<name>`. Only the shape is checked here; which folder and which
 * session the file belongs to is checked where it is read (full.ts).
 */
export function persistedSavedName(value: string): string | undefined {
	return persistedPath(value)?.name;
}

export interface SavedPath {
	folder: string;
	sessionId: string;
	name: string;
}

const SAVED_TO = /Full output saved to: (\S{1,1024})/;
const SAVED_PATH =
	/\/\.claude\/projects\/([A-Za-z0-9-]{1,255})\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/tool-results\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

export function persistedPath(value: string): SavedPath | undefined {
	if (!value.includes("<persisted-output>")) return undefined;
	const path = SAVED_TO.exec(value)?.[1];
	const m = path ? SAVED_PATH.exec(path) : null;
	return m
		? {
				folder: m[1] as string,
				sessionId: m[2] as string,
				name: m[3] as string,
			}
		: undefined;
}
