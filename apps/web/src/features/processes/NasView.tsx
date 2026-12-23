import type { ProcessUse } from "@neo/shared";
import clsx from "clsx";
import { type FocusEvent, useRef } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { holdOrder, type Shown } from "./held-order";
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
import { useHold } from "./use-hold";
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

/** A program on a card, as something that can hold its place. */
interface PersonRow {
	id: string;
	person: CardPerson;
	parent?: string;
	children: PersonRow[];
}

/**
 * The programs on each card in the places they have, held as the rows of the list are: while the pointer, the keyboard
 * focus or a finger is on the cards, or the details of one of them are open.
 */
function useHeldPeople(cards: readonly ShareCard[], holding: string | null) {
	const hold = useHold();
	const held = hold.held || holding !== null;
	// the name the focus is on: it stays while the order holds, however short its program was there
	const focused = useRef<string>(undefined);
	const last = useRef(new Map<string, Shown<PersonRow>[]>());
	const people = new Map(
		cards.map((card) => {
			const rows = card.people.map(
				(person): PersonRow => ({ id: person.row, person, children: [] }),
			);
			const shown = holdOrder(
				held ? (last.current.get(card.share) ?? null) : null,
				rows,
				new Map(rows.map((row) => [row.id, row])),
				{ keep: new Set([focused.current ?? "", holding ?? ""]) },
			);
			return [card.share, shown];
		}),
	);
	last.current = people;
	return {
		people,
		listProps: {
			ref: hold.ref,
			...hold.listProps,
			onFocusCapture: (event: FocusEvent<HTMLElement>) => {
				focused.current =
					event.target.closest<HTMLElement>("[data-row]")?.dataset.row;
			},
			onBlurCapture: (event: FocusEvent<HTMLElement>) => {
				if (!event.currentTarget.contains(event.relatedTarget))
					focused.current = undefined;
			},
		},
	};
}

export function NasView({
	live,
	holding,
	onSelect,
}: {
	live: ReturnType<typeof useOverview>;
	/** The details are open, or the focus is on its way back from them: the order holds. */
	holding: string | null;
	onSelect: Open;
}) {
	const data = live.sample ?? live.unavailable;
	const said = useRef({ subject: "", text: "" });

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
	const held = useHeldPeople(cards, holding);
	if (live.refused) return <NotOpened live={live} />;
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
						<div className="prc-shares" {...held.listProps}>
							{cards.map((card) => (
								<Share
									key={card.share}
									card={card}
									people={held.people.get(card.share) ?? []}
									onSelect={onSelect}
								/>
							))}
						</div>
						{data ? <p className="prc-foot">{FOOTNOTE}</p> : null}
					</>
				)}
			</div>
		</>
	);
}

function Share({
	card,
	people,
	onSelect,
}: {
	card: ShareCard;
	/** `card.people` in the places they are held in, and those that have left since. */
	people: readonly Shown<PersonRow>[];
	onSelect: Open;
}) {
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
			{people.length > 0 ? (
				<div className="prc-people">
					<h4>Who works on this share</h4>
					<ul>
						{people.map(({ row, ended }) => (
							<Person
								key={row.id}
								person={row.person}
								ended={ended}
								onSelect={onSelect}
							/>
						))}
					</ul>
				</div>
			) : null}
			{sentences(card.after)}
		</section>
	);
}

function Person({
	person,
	ended,
	onSelect,
}: {
	person: CardPerson;
	/** It left the card while the order held: it keeps its name and place, and nothing more is said of it. */
	ended: boolean;
	onSelect: Open;
}) {
	return (
		<li className="prc-person" data-ended={ended || undefined}>
			<div>
				{ended ? null : <CertaintyBadge certainty={person.certainty} />}
			</div>
			<div className="prc-person-name">
				<button
					type="button"
					data-row={person.row}
					// the button stays, so that the keyboard focus does; it opens nothing any more
					data-ended={ended || undefined}
					aria-disabled={ended || undefined}
					onClick={
						ended ? undefined : () => onSelect(person.row, person.process)
					}
				>
					{person.name}
					{person.count > 1 ? ` ×${person.count}` : ""}
				</button>
				<span>{person.app}</span>
			</div>
			<div className="prc-io">
				Read {ended ? "–" : rateText(person.readBps)} · Write{" "}
				{ended ? "–" : rateText(person.writeBps)}
				<em>all disks and shares</em>
			</div>
			{ended ? null : (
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
			)}
		</li>
	);
}
