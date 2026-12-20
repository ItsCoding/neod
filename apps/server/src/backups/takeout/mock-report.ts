import {
	TAKEOUT_CROSS_CATEGORIES,
	TAKEOUT_REPORT_CATEGORIES,
	type TakeoutReportCategory,
	type TakeoutReportCursor,
	type TakeoutReportFilter,
	type TakeoutReportRow,
	type TakeoutReportTiles,
} from "@neo/shared";
import type { IndexReader } from "./index-reader.js";
import { mockDuplicatesReader } from "./mock-duplicates.js";
import { mockRepairReader } from "./mock-repair.js";

// The mock host has no index (its worker only plays): this is the report it shows, the same in every run. A name with markup in
// it is there on purpose: the page shows names as text.

const SIZES: Record<TakeoutReportCategory, number> = {
	both: 120,
	only_google: 30,
	variant: 6,
	only_icloud: 12,
	ambiguous: 4,
	date_differs: 18,
	icloud_cluster: 2,
	google_no_date: 9,
	conflict: 3,
	json_unmatched: 5,
};
const DAY = 86_400_000;
const BASE = Date.UTC(2019, 5, 1);
const CONFIDENCE = ["high", "medium", "low"] as const;

function rowsOf(category: TakeoutReportCategory): TakeoutReportRow[] {
	const out: TakeoutReportRow[] = [];
	const offset = TAKEOUT_REPORT_CATEGORIES.indexOf(category) * 1000;
	for (let i = 0; i < SIZES[category]; i += 1) {
		const best = BASE + i * 3 * DAY;
		const kind = i % 5 === 4 ? "video" : "photo";
		out.push({
			id: offset + i + 1,
			name:
				category === "only_google" && i === 0
					? "<img src=x onerror=alert(1)> IMG_0001.jpg"
					: category === "icloud_cluster"
						? ""
						: `${kind === "video" ? "VID" : "IMG"}_${String(i + 1).padStart(4, "0")}.${kind === "video" ? "mp4" : "jpg"}`,
			folder:
				category === "json_unmatched"
					? "Google Photos/Trip"
					: "Photos from 2019",
			icloudDate:
				category === "only_google" || category === "json_unmatched"
					? null
					: best + (category === "date_differs" ? 5 * 3_600_000 : 0),
			bestDate:
				category === "only_icloud" ||
				category === "icloud_cluster" ||
				category === "json_unmatched"
					? null
					: best,
			source:
				category === "icloud_cluster"
					? null
					: i % 3 === 0
						? "DateTimeOriginal"
						: "google",
			confidence:
				category === "icloud_cluster" || category === "json_unmatched"
					? null
					: (CONFIDENCE[i % 3] ?? "high"),
			rule:
				category === "both" ||
				category === "date_differs" ||
				category === "ambiguous"
					? (i % 5) + 1
					: null,
			kind: category === "json_unmatched" ? "json" : kind,
			year: new Date(best).getUTCFullYear(),
			extra:
				category === "date_differs"
					? 18_000 + i * 60
					: category === "conflict"
						? 7200
						: category === "icloud_cluster"
							? 25 + i
							: category === "variant"
								? (i % 2) + 1
								: category === "only_google" && i < 3
									? 1
									: null,
		});
	}
	return out;
}

const matches = (row: TakeoutReportRow, f: TakeoutReportFilter) =>
	(f.confidence === undefined || row.confidence === f.confidence) &&
	(f.year === undefined || row.year === f.year) &&
	(f.kind === undefined || row.kind === f.kind);

export function mockReport(icloud: boolean, at: number): IndexReader {
	const tiles: TakeoutReportTiles = {
		at,
		icloud: icloud ? "ok" : "none",
		copying: false,
		zoneFallback: false,
		zone: "Europe/Zurich",
		takeout: {
			files: 190,
			occurrences: 230,
			photos: 160,
			videos: 30,
			withDate: 150,
			withoutDate: 40,
			sidecarMatched: 185,
			sidecarUnmatched: 5,
			ambiguous: 4,
			albums: 3,
			livePairs: 6,
			motion: 8,
			edited: 5,
			favorited: 21,
			archived: 2,
			trashed: 1,
			place: 90,
			description: 12,
			noJson: 5,
			undated: 2,
			conflicts: 3,
			unread: 0,
		},
		icloudRead: icloud
			? {
					assets: 160,
					assetsDamaged: 0,
					filesDamaged: 0,
					noFile: 1,
					xmpUnreadable: 0,
					skippedChars: 0,
					libraryChars: 48_000_000,
					uncertain: 0,
					orphans: 2,
					reasons: [],
				}
			: null,
		icloudCounts: icloud
			? {
					assets: 160,
					noFile: 1,
					noDate: 30,
					clusters: 2,
					inClusters: 27,
					clusterThreshold: 20,
					both: 120,
					byRule: [90, 20, 4, 4, 2],
					ambiguous: 4,
					onlyGoogle: 30,
					variants: 6,
					onlyVariants: 3,
					onlyIcloud: 12,
					differs: { high: 10, medium: 5, low: 3 },
				}
			: null,
		lists: Object.fromEntries(
			TAKEOUT_REPORT_CATEGORIES.filter(
				(c) => icloud || !TAKEOUT_CROSS_CATEGORIES.includes(c),
			).map((c) => [c, SIZES[c]]),
		),
		years: [
			{ year: 2019, count: 100 },
			{ year: 2020, count: 90 },
		],
		icloudYears: icloud ? [{ year: 2019, count: 12 }] : [],
	};
	const list = (
		category: TakeoutReportCategory,
		filter: TakeoutReportFilter,
	) =>
		icloud || !TAKEOUT_CROSS_CATEGORIES.includes(category)
			? rowsOf(category).filter((row) => matches(row, filter))
			: [];
	const page = (
		category: TakeoutReportCategory,
		filter: TakeoutReportFilter,
		after: TakeoutReportCursor | null,
		limit: number,
	) => {
		const all = list(category, filter);
		const from = after ? all.findIndex((row) => row.id === after.id) + 1 : 0;
		const rows = all.slice(from, from + limit);
		const last = rows.at(-1);
		return {
			rows,
			next:
				last && from + limit < all.length
					? { sort: from + limit, id: last.id }
					: null,
			total: after ? null : all.length,
		};
	};
	return {
		...mockRepairReader(at),
		...mockDuplicatesReader(),
		parts: () => [],
		quickCheck: () => true,
		reportTiles: () => tiles,
		reportRows: (category, filter, after, limit) =>
			page(category, filter, after, limit),
		snapshot: () => undefined,
		*reportAll(category, filter) {
			yield* list(category, filter);
		},
		close: () => undefined,
	};
}
