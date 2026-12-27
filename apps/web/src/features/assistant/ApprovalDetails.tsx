import { Icon } from "@/components/icons";
import "@/features/docker/docker.css";
import { DiffView } from "@/features/docker/stack/DiffView";
import { diffLines, hunks } from "@/features/docker/yaml-tools";
import { visibleRaw } from "./results/text";

// What the approval card of a file tool shows (spec 3.8): the change itself, in the owner's words, instead of the input's JSON.
// `parseFileCall` understands the input the model gave; input it does not understand gives null and the card keeps its summary
// and the exact input (nothing here may throw on what a model sent).

const FIRST_LINES = 20;
const LINE_CHARS = 300;
/** Above this many lines (old and new together) an edit is described, not drawn: the diff table grows with the product. */
const DIFF_LINES_MAX = 600;

type Base = {
	/** "stack web" or "image project hello". */
	scope: string;
	liveData: boolean;
};

export type FileCall = Base &
	(
		| {
				tool: "files_edit";
				path: string;
				oldString: string;
				newString: string;
				replaceAll: boolean;
		  }
		| { tool: "files_write"; path: string; content: string }
		| { tool: "files_mkdir"; path: string }
		| { tool: "files_move"; from: string; to: string }
		| { tool: "files_delete"; paths: string[]; recursive: boolean }
		| {
				tool: "files_extract";
				path: string;
				target: "folder" | "here";
				onConflict: "ask" | "skip" | "replace";
				removeZip: boolean;
		  }
	);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null =>
	typeof value === "string" ? value : null;

/** A boolean field that may be missing (false) but, when present, must be one. */
function flag(record: Record<string, unknown>, key: string): boolean | null {
	const value = record[key];
	if (value === undefined) return false;
	return typeof value === "boolean" ? value : null;
}

function scopeLabel(value: unknown): string | null {
	if (!isRecord(value)) return null;
	const stack = text(value.stack);
	if (stack !== null && value.imageProject === undefined)
		return `stack ${stack}`;
	const project = text(value.imageProject);
	if (project !== null && value.stack === undefined)
		return `image project ${project}`;
	return null;
}

/** Every text of a call as it is drawn: what would change how it reads stands there as a mark. */
const marked = (value: unknown): unknown => {
	if (typeof value === "string") return visibleRaw(value);
	if (Array.isArray(value)) return value.map(marked);
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, marked(item)]),
	);
};

/** The call of a file tool as the card draws it, or null for another tool and for input that is not what the tool takes. */
export function parseFileCall(tool: string, given: unknown): FileCall | null {
	const input = marked(given);
	if (!isRecord(input)) return null;
	const scope = scopeLabel(input.scope);
	const liveData = flag(input, "liveData");
	if (scope === null || liveData === null) return null;
	const base = { scope, liveData };
	switch (tool) {
		case "files_edit": {
			const path = text(input.path);
			const oldString = text(input.oldString);
			const newString = text(input.newString);
			const replaceAll = flag(input, "replaceAll");
			if (
				path === null ||
				oldString === null ||
				newString === null ||
				replaceAll === null
			)
				return null;
			return { ...base, tool, path, oldString, newString, replaceAll };
		}
		case "files_write": {
			const path = text(input.path);
			const content = text(input.content);
			return path === null || content === null
				? null
				: { ...base, tool, path, content };
		}
		case "files_mkdir": {
			const path = text(input.path);
			return path === null ? null : { ...base, tool, path };
		}
		case "files_move": {
			const from = text(input.from);
			const to = text(input.to);
			return from === null || to === null ? null : { ...base, tool, from, to };
		}
		case "files_delete": {
			const recursive = flag(input, "recursive");
			const paths = input.paths;
			if (
				recursive === null ||
				!Array.isArray(paths) ||
				paths.length === 0 ||
				!paths.every((p): p is string => typeof p === "string")
			)
				return null;
			return { ...base, tool, paths, recursive };
		}
		case "files_extract": {
			const path = text(input.path);
			const removeZip = flag(input, "removeZip");
			const target = input.target;
			const onConflict = input.onConflict ?? "ask";
			if (
				path === null ||
				removeZip === null ||
				(target !== "folder" && target !== "here") ||
				(onConflict !== "ask" &&
					onConflict !== "skip" &&
					onConflict !== "replace")
			)
				return null;
			return { ...base, tool, path, target, onConflict, removeZip };
		}
		default:
			return null;
	}
}

