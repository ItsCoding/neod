// What stands around the text of a note of Memory: above it who wrote it, under it what the paragraphs rest on. Every
// name and sentence here is content and is drawn as text.

import type { MemoryFact, MemoryPageView } from "@neo/shared";
import { useEditorRef, useEditorVersion } from "platejs/react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { formatDate, formatDateTime } from "@/lib/format";
import { showInMap } from "../map/show";
import { useProjects } from "../queries";
import { visible } from "../safe-text";
import { type MemoryPageNote, useMemoryNote } from "./context";
import { refIds, shownParagraphs, sourceOrder } from "./model";

/** When neod's text on the page last changed, or null. */
function changedAt(view: MemoryPageView): number | null {
	const times = [
		...(view.writtenAt ? [view.writtenAt] : []),
		...[...shownParagraphs(view).values()].map((p) => p.changedAt),
	];
	return times.length > 0 ? Math.max(...times) : null;
}

function PageHead({ page }: { page: MemoryPageNote }) {
	const go = useGo();
	const view = page.view;
	if (!view) return null;
	const at = changedAt(view);
	return (
		<div className="mp-above">
			<div className="mp-head">
				<span className="dim t11">
					Memory · written by neod
					{at ? ` · changed ${formatDateTime(at)}` : ""}
				</span>
				<span className="grow" />
				<Button
					size="sm"
					icon="history"
					aria-expanded={page.historyOpen}
					onClick={() => page.setHistory(!page.historyOpen)}
				>
					History
				</Button>
				<Button
					size="sm"
					icon="network"
					onClick={() =>
						showInMap({ id: view.id, project: view.project, date: at ?? 0 }, go)
					}
				>
					Show in map
				</Button>
			</div>
			<p className="mp-note">
				<b>Written by neod</b> from your conversations. Change anything: what
				you write is kept.
			</p>
		</div>
	);
}

/** The line or banner above the text of a note of Memory. */
export function MemoryAbove() {
	const note = useMemoryNote();
	if (note?.kind === "page") return <PageHead page={note} />;
	if (note?.kind === "rules")
		return (
			<div className="mp-above">
				<Banner>
					neod reads these rules when it writes pages, and sends them to
					Anthropic with the facts. Only you change them.
				</Banner>
			</div>
		);
	return null;
}

function SourceRow({
	fact,
	n,
	project,
}: {
	fact: MemoryFact;
	n: number;
	project: string;
}) {
	const go = useGo();
	const source = fact.source;
	return (
		<li className="mp-src" data-source={fact.id} tabIndex={-1}>
			<span className="num dim">{n}</span>
			<div className="min0 grow">
				<button
					type="button"
					className="mp-src-t"
					dir="auto"
					onClick={() => go(`/memory/facts/${fact.id}`)}
				>
					{visible(fact.title ?? fact.text)}
				</button>
				<span className="dim t11">
					Fact · {project} · {formatDate(fact.happenedAt)}
				</span>
			</div>
			{source.type === "session" && source.stored ? (
				<Button
					size="sm"
					variant="ghost"
					icon="message-square"
					aria-label={`Conversation behind source ${n}`}
					onClick={() => go(`/memory/c/${source.session}/${source.number}`)}
				>
					Conversation
				</Button>
			) : null}
		</li>
	);
}

function Sources({ view }: { view: MemoryPageView }) {
	const go = useGo();
	const projects = useProjects().data;
	// Read from the editor as it is drawn, not from a selector: the page may arrive from the server after this was first
	// drawn without that counting as a change, and the editor is drawn again then.
	const editor = useEditorRef();
	useEditorVersion();
	const shown = shownParagraphs(view);
	const order = sourceOrder(refIds(editor.children), shown);
	const nameOf = (project: string | null) =>
		visible(
			project
				? (projects?.find((p) => p.id === project)?.name ?? "A project")
				: "No project",
		);
	return (
		<div className="mp-below">
			{shown.size === 0 ? (
				<p className="dim">Nothing from neod on this page right now.</p>
			) : null}
			{order.length > 0 ? (
				<section aria-labelledby="mp-sources">
					<h2 id="mp-sources">Sources</h2>
					<ol>
						{order.map((id, at) => {
							const fact = view.sources.find((s) => s.id === id);
							return fact ? (
								<SourceRow
									key={id}
									fact={fact}
									n={at + 1}
									project={nameOf(fact.project)}
								/>
							) : null;
						})}
					</ol>
				</section>
			) : null}
			{view.linked.length > 0 ? (
				<section aria-labelledby="mp-linked">
					<h2 id="mp-linked">Linked pages</h2>
					<div className="row g8 wrap-f">
						{view.linked.map((link) => (
							<button
								key={link.id}
								type="button"
								className="chip"
								onClick={() => go(`/notes/${link.noteId}`)}
							>
								{visible(link.title ?? "Untitled")}
							</button>
						))}
					</div>
				</section>
			) : null}
		</div>
	);
}

/** Under the text of a note of Memory. */
export function MemoryBelow() {
	const note = useMemoryNote();
	if (note?.kind !== "page" || !note.view) return null;
	return <Sources view={note.view} />;
}
