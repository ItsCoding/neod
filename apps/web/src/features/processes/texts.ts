import {
	formatSize,
	type HistoryApp,
	type ProcessUse,
	type ShareLive,
} from "@neo/shared";
import { formatDate, formatTime, formatWeekdayDate } from "@/lib/format";
import type { OverviewSample } from "./useOverview";

/** The copy of the Processes part (design 5.1, as the approved mock has it) and the small sentences made from data. */

export const COLUMN_HELP = {
	read: "What the process made this server fetch from a disk or the NAS. Reads answered from memory do not count. It can include programs this one started that have ended.",
	write:
		"What the process wrote, counted when it wrote it. The disk or the NAS may get it about half a minute later. It can include programs this one started that have ended.",
	net: "Data sent and received. Apps with their own network show the app's total. Programs of the host count TCP only.",
	nas: "Shares this process had files or folders open on when neod last looked.",
} as const;
export type HelpKey = keyof typeof COLUMN_HELP;

/** The column help of a second box: it has no NAS shares, and it is not "this server". */
export const columnHelp = (box: string | undefined): Record<HelpKey, string> =>
	box === undefined
		? COLUMN_HELP
		: {
				...COLUMN_HELP,
				read: `What the process made ${box} fetch from a disk. Reads answered from memory do not count. It can include programs this one started that have ended.`,
				write:
					"What the process wrote, counted when it wrote it. The disk may get it about half a minute later. It can include programs this one started that have ended.",
			};

export const HELP_LABEL: Record<HelpKey, string> = {
	read: "Read",
	write: "Write",
	net: "Network",
	nas: "NAS",
};

/** The phone has no column headers: one "i" explains all of them (a second box has no NAS column). */
export const allHelp = (box?: string): string =>
	(Object.keys(COLUMN_HELP) as HelpKey[])
		.filter((k) => box === undefined || k !== "nas")
		.map((k) => `${HELP_LABEL[k]}: ${columnHelp(box)[k]}`)
		.join("\n\n");
export const ALL_HELP = allHelp();

export const FOOT =
	"Command lines are shortened, and passwords and tokens in them are hidden when they can be recognised. Choose a row to see the files it has open on the NAS.";
/** Under a second box's list, in place of the sentence about open files. */
export const boxFoot = (host: string): string =>
	`Command lines are shortened, and passwords and tokens in them are hidden when they can be recognised. NAS shares are mounted on ${host} only, so this computer has no NAS part.`;
export const KERNEL_TITLE =
	"Kernel threads. Data written to the NAS is counted for the program that wrote it, not here.";
export const NO_FILES = "No files open on a NAS share.";
export const DETAILS_FOOT =
	"File names are shown only here and in the history of the last 7 days.";
export const NOBODY_ON_THE_NAS =
	"No process has files open on a NAS share right now.";

/* ---- what is not known, said the same way by every part ------------------------------------------ */

// `partial` has several causes (a process that was not read, more files than are listed, a counter that was late), so
// the sentences name none.
export const NOT_ALL_READ_FILES =
	"neod could not see everything just now, so it cannot say that no files are open.";
export const NOT_ALL_READ_NAS =
	"neod could not see everything just now, so it cannot say that no process has files open on a NAS share.";
export const FIRST_LOOK = "neod is taking its first look.";
/** `total` is how many there are, said where the box cut its list. */
export const cutList = (box?: string, total?: number): string =>
	total === undefined
		? `The list does not show every process of ${box ?? "this host"}.`
		: `The list does not show every one of the ${count(total)} processes of ${box}.`;
export const CUT_LIST = cutList();
export const NOT_CURRENT = "These values are not current.";
export const HAS_ENDED = "This process has ended.";
export const NOT_HELD =
	"This process is not in the NAS list any more. It may have closed its files or ended.";
export const SHARED_NOT_COUNTED =
	"Processes that share an app's network are counted only in Group by app.";

/** The last look did not see everything: "nothing open" and "nobody" would be guesses (design 13.15). */
export const notAllRead = (shares: readonly ShareLive[]): boolean =>
	shares.some((share) => share.judgement.partial);

/** Before the second look there is no rate. */
export const firstLook = (sample: { windowMs: number }): boolean =>
	sample.windowMs === 0;

/**
 * A subscription's first event is the server's latest state, and an idle server looks at open files only after a share
 * moved: with no open file in it, nobody may have looked yet. And a server that never read the NFS tables answers "first
 * look" with no share for as long as that lasts: it has not looked at a file on one either.
 */
export const filesNotLookedAt = (
	first: boolean,
	sample: Pick<OverviewSample, "answer" | "shares" | "processes"> | null,
): boolean =>
	(sample?.answer.state === "first-look" && sample.shares.length === 0) ||
	(first && (sample?.processes ?? []).every((p) => p.nas.length === 0));

/* ---- numbers: below 500 B and what is unknown are "–", never zero ------------------------------ */

/** A rate or an amount under this shows as "–" and counts as nothing. */
export const QUIET_BYTES = 500;
export const QUIET_CPU = 0.05;

/** One decimal from 1 MB up to 99, as the list of the approved mock. */
export function sizeText(bytes: number): string {
	const [unit, per] =
		bytes >= 1e9
			? (["GB", 1e9] as const)
			: bytes >= 1e6
				? (["MB", 1e6] as const)
				: (["kB", 1e3] as const);
	if (bytes < 1e3) return formatSize(bytes);
	const v = bytes / per;
	if (unit === "kB") return `${Math.round(v)} kB`;
	if (v >= 100) return `${Math.round(v)} ${unit}`;
	const one = v.toFixed(1);
	return `${v >= 10 ? one.replace(/\.0$/, "") : one} ${unit}`;
}

