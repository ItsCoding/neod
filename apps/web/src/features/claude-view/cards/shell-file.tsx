import type { PatchHunk, ToolCallItem } from "@neo/server";
import { diffCounts, diffFromStrings } from "./Diff";
import { Folded } from "./Folded";
import { flag, text } from "./fields";
import { ResultText } from "./generic";
import { CutFolded, isCut, PatchDiff } from "./more";
import { type CardProps, type CardSpec, registerCard } from "./registry";

const failed = (item: ToolCallItem) => item.result?.isError === true;
const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;
const firstLine = (value: string) => value.split("\n", 1)[0] ?? "";

function Badge({ children }: { children: string }) {
	return <span className="cv-badge">{children}</span>;
}

// Bash ----------------------------------------------------------------------------------------------------------------

const bash: CardSpec = {
	verb: "Bash",
	icon: "terminal",
	fits: (item) => text(item.input, "command") !== undefined,
	target: (item) => `$ ${firstLine(text(item.input, "command") ?? "")}`,
	result(item) {
		const view = item.result?.view;
		if (view?.interrupted) return "interrupted";
		if (failed(item)) return "error";
		if (view?.backgroundTaskId || flag(item.input, "run_in_background"))
			return "background";
		const stdout = view?.stdout ?? item.result?.text ?? "";
		if (view?.noOutputExpected || (stdout === "" && !view?.stderr))
			return "no output";
		return "ok";
	},
	Body({ item }) {
		const view = item.result?.view;
		const command = text(item.input, "command") ?? "";
		const description = text(item.input, "description");
		const hasStreams = view?.stdout !== undefined || view?.stderr !== undefined;
		const stdout = hasStreams
			? (view?.stdout ?? "")
			: (item.result?.text ?? "");
		return (
			<>
				{description ? <div className="cv-cap">{description}</div> : null}
				{command.includes("\n") ? (
					<pre className="cv-pre">{command}</pre>
				) : null}
				{stdout ? (
					<CutFolded
						text={stdout}
						cut={isCut(stdout)}
						src={item.result?.src}
						itemId={item.id}
						field={hasStreams ? "stdout" : "result"}
					/>
				) : null}
				{view?.stderr ? (
					<div className="cv-err">
						<div className="cv-lbl">stderr</div>
						<CutFolded
							text={view.stderr}
							cut={isCut(view.stderr)}
							src={item.result?.src}
							itemId={item.id}
							field="stderr"
						/>
					</div>
				) : null}
			</>
		);
	},
};

// Read ----------------------------------------------------------------------------------------------------------------

const read: CardSpec = {
	verb: "Read",
	icon: "file-text",
	fits: (item) => text(item.input, "file_path") !== undefined,
	target: (item) => text(item.input, "file_path") ?? "",
	result(item) {
		if (failed(item)) return null;
		const view = item.result?.view;
		if (view?.file?.image || view?.isImage) return "image";
		const lines = view?.file?.numLines;
		const total = view?.file?.totalLines;
		if (lines !== undefined && total !== undefined)
			return `${lines} of ${total} lines`;
		return null;
	},
	Body({ item }) {
		const file = item.result?.view?.file;
		const range =
			file?.startLine !== undefined && file.numLines !== undefined
				? `lines ${file.startLine} to ${file.startLine + file.numLines - 1}`
				: null;
		return (
			<>
				{range ? <div className="cv-cap">{range}</div> : null}
				<ResultText item={item} live={false} />
			</>
		);
	},
};

// Edit and Write ------------------------------------------------------------------------------------------------------

function editHunks(item: ToolCallItem): PatchHunk[] {
	const patch = item.result?.view?.structuredPatch;
	if (patch && patch.length > 0) return patch;
	const before = text(item.input, "old_string");
	const after = text(item.input, "new_string");
	return before !== undefined && after !== undefined
		? diffFromStrings(before, after)
		: [];
}

