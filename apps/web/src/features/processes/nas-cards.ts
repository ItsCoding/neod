import type { NasAnswer, ProcessUse, ShareLive } from "@neo/shared";
import type { AnswerFacts } from "./nas-texts";
import { requestsText } from "./nas-texts";
import { undescribed } from "./order";
import {
	appLabel,
	count,
	FIRST_LOOK,
	fileLine,
	NOT_ALL_READ_FILES,
	sizeText,
} from "./texts";

/**
 * One card per share of the NAS part (design 5.3): its numbers, who holds something on it and what is said when nobody is
 * named. How sure neod is of a program comes from the share's judgement only; a row of the list can be older.
 */

type Certainty = ShareLive["judgement"]["holders"][number]["certainty"];
type Use = ProcessUse["nas"][number];
type File = Use["files"][number];

export interface CardFile {
	key: string;
	text: string;
	/** For a path that is not the one in the share. */
	title?: string;
	/** The title of the badge "In use"; null when there is none. */
	inUse: string | null;
}

export interface CardPerson {
	/** The program: all processes of one app with one name. */
	key: string;
	/** The entry's place in the list, for the focus to come back to. */
	row: string;
	certainty: Certainty;
	name: string;
	count: number;
	app: string;
	readBps: number;
	writeBps: number;
	files: CardFile[];
	/** What is open and not listed, in words. */
	more: string | null;
	/** The process the details are about: the one with the most bytes. */
	process: ProcessUse;
}

export interface ShareCard {
	share: string;
	/** Null when there is no number: not mounted, or not looked twice yet. */
	rates: string | null;
	/** The kinds of requests in the window; null when neod's own check was all. */
	ops: string | null;
	/** Sentences above the people, and below them. */
	before: string[];
	people: CardPerson[];
	after: string[];
}

export interface CardsGiven {
	shares: readonly ShareLive[];
	processes: readonly ProcessUse[];
	/** What the share numbers cover. */
	windowMs: number;
	/** No rate is known yet. */
	firstLook: boolean;
	/** Nobody may have looked at open files yet. */
	unlooked: boolean;
	/** There is a process list. */
	listed: boolean;
	/** The list is the last good one: the helper did not answer, and the answer names no program. */
	stale: boolean;
}

const FILES_MAX = 5;
const WHY =
	"The requests come from a short access between two looks, from changes written out later, or from checks of folders and file details.";
const RANK: Record<Certainty, number> = { likely: 0, possible: 1, open: 2 };

const plural = (n: number, word: string) =>
	`${count(n)} ${word}${n === 1 ? "" : "s"}`;
const bytes = (p: { readBps: number; writeBps: number }) =>
	p.readBps + p.writeBps;

function filesOf(
	uses: readonly Use[],
	share: string,
	certainty: Certainty,
): Pick<CardPerson, "files" | "more"> {
	// the same file of several processes is one line; a deleted one has no name to be the same by
	const found = new Map<string, File>();
	uses.forEach((use, u) => {
		use.files.forEach((file, f) => {
			const id = file.deleted
				? `deleted ${u} ${f}`
				: JSON.stringify([file.place, file.path, file.inside, file.kind]);
			const have = found.get(id);
			if (!have || (file.movedBytes ?? 0) > (have.movedBytes ?? 0))
				found.set(id, file);
		});
	});
	const all = [...found]
		.sort(([, a], [, b]) => (b.movedBytes ?? 0) - (a.movedBytes ?? 0))
		.map(([key, file]): CardFile => {
			const path = file.deleted ? "(deleted)" : (file.path ?? "–");
			return {
				key,
				text: file.kind === "file" ? path : `${path} (folder)`,
				...(file.place === "app" && !file.deleted
					? {
							title:
								"the path as the app sees it; its place inside the share is not known",
						}
					: {}),
				inUse: fileLine(file, share, certainty).inUse,
			};
		});
	const files = all.slice(0, FILES_MAX);
	const unlisted = uses.reduce((n, use) => n + use.more, 0);
	const rest = all.length - files.length + unlisted;
	// what two processes did not list may be the same files: then there is no number to give
	const unknown = unlisted > 0 && uses.length > 1;
	return {
		files,
		more: unknown ? "and more" : rest > 0 ? `and ${rest} more` : null,
	};
}