export const rateText = (bytesPerSec: number): string =>
	bytesPerSec < QUIET_BYTES ? "–" : `${sizeText(bytesPerSec)}/s`;

export const cpuText = (pct: number): string =>
	pct < QUIET_CPU ? "–" : `${pct.toFixed(1)}%`;

export const memText = (bytes: number): string =>
	bytes > 0 ? sizeText(bytes) : "–";

export const netRates = (rxBps: number, txBps: number): string =>
	`↓ ${rateText(rxBps)} ↑ ${rateText(txBps)}`;

/* ---- apps -------------------------------------------------------------------------------------- */

/** A running process's app, or one of the history, which also has `unknown`. */
type App = HistoryApp;

export const appLabel = (app: App): string => {
	if (app.kind === "unknown") return "–";
	if (app.kind === "stack" && app.service)
		return `${app.name} › ${app.service}`;
	if (app.kind === "host") return "Host";
	if (app.kind === "kernel") return "Kernel";
	return app.name;
};

/** What the App column says of an app folded into one row. */
export const APP_KIND: Record<App["kind"], string> = {
	stack: "Stack",
	container: "Container",
	vm: "Machine",
	service: "Service",
	host: "Host",
	kernel: "Kernel",
	unknown: "–",
};

export const processCount = (n: number): string =>
	n === 1 ? "1 process" : `${n} processes`;

export const sharedNetwork = (others: number, app: string): string =>
	`This process shares its network with ${others} ${others === 1 ? "other" : "others"} in ${app}. Turn on Group by app to see it.`;

/** The network line of the details. "TCP only" for programs of the host, not for the NFS client's row. */
export function networkLine(p: ProcessUse): string {
	if (p.netSharedWith > 0)
		return sharedNetwork(p.netSharedWith, appLabel(p.app));
	const { net } = p;
	if (!net || net.rxBps + net.txBps < QUIET_BYTES) return "Network: –";
	const tcp = net.basis === "tcp" && !p.kernel ? " · TCP only" : "";
	return `Network: ${netRates(net.rxBps, net.txBps)}${tcp}`;
}

/* ---- what is open on the NAS ------------------------------------------------------------------- */

export interface ShareChip {
	share: string;
	count: number;
	/** Only folders and working folders are open. */
	folders: boolean;
}

export const chipText = ({ share, count, folders }: ShareChip): string =>
	`${share} · ${count} ${folders ? "folder" : "file"}${count === 1 ? "" : "s"}`;

type Use = ProcessUse["nas"][number];
type File = Use["files"][number];

export interface FileLine {
	head: string;
	/** The title of the badge "In use"; null when there is no badge. */
	inUse: string | null;
	sub: string;
}

/** "In use" is a moved position, and only for a holder that is likely or possible: one that is only open has none. */
export function fileLine(
	file: File,
	share: string,
	certainty: Use["certainty"],
): FileLine {
	const unmapped = file.place === "app" && !file.deleted;
	const path = file.deleted ? "(deleted)" : (file.path ?? "–");
	const sub: string[] = [];
	if (file.kind !== "file") sub.push("folder");
	if (file.inside) sub.push(`inside the app as ${file.inside}`);
	if (unmapped)
		sub.push(
			"the path as the app sees it; its place inside the share is not known",
		);
	if (file.deleted)
		sub.push("deleted while still open; the NAS no longer tells its name");
	const moved = file.movedBytes ?? 0;
	return {
		head: `${share}${unmapped ? ":" : " ›"} ${path}`,
		inUse:
			moved > 0 && certainty !== "open" && !file.deleted
				? `Its read or write position moved ${sizeText(moved)} since the last look. Reads from memory count here too.`
				: null,
		sub: sub.join(" · "),
	};
}

export const DETAIL_FILES_MAX = 5;

/** The files of the details: at most 5 over all shares, and how many more there are. */
export function detailFiles(nas: ProcessUse["nas"]): {
	lines: (FileLine & { key: string })[];
	more: number;
} {
	const all = nas.flatMap((use) =>
		use.files.map((file, i) => ({
			key: `${use.share} ${i}`,
			...fileLine(file, use.share, use.certainty),
		})),
	);
	const lines = all.slice(0, DETAIL_FILES_MAX);
	const unlisted = nas.reduce((n, use) => n + use.more, 0);
	return { lines, more: all.length - lines.length + unlisted };
}

/* ---- details ----------------------------------------------------------------------------------- */

/** "today 08:12", else "Mon 21 Dec, 22:04", on the host's clock; "–" when neod does not know when the host started. */
export function runningSince(
	startedAt: number | null,
	now: number,
	timeZone?: string,
): string {
	if (startedAt === null) return "–";
	const time = formatTime(startedAt, timeZone);
	if (formatDate(startedAt, timeZone) === formatDate(now, timeZone))
		return `today ${time}`;
	return `${formatWeekdayDate(startedAt, timeZone)}, ${time}`;
}

/** `/proc/<pid>/stat` counts a start time in hundredths of a second since the host started. */
export const TICKS_PER_SECOND = 100;

export const count = (n: number): string => n.toLocaleString("en-US");

/** "1 minute", "1,440 minutes". */
export const plural = (n: number, word: string): string =>
	`${count(n)} ${word}${n === 1 ? "" : "s"}`;