const lineCount = (value: string) =>
	value === "" ? 0 : value.split("\n").length;
const cut = (line: string) =>
	line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}...` : line;

const HEAD: Record<
	FileCall["tool"],
	{ icon: "edit" | "file-text" | "folder" | "trash" | "archive"; verb: string }
> = {
	files_edit: { icon: "edit", verb: "Edit a file" },
	files_write: { icon: "file-text", verb: "Write a file" },
	files_mkdir: { icon: "folder", verb: "Make a folder" },
	files_move: { icon: "folder", verb: "Move" },
	files_delete: { icon: "trash", verb: "Delete" },
	files_extract: { icon: "archive", verb: "Unpack a zip" },
};

function Body({ call }: { call: FileCall }) {
	switch (call.tool) {
		case "files_edit": {
			const total = lineCount(call.oldString) + lineCount(call.newString);
			return (
				<>
					<div className="asst-fd-row">
						<code className="asst-fd-path">{call.path}</code>
					</div>
					{call.replaceAll ? (
						<div className="asst-fd-meta">
							Changes every occurrence of the text
						</div>
					) : null}
					{total > DIFF_LINES_MAX ? (
						<div className="asst-fd-meta">
							{`Replaces ${lineCount(call.oldString)} lines with ${lineCount(call.newString)} lines.`}
						</div>
					) : (
						<div className="asst-fd-diff">
							<DiffView
								hunks={hunks(diffLines(call.oldString, call.newString))}
								empty="The new text is the same as the old one."
							/>
						</div>
					)}
				</>
			);
		}
		case "files_write": {
			const bytes = new TextEncoder().encode(call.content).length;
			const lines = call.content === "" ? [] : call.content.split("\n");
			// a final line break does not start another line
			if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
			const first = lines.slice(0, FIRST_LINES).map(cut);
			return (
				<>
					<div className="asst-fd-row">
						<code className="asst-fd-path">{call.path}</code>
					</div>
					<div className="asst-fd-meta">{`${bytes} bytes, the whole text is replaced`}</div>
					{first.length > 0 ? <pre>{first.join("\n")}</pre> : null}
					{lines.length > FIRST_LINES ? (
						<div className="asst-fd-meta">{`... ${lines.length - FIRST_LINES} more lines`}</div>
					) : null}
				</>
			);
		}
		case "files_mkdir":
			return (
				<div className="asst-fd-row">
					<code className="asst-fd-path">{call.path}</code>
				</div>
			);
		case "files_move":
			return (
				<div className="asst-fd-row">
					<code className="asst-fd-path">{call.from}</code>
					<span className="asst-fd-arrow" aria-hidden="true">
						{" -> "}
					</span>
					<code className="asst-fd-path">{call.to}</code>
				</div>
			);
		case "files_delete":
			return (
				<>
					<ul className="asst-fd-list">
						{call.paths.map((path) => (
							<li key={path}>
								<code className="asst-fd-path">{path}</code>
							</li>
						))}
					</ul>
					{call.recursive ? (
						<div className="asst-fd-meta">
							Folders are deleted with everything inside
						</div>
					) : null}
				</>
			);
		case "files_extract":
			return (
				<>
					<div className="asst-fd-row">
						<code className="asst-fd-path">{call.path}</code>
					</div>
					<div className="asst-fd-meta">
						{call.target === "folder"
							? "Into a new folder named like the zip, next to it"
							: "Into the folder the zip is in"}
					</div>
					{call.onConflict === "replace" ? (
						<div className="asst-fd-warn">Existing files will be replaced</div>
					) : (
						<div className="asst-fd-meta">
							{call.onConflict === "skip"
								? "Existing files are kept"
								: "Nothing is replaced: names that already exist are listed first"}
						</div>
					)}
					{call.removeZip ? (
						<div className="asst-fd-meta">The zip is deleted afterwards</div>
					) : null}
				</>
			);
	}
}

/** The detail block of a file tool's card, in the style of the card's other blocks. */
export function ApprovalDetails({ call }: { call: FileCall }) {
	const head = HEAD[call.tool];
	return (
		<div className="asst-sh asst-fd">
			<div className="asst-sh-h">
				<Icon name={head.icon} />
				{`${head.verb} in ${call.scope}`}
			</div>
			<div className="asst-fd-body">
				<Body call={call} />
				{call.liveData ? (
					<div className="asst-fd-warn">
						This changes live data of a running service
					</div>
				) : null}
			</div>
		</div>
	);
}