const edit: CardSpec = {
	verb: "Edit",
	icon: "edit",
	fits: (item) => text(item.input, "file_path") !== undefined,
	target: (item) => text(item.input, "file_path") ?? "",
	result(item) {
		if (failed(item)) return null;
		const { added, removed } = diffCounts(editHunks(item));
		return added || removed ? `+${added} -${removed}` : null;
	},
	Body({ item }) {
		const view = item.result?.view;
		return (
			<>
				{view?.userModified ||
				view?.replaceAll ||
				flag(item.input, "replace_all") ? (
					<div className="cv-badges">
						{view?.replaceAll || flag(item.input, "replace_all") ? (
							<Badge>replace all</Badge>
						) : null}
						{view?.userModified ? <Badge>changed by you</Badge> : null}
					</div>
				) : null}
				<PatchDiff item={item} hunks={editHunks(item)} />
			</>
		);
	},
};

const write: CardSpec = {
	verb: "Write",
	icon: "file-text",
	fits: (item) => text(item.input, "file_path") !== undefined,
	target: (item) => text(item.input, "file_path") ?? "",
	result(item) {
		if (failed(item)) return null;
		const type = item.result?.view?.writeType;
		return type === "create" ? "created" : type === "update" ? "updated" : null;
	},
	Body({ item }) {
		const patch = item.result?.view?.structuredPatch ?? [];
		if (patch.length > 0) return <PatchDiff item={item} hunks={patch} />;
		const content = text(item.input, "content");
		return content ? (
			<CutFolded
				text={content}
				cut={isCut(content)}
				src={item.src}
				itemId={item.id}
				field="content"
				moreLabel="Show the whole file"
			/>
		) : null;
	},
};

// Grep and Glob -------------------------------------------------------------------------------------------------------

/** Grep output `path:line:text` grouped under one heading per file; lines of another shape stay as they are. */
function groupByFile(output: string): string {
	// Each entry is a file with its rows, or a bare line of another shape.
	const entries: { file?: string; rows: string[]; bare?: string }[] = [];
	const byFile = new Map<string, string[]>();
	for (const line of output.replace(/\n$/, "").split("\n")) {
		const match = /^([^:\s][^:]*):(.*)$/.exec(line);
		if (!match) {
			entries.push({ rows: [], bare: line });
			continue;
		}
		const file = match[1] ?? "";
		const row = match[2] ?? "";
		const rows = byFile.get(file);
		if (rows) rows.push(row);
		else {
			const created = [row];
			byFile.set(file, created);
			entries.push({ file, rows: created });
		}
	}
	return entries
		.flatMap((entry) =>
			entry.file === undefined
				? [entry.bare ?? ""]
				: [entry.file, ...entry.rows.map((row) => `  ${row}`)],
		)
		.join("\n");
}

const grep: CardSpec = {
	verb: "Grep",
	icon: "search",
	fits: (item) => text(item.input, "pattern") !== undefined,
	target: (item) => text(item.input, "pattern") ?? "",
	result(item) {
		if (failed(item)) return null;
		const files = item.result?.view?.numFiles;
		return files !== undefined ? plural(files, "file", "files") : null;
	},
	Body({ item }) {
		const output = item.result?.text ?? "";
		return output ? (
			<CutFolded
				text={groupByFile(output)}
				cut={isCut(output)}
				src={item.result?.src}
				itemId={item.id}
				field="result"
			/>
		) : null;
	},
};

const GLOB_LINES = 20;

function globPaths(item: ToolCallItem): string[] {
	const names = item.result?.view?.filenames;
	if (names) return names;
	const output = item.result?.text ?? "";
	return output === "" ? [] : output.replace(/\n$/, "").split("\n");
}

const glob: CardSpec = {
	verb: "Glob",
	icon: "folder",
	fits: (item) => text(item.input, "pattern") !== undefined,
	target: (item) => text(item.input, "pattern") ?? "",
	result(item) {
		if (failed(item)) return null;
		const count = item.result?.view?.numFiles ?? globPaths(item).length;
		return plural(count, "path", "paths");
	},
	Body({ item }) {
		const paths = globPaths(item);
		return paths.length > 0 ? (
			<Folded text={paths.join("\n")} lines={GLOB_LINES} label="paths" />
		) : null;
	},
};

registerCard(["Bash"], bash);
registerCard(["Read"], read);
registerCard(["Edit"], edit);
registerCard(["Write"], write);
registerCard(["Grep"], grep);
registerCard(["Glob"], glob);

export type { CardProps };
