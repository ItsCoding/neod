import type { Shown } from "./held-order";
import type { ListRow } from "./order";
import {
	cpuText,
	memText,
	QUIET_BYTES,
	rateText,
	type ShareChip,
} from "./texts";

/** What the table and the cards say for one row, as text. */
export interface Cells {
	cpu: string;
	mem: string;
	read: string;
	write: string;
	/** Null shows "–". */
	net: { rx: string; tx: string; tcpOnly: boolean } | null;
	netNote: string | null;
	/** `color`: the share's place among the shares. */
	chips: (ShareChip & { color: number })[];
}

export type ShareColor = (share: string) => number;

/** An ended row keeps its name and says nothing about what it uses. */
export function cellsOf(
	row: ListRow,
	ended: boolean,
	color: ShareColor,
): Cells {
	if (ended)
		return {
			cpu: "–",
			mem: "–",
			read: "–",
			write: "–",
			net: null,
			netNote: null,
			chips: [],
		};
	const { net } = row;
	return {
		cpu: cpuText(row.cpuPct),
		mem: memText(row.rssBytes),
		read: rateText(row.readBps),
		write: rateText(row.writeBps),
		net:
			net && net.rxBps + net.txBps >= QUIET_BYTES
				? {
						rx: rateText(net.rxBps),
						tx: rateText(net.txBps),
						tcpOnly: net.tcpOnly,
					}
				: null,
		netNote: row.netNote,
		chips: row.nas.map((chip) => ({ ...chip, color: color(chip.share) })),
	};
}

export interface Line {
	row: ListRow;
	ended: boolean;
	/** A process under its unfolded app. */
	child: boolean;
	/** An app that is unfolded. */
	open: boolean;
	cells: Cells;
	/** Changes when anything on the row does: what tells a row to draw again. */
	sig: string;
}

/** The rows on the screen, the processes of an unfolded app under it. */
export function linesOf(
	shown: readonly Shown[],
	unfolded: ReadonlySet<string>,
	color: ShareColor,
): Line[] {
	const lines: Line[] = [];
	const add = ({ row, ended, children }: Shown, child: boolean) => {
		const open = row.type === "group" && unfolded.has(row.id);
		const cells = cellsOf(row, ended, color);
		lines.push({
			row,
			ended,
			child,
			open,
			cells,
			sig: JSON.stringify([
				row.name,
				row.sub,
				row.app,
				row.type,
				ended,
				child,
				open,
				cells,
			]),
		});
		if (open) for (const kid of children) add(kid, true);
	};
	for (const item of shown) add(item, false);
	return lines;
}

/**
 * Apps and processes have their name as a button, the kernel's rows have none. An ended process keeps it, though it
 * opens nothing: taking the element away would drop the keyboard focus.
 */
export const hasButton = (row: ListRow): boolean =>
	row.type === "group" || row.process !== null;

/** A click opens an app, or the details of a process that runs. */
export const clickable = (line: Pick<Line, "row" | "ended">): boolean =>
	line.row.type === "group" || (!line.ended && line.row.process !== null);
