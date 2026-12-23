import type { NasAnswer } from "@neo/shared";
import { count, QUIET_BYTES, sizeText } from "./texts";

/**
 * The sentences of the NAS line (design 5.2) and of the NAS part's answer (5.3). They say what the server's answer says
 * and no more: a program is named only when `who` names it.
 */

/** A share that moved data never shows a zero it did not measure. */
export const shareRate = (bytesPerSec: number): string =>
	bytesPerSec < QUIET_BYTES
		? `under ${QUIET_BYTES} B/s`
		: `${sizeText(bytesPerSec)}/s`;

export function requestsText(perSec: number): string {
	if (perSec < 1) return "under 1 request/s";
	const n = Math.round(perSec);
	return `${count(n)} ${n === 1 ? "request" : "requests"}/s`;
}

const list = (names: readonly string[], last: "and" | "or"): string =>
	names.length < 2
		? (names[0] ?? "")
		: `${names.slice(0, -1).join(", ")} ${last} ${names.at(-1)}`;

/** "a", "a or b", "a, b or 2 more". */
export const whoText = ({ names, more }: NonNullable<NasAnswer["who"]>) =>
	more > 0 ? `${names.join(", ")} or ${more} more` : list(names, "or");

const VERB = {
	read: { does: "reads", doing: "reading", did: "read" },
	write: { does: "writes", doing: "writing", did: "wrote" },
} as const;

export interface NasLineText {
	/** What the dot shows. */
	dot: "data" | "requests" | "idle";
	text: string;
}

/** What is said after the rate when the answer names nobody. */
function lineNobody(why: NasAnswer["why"]): string {
	if (why === "nobody-open") return "no program has a file open there";
	if (why === "holders") return "no program with a file open there fits";
	if (why === "partial-list")
		return "neod could not see everything, so the program is not known";
	return "program not known";
}

/** The line above the process list; null without a share. */
export function nasLine(answer: NasAnswer): NasLineText | null {
	const { state, share, who, moreShares } = answer;
	if (state === "no-shares") return null;
	if (state === "first-look")
		return { dot: "idle", text: "NAS: first look in a few seconds" };
	if (state === "idle")
		return { dot: "idle", text: "NAS: not used by this server right now" };
	const more =
		moreShares > 0
			? ` · and ${moreShares} more ${moreShares === 1 ? "share" : "shares"}`
			: "";
	if (state === "requests")
		return {
			dot: "requests",
			text: `NAS: folder lists and file checks on ${share}, ${requestsText(answer.requestsPerSec)}, no data${more}`,
		};
	const tail = who
		? `${who.certainty === "likely" ? "likely" : "possibly"} ${whoText(who)}`
		: lineNobody(answer.why);
	return {
		dot: "data",
		text: `NAS: ${share} ${VERB[answer.direction ?? "read"].does} ${shareRate(answer.rateBps)}, ${tail}${more}`,
	};
}

/** What a change of is worth telling a screen reader: the state, the share, the program. Never a rate. */
export const lineSubject = (answer: NasAnswer): string =>
	JSON.stringify([answer.state, answer.share, answer.who ?? answer.why]);

/** What the cards know beside the answer (`answerFacts`), and whether there is a History part to point to. */
export interface AnswerFacts {
	/** The named program still has a file open on the share. */
	holds: boolean;
	/** Every other program there that works on the share did less than the named one. */
	othersLess: boolean;
	history: boolean;
}

export interface NasHeadline {
	tone: "busy" | "quiet" | "plain";
	title: string;
	second: string | null;
}

const NOW = "This server is using the NAS now";
const REQUESTS_ALONE = "Requests alone do not show which program sent them.";

export function nasHeadline(
	answer: NasAnswer,
	facts: AnswerFacts,
): NasHeadline {
	const { state, share, who } = answer;
	const plain = (title: string): NasHeadline => ({
		tone: "plain",
		title,
		second: null,
	});
	const busy = (title: string, second: string | null): NasHeadline => ({
		tone: "busy",
		title,
		second,
	});
	if (state === "no-shares") return plain("No NAS share is set up.");
	if (state === "first-look")
		return plain("neod is taking its first look at the NAS.");
	if (state === "idle")
		return {
			tone: "quiet",
			title:
				"This server is not using the NAS right now. If the NAS is busy, the work comes from the NAS itself or from another device.",
			second: facts.history ? "Was it busy earlier?" : null,
		};
	if (state === "requests") {
		const open = answer.openNames;
		return busy(
			`This server is listing folders or checking files on the NAS now (${share}, ${requestsText(answer.requestsPerSec)}). No data moves.`,
			open.length > 0
				? `${list(open, "and")} ${open.length === 1 ? "has" : "have"} files open there. ${REQUESTS_ALONE}`
				: REQUESTS_ALONE,
		);
	}
	const rate = shareRate(answer.rateBps);
	const verb = VERB[answer.direction ?? "read"];
	if (who) {
		const name = whoText(who);
		const likely = who.certainty === "likely";
		const title = `${NOW}: ${share} ${verb.does} ${rate}, ${likely ? "likely" : "possibly"} ${name}.`;
		if (!likely)
			return busy(
				title,
				"No program fits clearly better than the others, or none fits well.",
			);
		const why =
			answer.why === "moved" && answer.file
				? `${name} is ${verb.doing} ${answer.file.split("/").pop()} right now: its position in the file moved since the last look.`
				: `${name} ${facts.holds ? "has" : "had"} a file open there, and what it ${verb.did} fits the traffic.`;
		return busy(
			title,
			facts.othersLess
				? `${why} The other programs below ${verb.did} less, or only hold files open.`
				: why,
		);
	}
	const cannot = `So neod cannot say which program it is.${facts.history ? " The History part shows whether it keeps coming back." : ""}`;
	const head = `${NOW} (${share}, ${rate})`;
	if (answer.why === "nobody-open")
		return busy(`${head}, but no process has a file open there.`, cannot);
	if (answer.why === "holders")
		return busy(`${head}, but no program with a file open there fits.`, cannot);
	if (answer.why === "no-list")
		return busy(
			`${head}. The process list is not available, so no program can be named.`,
			null,
		);
	return busy(
		`${head}. neod could not see everything just now, so the program is not known.`,
		null,
	);
}
