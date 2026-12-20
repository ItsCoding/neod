import {
	FLOW_RANGES,
	FLOW_ROW_KEYS,
	type FlowQueryInput,
	type FlowRange,
	type FlowRow,
	type FlowScope,
	OwnerKey,
} from "@neo/shared";

// The filters of the Network tab live in the URL search params, so a view can be shared and survives a reload. Defaults are left
// out of the URL, so the plain `/network/traffic` is the default view.

export type Direction = "out" | "in" | "both";

/** The four scope chips of the filter bar. All four on means "no scope filter" (it also shows container and host flows). */
export const SCOPE_CHIPS = [
	["internet", "Internet"],
	["lan", "LAN"],
	["tailscale", "Tailscale"],
	["tunnel", "Tunnel"],
] as const satisfies readonly (readonly [FlowScope, string])[];
const CHIP_SCOPES: readonly FlowScope[] = SCOPE_CHIPS.map(([s]) => s);

export type Sort = { by: keyof FlowRow; dir: "asc" | "desc" };

export type Filters = {
	range: FlowRange;
	owners: string[];
	dir: Direction;
	/** The scope chips that are on. */
	scopes: FlowScope[];
	q: string;
	/** Only destinations of this network organisation (set by a click on a group of the traffic map). */
	org: string;
	/** Only destinations in this country, two capital letters (same). */
	country: string;
	sort: Sort;
};

export const DEFAULT_SORT: Sort = { by: "bytesIn", dir: "desc" };

export const DEFAULT_FILTERS: Filters = {
	range: "24h",
	owners: [],
	dir: "both",
	scopes: [...CHIP_SCOPES],
	q: "",
	org: "",
	country: "",
	sort: DEFAULT_SORT,
};

/** The most rows one query asks for (the API's cap); the table shows as many of them as the owner opens. */
export const PAGE_SIZE = 200;

const strings = (v: unknown): string[] => {
	if (Array.isArray(v))
		return v.filter((x): x is string => typeof x === "string");
	if (typeof v === "string" && v !== "") return v.split(",");
	return [];
};

/** The filters a raw search object means; anything it gets wrong falls back to the default. */
export function parseFilters(raw: Record<string, unknown>): Filters {
	const range = FLOW_RANGES.find((r) => r === raw.range);
	const dir = raw.dir === "out" || raw.dir === "in" ? raw.dir : "both";
	const chosen = strings(raw.scopes).filter((s): s is FlowScope =>
		CHIP_SCOPES.includes(s as FlowScope),
	);
	const [by, order] =
		typeof raw.sort === "string" ? raw.sort.split(".") : [undefined, undefined];
	const key = FLOW_ROW_KEYS.find((k) => k === by);
	return {
		range: range ?? DEFAULT_FILTERS.range,
		// an owner that is not an owner key would make every query fail; it is left out
		owners: strings(raw.owners)
			.filter((o) => OwnerKey.safeParse(o).success)
			.slice(0, 50),
		dir,
		scopes: chosen.length > 0 ? chosen : [...CHIP_SCOPES],
		q: raw.q === undefined || raw.q === null ? "" : String(raw.q).slice(0, 200),
		org: typeof raw.org === "string" ? raw.org.slice(0, 200) : "",
		country:
			typeof raw.country === "string" && /^[A-Za-z]{2}$/.test(raw.country)
				? raw.country.toUpperCase()
				: "",
		sort: key
			? { by: key, dir: order === "asc" ? "asc" : "desc" }
			: DEFAULT_SORT,
	};
}

/** The search object of a URL for these filters: only what differs from the default. */
export function toSearch(f: Filters): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (f.range !== DEFAULT_FILTERS.range) out.range = f.range;
	if (f.owners.length > 0) out.owners = f.owners;
	if (f.dir !== "both") out.dir = f.dir;
	if (f.scopes.length < CHIP_SCOPES.length) out.scopes = f.scopes;
	if (f.q.trim() !== "") out.q = f.q;
	if (f.org !== "") out.org = f.org;
	if (f.country !== "") out.country = f.country;
	if (f.sort.by !== DEFAULT_SORT.by || f.sort.dir !== DEFAULT_SORT.dir)
		out.sort = `${f.sort.by}.${f.sort.dir}`;
	return out;
}

/** What `netflows.query` is asked for. */
export function toQueryInput(f: Filters): FlowQueryInput {
	return {
		range: f.range,
		owners: f.owners as FlowQueryInput["owners"],
		direction: f.dir,
		scopes: f.scopes.length === CHIP_SCOPES.length ? [] : f.scopes,
		search: f.q.trim(),
		asOrg: f.org,
		country: f.country,
		sort: f.sort,
		page: 0,
		pageSize: PAGE_SIZE,
	};
}

/** How many filters differ from the default (the badge of the phone's Filters button). Range and sort are not filters. */
export function activeCount(f: Filters): number {
	return (
		(f.owners.length > 0 ? 1 : 0) +
		(f.dir !== "both" ? 1 : 0) +
		(f.scopes.length < CHIP_SCOPES.length ? 1 : 0) +
		(f.q.trim() !== "" ? 1 : 0) +
		(f.org !== "" || f.country !== "" ? 1 : 0)
	);
}

/** Back to no filters; the range and the sort stay (they are the view, not a filter). */
export function cleared(f: Filters): Filters {
	return {
		...f,
		owners: [],
		dir: "both",
		scopes: [...CHIP_SCOPES],
		q: "",
		org: "",
		country: "",
	};
}

export const RANGE_LABEL: Record<FlowRange, string> = {
	live: "Live",
	"1h": "1h",
	"24h": "24h",
	"7d": "7d",
	"90d": "90d",
};

export const RANGE_DETAIL: Record<FlowRange, string> = {
	live: "The last 5 to 10 minutes, per destination",
	"1h": "Last hour, 5-minute detail",
	"24h": "Last 24 hours, 5-minute detail",
	"7d": "Last 7 days, 5-minute detail",
	"90d": "Daily detail. Inbound is shown as totals per service",
};
