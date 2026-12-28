// What the page says about a tool result, from the view the server stored with the call (`ToolResultView`) and nothing else.
// Everything said here is a count or a word of that data.
import { ToolResultView } from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { ToolView } from "../tools";
import { visible } from "./text";

/** A level where one usually stands: at the start of a line, after a container's name or a time, or as `level=`. */
const LEVEL =
	/^(?:[^|\n]{0,80}\|\s*)?(?:\d[\d:T.,+Z/-]*\s+|[A-Z][a-z]{2} {1,2}\d{1,2} [\d:]+\s+|[\w.-]+\[\d+\]:\s+|[\w.-]+\s+(?=[\w.-]+\[\d+\]:)){0,4}\[?(ERROR|FATAL|WARNING|WARN)\b|\blevel["']?\s*[=:]\s*["']?(error|fatal|warning|warn)\b/;

/** How a line of a log is tinted, by the level it names itself. */
export function logTone(line: string): "is-bad" | "is-warn" | undefined {
	const found = LEVEL.exec(line);
	const level = (found?.[1] ?? found?.[2])?.toLowerCase();
	if (!level) return undefined;
	return level.startsWith("warn") ? "is-warn" : "is-bad";
}

/** The view of a finished call that ran; null for a call without one, as calls stored before views are. */
export function resultViewOf(tool: ToolView): ToolResultView | null {
	if (tool.state !== "ok") return null;
	const output = tool.output;
	if (typeof output !== "object" || output === null) return null;
	return once(checked, output, () => {
		const parsed = ToolResultView.safeParse(
			(output as { view?: unknown }).view,
		);
		return parsed.success ? parsed.data : null;
	});
}

// a thread is drawn again with every piece of a reply: what a stored result says is worked out once
const checked = new WeakMap<object, ToolResultView | null>();
const errorLines = new WeakMap<object, number>();

function once<T>(held: WeakMap<object, T>, key: object, make: () => T): T {
	const found = held.get(key);
	if (found !== undefined) return found;
	const made = make();
	held.set(key, made);
	return made;
}

/** "0.2 s", "6 s", "3 min 20 s". */
export function duration(ms: number): string {
	const seconds = ms / 1000;
	// what ran at all took some time: never "0 s"
	if (seconds < 10) return `${Math.max(0.1, Number(seconds.toFixed(1)))} s`;
	const whole = Math.round(seconds);
	if (whole < 60) return `${whole} s`;
	const rest = whole % 60;
	const minutes = `${Math.floor(whole / 60)} min`;
	return rest === 0 ? minutes : `${minutes} ${rest} s`;
}

export const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export const baseName = (path: string) =>
	path.replace(/\/+$/, "").split("/").at(-1) || path;

const inputOf = (tool: ToolView) =>
	typeof tool.input === "object" && tool.input !== null
		? (tool.input as Record<string, unknown>)
		: {};

/** The file a call read or changed, by the view's own path, else by the one the call was given. */
function fileOf(tool: ToolView, path: string | undefined): string {
	const given = inputOf(tool).path;
	const full = path ?? (typeof given === "string" ? given : "");
	return full === "" ? "the file" : baseName(full);
}

const NOUNS: Record<string, [string, string?]> = {
	machines_list: ["machine"],
	stacks_list: ["stack"],
	containers_list: ["container"],
	images_list: ["image"],
	volumes_list: ["volume"],
	networks_list: ["network"],
	files_list: ["entry", "entries"],
	files_status: ["file"],
	jobs_list: ["job"],
	iso_list: ["image"],
	lan_devices_list: ["device"],
	image_projects_list: ["image project"],
	agent_files_list: ["file"],
	attention_list: ["item"],
	activity_query: ["entry", "entries"],
	disk_usage: ["path"],
	app_list: ["app"],
	memory_timeline: ["entry", "entries"],
};

/** The lists whose state says whether a thing runs. */
const RUNS = new Set(["machines_list", "containers_list"]);

export type ListView = Extract<ToolResultView, { kind: "list" }>;

/** How many things a list holds, and what its State and Note columns say is wrong with them. */
export function listCount(tool: string, view: ListView): string {
	const [one, many] = NOUNS[tool] ?? ["row"];
	const left = view.cut?.lines ?? 0;
	const total = view.rows.length + left;
	const all = plural(total, one, many);
	const state = view.columns.indexOf("State");
	// of rows left out nothing is known but that there are
	if (state < 0 || left > 0) return all;
	const note = view.columns.indexOf("Note");
	const count = (test: (row: string[]) => boolean) =>
		view.rows.filter(test).length;
	const restarting = count((row) =>
		/^(?:restarting|crashloop)\b/.test(row[state] ?? ""),
	);
	const unhealthy = count((row) =>
		/\bunhealthy\b/.test(`${row[state] ?? ""} ${row[note] ?? ""}`),
	);
	const failed = count((row) => /^failed\b/.test(row[state] ?? ""));
	const running = count((row) => /^running\b/.test(row[state] ?? ""));
	const parts: string[] = [];
	if (RUNS.has(tool) && running < total) parts.push(`${running} of ${all} run`);
	else if (unhealthy > 0 && restarting === 0 && failed === 0)
		return `${unhealthy} of ${all} unhealthy`;
	else parts.push(all);
	if (restarting > 0)
		parts.push(
			`${restarting} ${restarting === 1 ? "keeps" : "keep"} restarting`,
		);
	if (failed > 0) parts.push(`${failed} failed`);
	if (unhealthy > 0) parts.push(`${unhealthy} unhealthy`);
	return parts.join(", ");
}

export type CommandView = Extract<ToolResultView, { kind: "command" }>;

/** How a command ended, and whether that is a failure; `open` where neither success nor failure can be said. */
export function commandEnd(view: CommandView): {
	text: string;
	failed: boolean;
	open?: boolean;
} {
	switch (view.end) {
		case "exit":
			if (view.exit === 0) return { text: "done", failed: false };
			// ended by a signal, say: it left no code
			if (view.exit === null || view.exit === undefined)
				return { text: "ended, no exit code", failed: false, open: true };
			return { text: `failed with code ${view.exit}`, failed: true };
		case "timeout":
			return { text: "ran out of time", failed: true };
		case "stopped":
			return { text: "stopped", failed: true };
		case "running":
			return { text: "was still running", failed: false, open: true };
		case "flooded":
			return { text: "printed too much", failed: true };
	}
}

export type JobResultView = Extract<ToolResultView, { kind: "job" }>;

/** The words for where a job stands. */
export function jobStanding(view: JobResultView): string {
	switch (view.state) {
		case "running": {
			const steps = view.steps;
			if (steps.length === 0) return "running";
			const at = steps.findIndex((step) => step.state === "running");
			const done = steps.filter((step) => step.state === "done").length;
			const step = at >= 0 ? at + 1 : Math.min(done + 1, steps.length);
			return `running, step ${step} of ${steps.length}`;
		}
		case "done": {
			const done =
				view.ms === undefined ? "done" : `done in ${duration(view.ms)}`;
			return view.warnings?.length ? `${done}, with a warning` : done;
		}
		case "failed":
			return "failed";
		// nothing brings these up to date, so they are said as what was seen then
		case "waiting":
			return view.id === undefined
				? "was waiting to start"
				: "waiting to start";
		case "approval":
			return "was waiting for approval";
		case "stopped":
			return "stopped";
	}
}

/** How many of the hits of a search are hits, not the lines around them, and in how many files. */
export function findCount(
	tool: string,
	view: Extract<ToolResultView, { kind: "find" }>,
): string {
	const found = view.hits.filter((hit) => !hit.around);
	const total = found.length + (view.cut?.lines ?? 0);
	if (tool === "files_grep") {
		// the files of the places that are left out are not known
		if (view.cut?.lines) return plural(total, "place");
		const files = new Set(found.map((hit) => hit.file)).size;
		return `${plural(total, "place")} in ${plural(files, "file")}`;
	}
	if (tool === "notes_search") return plural(total, "note");
	return plural(total, "entry", "entries");
}

export const clip = (text: string, chars = 90) =>
	text.length > chars ? `${text.slice(0, chars - 1)}…` : text;

export interface Described {
	/** What the closed line says after the verb and the target. */
	outcome: string;
	icon: IconName;
	failed: boolean;
	/** The row is open before the owner chooses: a change, and what failed or still runs. */
	opens: boolean;
}

const ICONS: Record<ToolResultView["kind"], IconName> = {
	command: "terminal",
	log: "list",
	read: "file-text",
	change: "file-diff",
	web: "globe",
	find: "search",
	list: "table",
	job: "clock",
	pairs: "info",
};

/**
 * The closed line of names and values: of the backups their counts, of the disks' overview how many there are, else the
 * first value.
 */
function pairsOutcome(
	tool: string,
	pairs: Extract<ToolResultView, { kind: "pairs" }>["pairs"],
): string {
	if (tool === "backups_status") {
		const counts = pairs.flatMap(({ name, value }) =>
			name && value !== undefined && /^\d+$/.test(value)
				? [`${value} ${name.charAt(0).toLowerCase()}${name.slice(1)}`]
				: [],
		);
		if (counts.length > 0) return counts.join(", ");
	}
	if (tool === "disk_usage" && pairs.every((pair) => pair.pairs))
		return plural(pairs.length, "file system");
	return pairs.find((pair) => pair.value !== undefined)?.value ?? "";
}

export function describeResult(
	tool: ToolView,
	view: ToolResultView,
): Described {
	const icon = ICONS[view.kind];
	const plain = (outcome: string): Described => ({
		outcome,
		icon,
		failed: false,
		opens: false,
	});
	switch (view.kind) {
		case "command": {
			const end = commandEnd(view);
			return {
				outcome: end.text,
				icon: end.failed ? "alert-circle" : icon,
				failed: end.failed,
				opens: end.failed,
			};
		}
		case "log": {
			const left = view.cut?.lines ?? 0;
			const errors = once(
				errorLines,
				view,
				() =>
					view.lines.filter((line) => logTone(visible(line)) === "is-bad")
						.length,
			);
			// of the older lines left out nothing is known: errors are counted in the newest
			return plain(
				errors > 0
					? `${plural(errors, "error")} in ${left > 0 ? "the last " : ""}${plural(view.lines.length, "line")}`
					: plural(view.lines.length + left, "line"),
			);
		}
		case "read":
			return plain(
				`${plural(view.lines.length + (view.cut?.lines ?? 0), "line")} of ${fileOf(tool, view.path)}`,
			);
		case "change": {
			const file = fileOf(tool, view.path);
			const { added, removed } = view;
			const outcome =
				added === 0 && removed === 0
					? `no lines changed in ${file}`
					: removed === 0
						? `${plural(added, "line")} added to ${file}`
						: added === 0
							? `${plural(removed, "line")} removed from ${file}`
							: `${plural(Math.max(added, removed), "line")} changed in ${file}`;
			return { ...plain(outcome), opens: true };
		}
		case "web":
			return plain(plural(view.hits.length + (view.cut?.lines ?? 0), "result"));
		case "find":
			return plain(findCount(tool.name, view));
		case "list":
			return plain(listCount(tool.name, view));
		case "job": {
			const failed = view.state === "failed";
			return {
				outcome: jobStanding(view),
				icon: failed ? "alert-circle" : icon,
				failed,
				opens:
					failed || view.state === "running" || Boolean(view.warnings?.length),
			};
		}
		case "pairs":
			return plain(clip(pairsOutcome(tool.name, view.pairs)));
	}
}

/** What the view leaves out, as one sentence; null when it has everything. */
export function cutNote(view: ToolResultView): string | null {
	const note = leftOut(view);
	// the view was cut from the text, so the text under Show raw has every line of it
	const kept =
		view.kind === "log"
			? view.lines.length
			: view.kind === "command"
				? view.out.length + view.err.length
				: 0;
	const lines = view.cut?.lines ?? 0;
	return note && kept && lines > 0
		? `${note} Show raw has all ${(kept + lines).toLocaleString("en-US")}.`
		: note;
}

/** Whether the lines that are left out of a view are the oldest ones, so that the note of them stands on top. */
export const olderCut = (view: ToolResultView): boolean =>
	(view.kind === "command" || view.kind === "log") &&
	(view.cut?.lines ?? 0) > 0;

function leftOut(view: ToolResultView): string | null {
	const { lines = 0, chars = 0 } = view.cut ?? {};
	const characters = chars > 0 ? plural(chars, "character") : "";
	if (lines > 0) {
		const older = olderCut(view);
		const unit = view.kind === "list" ? "row" : "line";
		const what = `${lines.toLocaleString("en-US")} ${older ? "older" : "more"} ${unit}${lines === 1 ? "" : "s"}`;
		return `${what}${characters ? ` (${characters})` : ""} ${lines === 1 ? "is" : "are"} not shown here.`;
	}
	return chars > 0
		? `${characters} ${chars === 1 ? "is" : "are"} not shown here.`
		: null;
}
