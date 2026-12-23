import type { ProcessUse } from "@neo/shared";
import clsx from "clsx";
import { useRef } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { InUse, ShareSquare } from "./marks";
import { NotOpened, OldNotices } from "./Notices";
import {
	answerFacts,
	type CardPerson,
	type ShareCard,
	shareCards,
} from "./nas-cards";
import { lineSubject, type NasHeadline, nasHeadline } from "./nas-texts";
import { filesNotLookedAt, rateText } from "./texts";
import type { useOverview } from "./useOverview";

/**
 * The NAS part (design 5.3): one answer, what the badges mean, and a card per share with who holds something on it.
 * Read-only; a program's name opens its details.
 */

const BADGES: Record<
	CardPerson["certainty"],
	{ kind: BadgeKind; className?: string; label: string; means: string }
> = {
	likely: {
		kind: "warn",
		label: "Likely cause",
		means:
			"Has a file open there, and its reading or writing fits the traffic best.",
	},
	possible: {
		kind: "outline",
		className: "prc-possible",
		label: "Possible cause",
		means:
			"Also has a file open there and also read or wrote, but it fits less well.",
	},
	open: {
		kind: "outline",
		label: "Has files open",
		means:
			"Keeps a file or folder open there. This alone does not mean it causes traffic.",
	},
};

const FOOTNOTE =
	"Share totals are measured by this server's NFS client. Which process caused them is worked out from open files and disk use; it is shown as likely or possible, never as certain.";

const CertaintyBadge = ({
	certainty,
}: {
	certainty: CardPerson["certainty"];
}) => {
	const badge = BADGES[certainty];
	return (
		<Badge kind={badge.kind} className={badge.className}>
			{badge.label}
		</Badge>
	);
};

type Open = (row: string, process: ProcessUse) => void;

export function NasView({
	live,
	onSelect,
}: {
	live: ReturnType<typeof useOverview>;
	onSelect: Open;
}) {
	const data = live.sample ?? live.unavailable;
	const said = useRef({ subject: "", text: "" });
	if (live.refused) return <NotOpened live={live} />;

	const answer = data?.answer;
	const shares = data?.shares ?? [];
	const cards = data
		? shareCards({
				shares,
				processes: live.sample?.processes ?? [],
				windowMs: live.sample?.windowMs ?? 0,
				firstLook: answer?.state === "first-look",
				unlooked: filesNotLookedAt(live.first, live.sample?.processes ?? []),
				listed: live.sample !== null,
				stale: live.sample?.stale ?? false,
			})
		: [];
	const headline: NasHeadline = answer
		? nasHeadline(answer, {
				...answerFacts(answer, shares, cards),
				// there is no History part to point to yet
				history: false,
			})
		: {
				tone: "plain",
				title: "neod is taking its first look at the NAS.",
				second: null,
			};
	if (answer) {
		const subject = lineSubject(answer);
		if (said.current.subject !== subject)
			said.current = { subject, text: headline.title };
	}
	const seen = new Set(cards.flatMap((c) => c.people.map((p) => p.certainty)));
	const legend = (["likely", "possible", "open"] as const).filter((c) =>
		seen.has(c),
	);

	return (
		<>
			<OldNotices live={live} />
			<div className={clsx("prc-nas", live.sample?.stale && "prc-stale")}>
				<span className="sr-only" role="status">
					{said.current.text}
				</span>
				{answer?.state === "no-shares" ? (
					<Card>
						<Empty
							icon="hard-drive"
							title={headline.title}
							actions={
								<NavLink className="btn btn-secondary" href="/disk/nas">
									Open Storage
								</NavLink>
							}
						/>
					</Card>
				) : (
					<>
						<div className="prc-verdict" data-tone={headline.tone}>
							<i />
							<div>
								<h2 className="prc-verdict-title">{headline.title}</h2>
								{headline.second ? <p>{headline.second}</p> : null}
							</div>
						</div>
						{legend.length > 0 ? (
							<dl className="prc-legend">
								{legend.map((c) => (
									<div key={c}>
										<dt>
											<CertaintyBadge certainty={c} />
										</dt>
										<dd>{BADGES[c].means}</dd>
									</div>
								))}
							</dl>
						) : null}
						{cards.map((card) => (
							<Share key={card.share} card={card} onSelect={onSelect} />
						))}
						{data ? <p className="prc-foot">{FOOTNOTE}</p> : null}
					</>
				)}
			</div>
		</>
	);
}

function Share({ card, onSelect }: { card: ShareCard; onSelect: Open }) {
	const sentences = (list: string[]) =>
		list.map((text) => (
			<p className="prc-msg" key={text}>
				{text}
			</p>
		));
	return (
		<section className="card" aria-label={card.share}>
			<div className="card-h prc-share-h">
				<h3 className="card-title">
					<ShareSquare share={card.share} />
					{card.share}
				</h3>
				<div>
					<div className="prc-rates">{card.rates ?? "–"}</div>
					{card.ops ? <div className="prc-ops">{card.ops}</div> : null}
				</div>
			</div>
			{sentences(card.before)}
			{card.people.length > 0 ? (
				<div className="prc-people">
					<h4>Who works on this share</h4>
					<ul>
						{card.people.map((person) => (
							<Person key={person.key} person={person} onSelect={onSelect} />
						))}
					</ul>
				</div>
			) : null}
			{sentences(card.after)}
		</section>
	);
}

function Person({ person, onSelect }: { person: CardPerson; onSelect: Open }) {
	return (
		<li className="prc-person">
			<div>
				<CertaintyBadge certainty={person.certainty} />
			</div>
			<div className="prc-person-name">
				<button
					type="button"
					data-row={person.row}
					onClick={() => onSelect(person.row, person.process)}
				>
					{person.name}
					{person.count > 1 ? ` ×${person.count}` : ""}
				</button>
				<span>{person.app}</span>
			</div>
			<div className="prc-io">
				Read {rateText(person.readBps)} · Write {rateText(person.writeBps)}
				<em>all disks and shares</em>
			</div>
			<ul className="prc-held">
				{person.files.map((file) => (
					<li className="prc-hfile" key={file.key}>
						<span title={file.title}>
							{file.text}
							{file.title ? (
								<span className="sr-only">: {file.title}</span>
							) : null}
						</span>
						<InUse title={file.inUse} />
					</li>
				))}
				{person.more ? (
					<li className="prc-hfile prc-more">{person.more}</li>
				) : null}
			</ul>
		</li>
	);
}
