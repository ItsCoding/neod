import {
	NAS_ANSWER_NAMES_MAX,
	NAS_ANSWER_OPEN_NAMES_MAX,
	type NasAnswer,
	type ShareJudgement,
} from "@neo/shared";

/**
 * The one answer of the NAS line and of the NAS part (design 5.2, 5.3): the busiest share and who causes its traffic. The
 * sentences are the web's.
 */

export interface AnswerShare {
	/** The share group's label, as in its judgement. */
	share: string;
	mounted: boolean;
	readBps: number;
	writeBps: number;
	requestsPerSec: number;
	/** The holders of this share by program key: the name to show, and the file on it that moved. */
	programs: ReadonlyMap<string, { name: string; file: string | null }>;
}

const NOTHING: Omit<NasAnswer, "state"> = {
	share: null,
	direction: null,
	rateBps: 0,
	requestsPerSec: 0,
	who: null,
	why: null,
	file: null,
	openNames: [],
	moreShares: 0,
};

export function answerOf(
	shares: readonly AnswerShare[],
	judgements: readonly ShareJudgement[],
	{
		helper,
		looked,
		tablesRead,
	}: { helper: "ok" | "down"; looked: boolean; tablesRead: boolean },
): NasAnswer {
	// shares are known from the NFS tables: an empty list before they were ever read is not "none set up"
	if (shares.length === 0 && tablesRead)
		return { ...NOTHING, state: "no-shares" };
	if (!looked) return { ...NOTHING, state: "first-look" };

	const busy = shares
		.flatMap((share) => {
			const judgement = judgements.find((j) => j.share === share.share);
			const traffic = judgement?.traffic;
			return share.mounted &&
				judgement &&
				(traffic === "data" || traffic === "requests")
				? [{ share, judgement }]
				: [];
		})
		// with data before without, then by bytes, then by requests
		.sort(
			(a, b) =>
				Number(b.judgement.traffic === "data") -
					Number(a.judgement.traffic === "data") ||
				b.share.readBps +
					b.share.writeBps -
					(a.share.readBps + a.share.writeBps) ||
				b.share.requestsPerSec - a.share.requestsPerSec,
		);
	const top = busy[0];
	if (!top) return { ...NOTHING, state: "idle" };

	const { share, judgement } = top;
	const names = (holders: ShareJudgement["holders"]) => [
		...new Set(holders.map((h) => share.programs.get(h.key)?.name ?? h.key)),
	];
	const answer = {
		...NOTHING,
		share: share.share,
		requestsPerSec: share.requestsPerSec,
		moreShares: busy.length - 1,
		why: helper === "down" ? ("no-list" as const) : null,
	};
	if (judgement.traffic === "requests")
		return {
			...answer,
			state: "requests",
			openNames:
				helper === "down"
					? []
					: names(judgement.holders).slice(0, NAS_ANSWER_OPEN_NAMES_MAX),
		};

	const direction = share.readBps >= share.writeBps ? "read" : "write";
	const data = {
		...answer,
		state: "data" as const,
		direction,
		rateBps: direction === "read" ? share.readBps : share.writeBps,
	} satisfies NasAnswer;
	if (helper === "down") return data;

	// Only who was named for this direction: a likely reader says nothing about what is written.
	const here = judgement.holders.filter(
		(h) => h.direction === direction || h.alsoPossible === direction,
	);
	const likely = here.filter(
		(h) => h.certainty === "likely" && h.direction === direction,
	);
	const chosen = likely.length > 0 ? likely : here;
	const first = chosen[0];
	if (!first)
		return {
			...data,
			why:
				// also when somebody is named for the other direction: what was not read may be the one for this
				judgement.partial
					? "partial-list"
					: judgement.holders.length === 0
						? "nobody-open"
						: "holders",
		};
	const all = names(chosen);
	const certainty = likely.length > 0 ? "likely" : "possible";
	const file = first.moved
		? (share.programs.get(first.key)?.file ?? null)
		: null;
	const moved = certainty === "likely" && file !== null;
	return {
		...data,
		who: {
			certainty,
			names: all.slice(0, NAS_ANSWER_NAMES_MAX),
			more: Math.max(0, all.length - NAS_ANSWER_NAMES_MAX),
		},
		why: certainty === "possible" ? "possible" : moved ? "moved" : "fits",
		file: moved ? file : null,
	};
}
