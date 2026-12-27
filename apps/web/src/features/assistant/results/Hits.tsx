import { NoteId, type ToolResultView } from "@neo/shared";
import type { ReactNode } from "react";
import { NavLink } from "@/components/shell/nav";
import { imageProjectHref, stackHref } from "@/features/docker/format";
import { wordMarks } from "@/features/memory/safe-text";
import { noteHref } from "@/features/notes/href";
import type { ToolView } from "../tools";
import { inputText, visible } from "./text";

type WebView = Extract<ToolResultView, { kind: "web" }>;
type FindView = Extract<ToolResultView, { kind: "find" }>;

/** The address of the `i`th result of a search, if it is a web address of the site the view names. */
function addressOf(
	output: unknown,
	i: number,
	site: string,
): string | undefined {
	const results = (output as { results?: unknown } | null)?.results;
	const url = Array.isArray(results)
		? (results[i] as { url?: unknown } | undefined)?.url
		: undefined;
	if (typeof url !== "string") return undefined;
	const found = URL.parse(url);
	return found &&
		(found.protocol === "https:" || found.protocol === "http:") &&
		found.hostname === site
		? found.href
		: undefined;
}

export function WebHits({ tool, view }: { tool: ToolView; view: WebView }) {
	return (
		<ul className="asst-res-hits">
			{view.hits.map((hit, i) => {
				const href = addressOf(tool.output, i, hit.site);
				const title = visible(hit.title || hit.site);
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: the hits of one stored result; they do not move
					<li key={i}>
						{href ? (
							<a href={href} target="_blank" rel="noopener noreferrer">
								{title}
							</a>
						) : (
							<b>{title}</b>
						)}
						<span>{visible(hit.site)}</span>
					</li>
				);
			})}
		</ul>
	);
}

/** The folder a search of files looked in, as the call named it. */
export function scopeOf(input: unknown): {
	said: string;
	href: string | undefined;
} {
	const scope = (input as { scope?: unknown } | null)?.scope;
	const stack = inputText(scope, "stack");
	if (stack)
		return { said: `in the stack ${stack}`, href: stackHref(stack, "files") };
	const project = inputText(scope, "imageProject");
	if (project)
		return {
			said: `in the image project ${project}`,
			href: imageProjectHref(project),
		};
	return { said: "", href: undefined };
}

/** `text` with the words that were searched for marked. */
function marked(text: string, words: readonly string[]): ReactNode[] {
	const out: ReactNode[] = [];
	let done = 0;
	for (const [from, to] of wordMarks(text, words)) {
		out.push(text.slice(done, from));
		out.push(<mark key={from}>{text.slice(from, to)}</mark>);
		done = to;
	}
	out.push(text.slice(done));
	return out;
}

export function FoundHits({ tool, view }: { tool: ToolView; view: FindView }) {
	const files = tool.name === "files_grep";
	const notes = tool.name === "notes_search";
	const folder = files ? scopeOf(tool.input).href : undefined;
	const words = files
		? [inputText(tool.input, "pattern")]
		: inputText(tool.input, "query").split(/\s+/);
	return (
		<ul className="asst-res-hits">
			{view.hits.map((hit, i) => {
				// a link only to what is surely there: the folder that was searched, or a note by neod's own id
				const id = notes ? NoteId.safeParse(hit.id) : undefined;
				const href = hit.around
					? undefined
					: id?.success
						? noteHref(id.data)
						: folder;
				return (
					<li
						// biome-ignore lint/suspicious/noArrayIndexKey: the hits of one stored result; they do not move
						key={i}
						className={hit.around ? "is-around" : undefined}
					>
						{hit.file !== undefined ? (
							<div>
								<b>{visible(hit.file)}</b>
								{hit.line !== undefined ? <span>line {hit.line}</span> : null}
								{href ? (
									<NavLink href={href}>
										{notes ? "Open in Notes" : "Open in Files"}
									</NavLink>
								) : null}
							</div>
						) : null}
						<code>{marked(visible(hit.text), words)}</code>
					</li>
				);
			})}
		</ul>
	);
}
