import {
	DISK_REST_NAMES,
	DISK_USE_PARTS_MAX,
	DISK_USE_RANGE_DAYS,
	DISK_USE_ROWS_MAX,
	DISK_USE_ROWS_SHOWN_MIN,
	DISK_USE_SMALL_BYTES,
	DISK_USE_SMALL_NAMES_MAX,
	type DiskUseInput,
	type DiskUsePart,
	type DiskUseRow,
	type DiskUseSmall,
	type DiskUseView,
	type DriveHealthList,
	NeoError,
} from "@neo/shared";
import { hostZone } from "../backups/time.js";
import { dayKey, dayStart } from "./days.js";
import { addBytes } from "./meter.js";
import type { CountedApp, DiskUseService } from "./service.js";

// What Activity > Disk use shows of the counted rows: one row per app with its parts, and what is under 0.1 GB folded together.
// Folding loses nothing: rows and the folded line add up to the totals, and the parts of a row add up to the row.

interface Amounts {
	readBytes: number;
	writtenBytes: number;
}

// every sum stops where the answer can still hold it: each stored one is only limited on its own
const total = (items: readonly Amounts[]): Amounts => ({
	readBytes: items.reduce((sum, i) => addBytes(sum, i.readBytes), 0),
	writtenBytes: items.reduce((sum, i) => addBytes(sum, i.writtenBytes), 0),
});

/**
 * The items to list, biggest first, at most `max`, and the ones to fold: those under 0.1 GB that are not among the `atLeast`
 * that wrote the most (when there is more than one, as folding one saves nothing) and what is over `max`.
 */
function fold<T extends Amounts>(
	items: T[],
	max: number,
	atLeast = 0,
): [T[], T[]] {
	const size = (i: T) => Math.max(i.readBytes, i.writtenBytes);
	const sorted = items.sort(
		(a, b) => b.writtenBytes - a.writtenBytes || b.readBytes - a.readBytes,
	);
	const keep = (i: T, at: number) =>
		at < atLeast || size(i) >= DISK_USE_SMALL_BYTES;
	const big = sorted.filter(keep);
	const little = sorted.filter((i, at) => !keep(i, at));
	const listed = little.length === 1 ? [...big, ...little] : big;
	const folded = little.length === 1 ? [] : little;
	return [listed.slice(0, max), [...listed.slice(max), ...folded]];
}

/** The parts of a row as they are listed, the folded ones as one. */
function parts(all: DiskUsePart[], unit: string): DiskUsePart[] {
	// one place is the folded ones'
	const [listed, folded] = fold(all, DISK_USE_PARTS_MAX - 1);
	return folded.length === 0
		? listed
		: [
				...listed,
				{ name: `${folded.length} smaller ${unit}`, ...total(folded) },
			];
}

export function diskUseRows(
	counted: readonly CountedApp[],
): { rows: DiskUseRow[]; small: DiskUseSmall | null } & Amounts {
	const apps = new Map<string, DiskUseRow>();
	for (const item of counted) {
		const id = `${item.kind}:${item.app}`;
		const row = apps.get(id) ?? {
			id,
			kind: item.kind,
			name:
				item.kind === "ended" || item.kind === "host" || item.kind === "system"
					? DISK_REST_NAMES[item.kind]
					: item.app,
			readBytes: 0,
			writtenBytes: 0,
			parts: [],
		};
		row.readBytes = addBytes(row.readBytes, item.readBytes);
		row.writtenBytes = addBytes(row.writtenBytes, item.writtenBytes);
		if (item.part !== "")
			row.parts.push({
				name: item.part,
				readBytes: item.readBytes,
				writtenBytes: item.writtenBytes,
			});
		apps.set(id, row);
	}
	const all = [...apps.values()];
	const sums = total(all);
	const [rows, folded] = fold(all, DISK_USE_ROWS_MAX, DISK_USE_ROWS_SHOWN_MIN);
	for (const row of rows)
		row.parts = parts(row.parts, row.kind === "panel" ? "units" : "containers");
	return {
		rows,
		small:
			folded.length === 0
				? null
				: {
						count: folded.length,
						...total(folded),
						names: folded.slice(0, DISK_USE_SMALL_NAMES_MAX).map((r) => r.name),
					},
		...sums,
	};
}

export interface DiskUseViewDeps {
	counts: Pick<DiskUseService, "appRows" | "counted" | "firstDay">;
	/** The computers, whether they answer, and their drives: what Disk > Drives lists. */
	health: { list(): DriveHealthList };
	zone?: string;
}

export function diskUseView(
	deps: DiskUseViewDeps,
	{ box, range }: DiskUseInput,
): DiskUseView {
	const health = deps.health.list();
	const found = health.boxes.find((b) => b.box === box);
	if (!found) throw new NeoError("NOT_FOUND", "That box is not there any more");
	const zone = deps.zone ?? hostZone();
	const counted = deps.counts.counted(box);
	const firstDay = deps.counts.firstDay(box);
	// the counter's own time, unless there are days from before it (its stored state was lost)
	const since =
		counted.since !== null &&
		(firstDay === null || dayKey(counted.since, zone) <= firstDay)
			? counted.since
			: firstDay === null
				? null
				: dayStart(firstDay, zone);
	return {
		box,
		range,
		at: health.at,
		since,
		// of the apps: the drives may have older days, which this page does not show
		firstDayOnly: firstDay === null || firstDay >= dayKey(health.at, zone),
		away: found.away && {
			why: found.away.why,
			lastAt: counted.lastAt ?? found.away.lastAt,
		},
		boxes: health.boxes.map((b) => ({
			box: b.box,
			name: b.name,
			color: b.color,
		})),
		...diskUseRows(deps.counts.appRows(box, DISK_USE_RANGE_DAYS[range])),
		drives: health.drives
			.filter((d) => d.box === box && !d.removable && !d.unused)
			.slice(0, 64)
			.map((d) => ({
				key: d.key,
				title: d.title,
				lifeDays: d.estimate.days,
			})),
	};
}
