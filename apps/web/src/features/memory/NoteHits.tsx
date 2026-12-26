import type {
	MemoryNote,
	MemoryProjectSummary,
	MemoryRunningSummary,
} from "@neo/shared";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { formatShortDate } from "@/lib/format";
import { plural } from "./model";
import { NOTE_KINDS, SUMMARY_PARTS } from "./notes-words";
import { SafeText, visible, wordMarks } from "./safe-text";

// Notes and summaries that match a search. A model wrote them: shown as text, never as a link of their own.

function Hit({
	note,
	kind,
	title,
	text,
	project,
	words,
}: {
	note: MemoryNote | MemoryRunningSummary;
	kind: string;
	title: string;
	text: string;
	project: string;
	words: string[];
}) {
	const agent = "agent" in note && note.agent;
	const replaced = "replacedBy" in note && note.replacedBy;
	const quote =
		"quote" in note && note.quote ? `Your words: “${note.quote}”` : "";
	const body: ReactNode = (
		<>
			<div className="mm-hit-h">
				<span className="mm-kind">
					<Icon name="file-text" size="sm" />
					Note · {kind}
				</span>
				<bdi className="mm-hit-p">{visible(project)}</bdi>
				{agent ? <Badge kind="outline">Helper agent</Badge> : null}
				{note.imported ? <Badge kind="outline">From claude-mem</Badge> : null}
				{replaced ? <Badge kind="outline">Replaced</Badge> : null}
				<span className="mm-hit-time">{formatShortDate(note.at)}</span>
			</div>
			<div className="mm-hit-title" dir="auto">
				<SafeText
					text={title}
					marks={wordMarks(title, words)}
					flat=" "
					links={false}
				/>
			</div>
			{quote ? (
				<div className="mm-hit-t" dir="auto">
					<SafeText
						text={quote}
						marks={wordMarks(quote, words)}
						flat=" "
						links={false}
					/>
				</div>
			) : null}
			<div className="mm-hit-t" dir="auto">
				<SafeText
					text={text}
					marks={wordMarks(text, words)}
					flat=" "
					links={false}
				/>
			</div>
		</>
	);
	// an imported one has no conversation here to open
	if (!note.session) return <div className="mm-hit">{body}</div>;
	const at = "first" in note && note.first ? `/${note.first}` : "";
	return (
		<a className="mm-hit" href={`/memory/c/${note.session}${at}`}>
			{body}
		</a>
	);
}

export function NoteHits({
	notes,
	summaries,
	projects,
	words,
}: {
	notes: MemoryNote[];
	summaries: MemoryRunningSummary[];
	projects: readonly MemoryProjectSummary[];
	words: string[];
}) {
	const projectName = (id: string) =>
		projects.find((p) => p.id === id)?.name ?? "";
	const count = notes.length + summaries.length;
	if (count === 0) return null;
	return (
		<>
			<p className="mm-count">{plural(count, "note")}</p>
			<div className="card mm-hits mm-gap">
				{notes.map((note) => (
					<Hit
						key={note.id}
						note={note}
						kind={NOTE_KINDS[note.kind]}
						title={note.title}
						text={note.text}
						project={projectName(note.project)}
						words={words}
					/>
				))}
				{summaries.map((summary) => (
					<Hit
						key={summary.id}
						note={summary}
						kind="Summary"
						title={summary.asked || summary.done || "Summary"}
						text={SUMMARY_PARTS.filter(([part]) => part !== "asked")
							.map(([part]) => String(summary[part] ?? ""))
							.filter(Boolean)
							.join(" ")}
						project={projectName(summary.project)}
						words={words}
					/>
				))}
			</div>
		</>
	);
}
