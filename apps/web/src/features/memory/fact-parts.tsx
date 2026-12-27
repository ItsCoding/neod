import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { formatShortDate } from "@/lib/format";
import type { FactRow } from "./facts-api";
import {
	BACKGROUND_LINE,
	howSure,
	KINDS,
	LEVELS,
	sourceShort,
	unconfirmed,
} from "./facts-model";
import { visible } from "./safe-text";

// The pieces of a fact that several screens show. A fact's text is only ever a text node: no markup, no link of its words.

export function LevelBadge({ fact }: { fact: FactRow }) {
	const level = LEVELS[howSure(fact)];
	return <Badge kind={level.badge}>{level.label}</Badge>;
}

export function FactTags({ fact }: { fact: FactRow }) {
	return (
		<>
			<LevelBadge fact={fact} />
			{fact.state === "replaced" ? (
				<Badge kind="neutral">Replaced</Badge>
			) : fact.state === "wrong" ? (
				<Badge kind="error">Wrong</Badge>
			) : null}
			{fact.said ? <Badge kind="outline">Said {fact.said} times</Badge> : null}
			{fact.faded ? <Badge kind="neutral">Faded</Badge> : null}
			{fact.pinned ? (
				<Badge kind="outline" icon="pin">
					Pinned
				</Badge>
			) : null}
		</>
	);
}

/** A fact in a list. `project`: the project's name, where the list holds several. */
export function FactLink({
	fact,
	project,
	isNew,
	meta = true,
}: {
	fact: FactRow;
	project?: string;
	isNew?: boolean;
	/** False: only the text and the tags. */
	meta?: boolean;
}) {
	return (
		<a
			className={`lrow is-link mf-row${fact.state === "current" ? "" : " is-gone"}`}
			href={`/memory/facts/${fact.id}`}
		>
			<div className="name-2">
				<b dir="auto">{visible(fact.title ?? fact.text)}</b>
				{fact.title ? (
					// what counts and is told is the sentence; the line above is only a title
					<span className="mf-quoted" dir="auto">
						“{visible(fact.text)}”
					</span>
				) : null}
				{meta ? (
					<span className="mf-meta">
						{isNew ? <span className="mf-new">New</span> : null}
						<span>{KINDS[fact.kind]}</span>
						{project === undefined ? null : <span>{visible(project)}</span>}
						<span>{formatShortDate(fact.happenedAt)}</span>
						<span className="mf-src">{visible(sourceShort(fact))}</span>
					</span>
				) : null}
				<span className="mf-tags">
					<FactTags fact={fact} />
				</span>
				{meta && unconfirmed(fact) ? (
					// "You said" alone does not say whether it was ever confirmed
					<span className="mf-meta">{BACKGROUND_LINE}</span>
				) : null}
			</div>
			<div className="lrow-trail">
				<Icon name="chevron-right" size="sm" />
			</div>
		</a>
	);
}
