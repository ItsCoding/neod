import type { ToolResultView } from "@neo/shared";
import { type ReactNode, useEffect, useState } from "react";
import { visible } from "./text";

type ReadView = Extract<ToolResultView, { kind: "read" }>;
type ChangeView = Extract<ToolResultView, { kind: "change" }>;

/** The language of a file by its ending, of those the common set of lowlight knows. */
const LANGUAGES: Record<string, string> = {
	yaml: "yaml",
	yml: "yaml",
	json: "json",
	ts: "typescript",
	tsx: "typescript",
	js: "javascript",
	mjs: "javascript",
	sh: "bash",
	bash: "bash",
	py: "python",
	go: "go",
	rs: "rust",
	sql: "sql",
	css: "css",
	html: "xml",
	xml: "xml",
	md: "markdown",
	ini: "ini",
	toml: "ini",
	conf: "ini",
	env: "ini",
};

function languageOf(path: string | undefined): string | undefined {
	const ending = /\.([\w]+)$/.exec(path ?? "")?.[1]?.toLowerCase();
	return ending ? LANGUAGES[ending] : undefined;
}

type Node = {
	type: string;
	value?: string;
	properties?: { className?: unknown };
	children?: Node[];
};

/** The tree of a highlighter as spans and text: nothing of it is read as markup. */
function painted(nodes: readonly Node[]): ReactNode[] {
	return nodes.map((node, i) => {
		if (node.type === "text") return node.value ?? "";
		const names = node.properties?.className;
		return (
			// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one line; they do not move
			<span key={i} className={Array.isArray(names) ? names.join(" ") : ""}>
				{painted(node.children ?? [])}
			</span>
		);
	});
}

/** Each line in the colours of its language, once the highlighter is loaded; null before, and for a kind it does not know. */
function useColours(
	lines: readonly string[],
	language: string | undefined,
): ReactNode[][] | null {
	const [colours, setColours] = useState<ReactNode[][] | null>(null);
	const text = lines.join("\n");
	useEffect(() => {
		setColours(null);
		if (!language) return;
		let live = true;
		void import("lowlight").then(({ common, createLowlight }) => {
			if (!live) return;
			const low = createLowlight(common);
			setColours(
				text
					.split("\n")
					.map((line) =>
						painted(low.highlight(language, line).children as Node[]),
					),
			);
		});
		return () => {
			live = false;
		};
	}, [text, language]);
	return colours;
}

/** The lines of a file with their numbers. */
export function FileLines({ view }: { view: ReadView }) {
	const lines = view.lines.map((line) => visible(line.text));
	const colours = useColours(lines, languageOf(view.path));
	return (
		<div className="asst-res-code">
			{view.lines.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines of one stored result; they do not move
				<div key={i} className="asst-res-ln">
					<i>{line.no ?? ""}</i>
					<code>{colours?.[i] ?? (lines[i] || " ")}</code>
				</div>
			))}
		</div>
	);
}

const MARK = { add: "+", del: "-", ctx: " " } as const;
const SAID = { add: "added", del: "removed", ctx: "" } as const;

/** A change line by line. What went and what came is told by a mark and said aloud, not by colour alone. */
export function ChangeLines({ view }: { view: ChangeView }) {
	return (
		<div className="asst-res-code is-diff">
			{view.lines.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines of one stored result; they do not move
				<div key={i} className={`asst-res-ln is-${line.type}`}>
					<i>{line.no}</i>
					<em aria-hidden="true">{MARK[line.type]}</em>
					<code>
						{SAID[line.type] ? (
							<span className="sr-only">{SAID[line.type]} </span>
						) : null}
						{visible(line.text) || " "}
					</code>
				</div>
			))}
		</div>
	);
}