/** The programs on a share, and whether one that is named for its traffic has left the list. */
function peopleOf(
	share: ShareLive,
	programs: ReadonlyMap<string, ProcessUse[]>,
	processes: readonly ProcessUse[],
	stale: boolean,
): { people: CardPerson[]; gone: boolean } {
	const judged = new Map(
		share.judgement.holders.map((h) => [
			h.key,
			// over an old list the answer names no program, and no badge does
			stale ? ("open" as const) : h.certainty,
		]),
	);
	const keys = new Set([
		...judged.keys(),
		...processes
			.filter((p) => p.nas.some((use) => use.share === share.share))
			.map((p) => p.program),
	]);
	let gone = false;
	const people = [...keys].flatMap((key): CardPerson[] => {
		const certainty = judged.get(key) ?? "open";
		const members = programs.get(key);
		const holds = (p: ProcessUse) =>
			p.nas.some((use) => use.share === share.share);
		const [busiest] = [...(members ?? [])].sort(
			(a, b) =>
				bytes(b) - bytes(a) ||
				Number(holds(b)) - Number(holds(a)) ||
				a.pid - b.pid,
		);
		if (!members || !busiest) {
			gone ||= certainty !== "open";
			return [];
		}
		const uses = members.flatMap((p) =>
			p.nas.filter((use) => use.share === share.share),
		);
		return [
			{
				key,
				row: `nas:${share.share}:${key}`,
				certainty,
				name: busiest.name,
				count: members.length,
				app: undescribed(busiest) ? "–" : appLabel(busiest.app),
				readBps: members.reduce((n, p) => n + p.readBps, 0),
				writeBps: members.reduce((n, p) => n + p.writeBps, 0),
				...filesOf(uses, share.share, certainty),
				process: busiest,
			},
		];
	});
	people.sort(
		(a, b) =>
			RANK[a.certainty] - RANK[b.certainty] ||
			bytes(b) - bytes(a) ||
			a.name.localeCompare(b.name) ||
			a.key.localeCompare(b.key),
	);
	return { people, gone };
}

/** The sentences under the people: why nobody is named, or that nobody holds anything. */
function afterOf(
	share: ShareLive,
	people: readonly CardPerson[],
	gone: boolean,
	given: CardsGiven,
	quiet: boolean,
): string[] {
	const { traffic, named, reason, partial } = share.judgement;
	if (!given.listed)
		return [
			"The process list is not available, so it is not known who has files open here.",
		];
	const after: string[] = [];
	if (named === "nobody" && (traffic === "data" || traffic === "requests")) {
		if (reason === "nobody-open" && people.length === 0)
			after.push(
				`No process on this server has a file open on ${share.share}. ${WHY}`,
			);
		if (reason === "idle")
			after.push(
				`None of the programs with a file open on ${share.share} read or wrote just now. ${WHY}`,
			);
		if (reason === "no-fit")
			after.push(
				`The programs with a file open on ${share.share} read or wrote something just now, but not in amounts that fit this traffic. ${WHY}`,
			);
		if (reason === "partial-list")
			after.push(
				"neod could not see everything just now, so the program is not known.",
			);
	}
	if (gone && people.every((p) => p.certainty === "open"))
		after.push(
			"A program named for this traffic is not in the process list any more.",
		);
	if (people.length > 0 || after.length > 0) return after;
	if (partial || given.stale) return [NOT_ALL_READ_FILES];
	if (given.unlooked) return [FIRST_LOOK];
	return quiet ? ["No process on this server has a file open here."] : [];
}

export function shareCards(given: CardsGiven): ShareCard[] {
	const programs = new Map<string, ProcessUse[]>();
	for (const p of given.processes) {
		const members = programs.get(p.program);
		if (members) members.push(p);
		else programs.set(p.program, [p]);
	}
	return given.shares.map((share) => {
		const card: ShareCard = {
			share: share.share,
			rates: null,
			ops: null,
			before: [],
			people: [],
			after: [],
		};
		if (!share.mounted) {
			card.before.push(
				"Not mounted right now: nothing reaches the NAS through this share.",
			);
			return card;
		}
		const { people, gone } = peopleOf(
			share,
			programs,
			given.processes,
			given.stale,
		);
		card.people = people;
		if (given.firstLook) return card;
		const neodOnly = share.judgement.traffic === "neod-check";
		card.rates = `Reads ${sizeText(share.readBps)}/s · Writes ${sizeText(share.writeBps)}/s · ${requestsText(share.requestsPerSec)}`;
		if (neodOnly)
			card.before.push("Only neod's own share check (once a minute).");
		// the event of a server without a process list carries no window: then there is no "last {s} s" to say
		else if (given.windowMs > 0) {
			const { data, list, check } = share.ops;
			card.ops = `In the last ${Math.round(given.windowMs / 1000)} s: ${count(data)} data, ${plural(list, "folder listing")}, ${plural(check, "check")}`;
		}
		card.after = afterOf(share, people, gone, given, !neodOnly);
		return card;
	});
}

/** What the answer's second line may add: only what the cards show to be so. */
export function answerFacts(
	answer: NasAnswer,
	shares: readonly ShareLive[],
	cards: readonly ShareCard[],
): Pick<AnswerFacts, "holds" | "othersLess"> {
	const share = shares.find((s) => s.share === answer.share);
	const people = cards.find((c) => c.share === answer.share)?.people ?? [];
	const way = answer.direction === "write" ? "writeBps" : "readBps";
	const key = share?.judgement.holders.find(
		(h) => h.certainty === "likely" && h.direction === answer.direction,
	)?.key;
	const named = people.find((p) => p.key === key);
	if (!share || !named) return { holds: false, othersLess: false };
	const others = people.filter((p) => p !== named);
	return {
		holds: named.files.length > 0,
		othersLess:
			// after a look that missed something, another may have done more
			!share.judgement.partial &&
			others.length > 0 &&
			others.every((p) => p.certainty === "open" || p[way] < named[way]),
	};
}
