/**
 * The key of a risk flag: what the owner's approval is recorded as, and what a later deploy is compared with. It is
 * `code|service|value`. A setting that can get stronger while its value stays (a mount that becomes writable, another
 * option value, one more service on a network) carries a second part after `RISK_MORE`: `level;hash;user`. Keys that
 * neod wrote before that part existed have none.
 */
export const RISK_MORE = "\u001f";

/** `build`: read once while an image is built. `closed`: a network without a way out. */
export type RiskLevel = "" | "build" | "read" | "write" | "closed" | "open";

const RANK: Record<RiskLevel, number> = {
	"": 0,
	build: 1,
	read: 2,
	write: 3,
	closed: 1,
	open: 2,
};

export interface RiskMore {
	level?: RiskLevel | undefined;
	/** Of the values that are not spelled out (they may hold a password). */
	hash?: string | undefined;
	/** The service that gets a setting of the whole file (a volume, a network, a secrets file). */
	user?: string | undefined;
}

export const riskDetail = (value: string, more: RiskMore): string =>
	`${value}${RISK_MORE}${more.level ?? ""};${more.hash ?? ""};${more.user ?? ""}`;

/** The second part as a key is made with it. */
const MORE_PART = new RegExp(
	`${RISK_MORE}(?:|build|read|write|closed|open);(?:[0-9a-f]{16})?;[^;|${RISK_MORE}]*$`,
);

/** Whether `key` carries the second part: it was made with its value already as it may be shown. */
export const hasRiskMore = (key: string): boolean => MORE_PART.test(key);

/** The words neod itself writes as a value: they mark where a setting sits and say nothing of the file. */
const MARKERS: Record<string, readonly string[]> = {
	privileged: ["true", "build", "hook"],
	docker_socket: ["use_api_socket"],
};

export const isRiskMarker = (code: string, value: string): boolean =>
	value === "" || (MARKERS[code]?.includes(value) ?? false);

export interface RiskKeyParts {
	code: string;
	service: string;
	value: string;
	/** The key without the second part: what an older version of neod wrote for the same setting. */
	base: string;
	more: Required<{ level: RiskLevel; hash: string; user: string }> | null;
}

export function splitRiskKey(key: string): RiskKeyParts {
	const cut = key.lastIndexOf(RISK_MORE);
	const base = cut < 0 ? key : key.slice(0, cut);
	const [code = "", service = "", ...rest] = base.split("|");
	const [level = "", hash = "", user = ""] =
		cut < 0 ? [] : key.slice(cut + 1).split(";");
	return {
		code,
		service,
		value: rest.join("|"),
		base,
		more: cut < 0 ? null : { level: level as RiskLevel, hash, user },
	};
}

/**
 * `key` with its value changed by `change`: the code, the service and how it is used stay as they were. A marker is no
 * value of the file and is not changed.
 */
export function mapRiskValue(
	key: string,
	change: (code: string, value: string) => string,
): string {
	const { code, service, value, base } = splitRiskKey(key);
	if (isRiskMarker(code, value)) return key;
	const next = change(code, value);
	return next === value
		? key
		: `${code}|${service}|${next}${key.slice(base.length)}`;
}

/** Whether what was allowed as `allowed` includes `key`: the same setting, and at least as much of it. */
export function riskCovers(allowed: string, key: string): boolean {
	if (allowed === key) return true;
	const a = splitRiskKey(allowed);
	const b = splitRiskKey(key);
	if (!a.more || !b.more) return false;
	return (
		a.base === b.base &&
		a.more.hash === b.more.hash &&
		// a volume or network nobody uses is part of one that a service uses
		(a.more.user === b.more.user || b.more.user === "") &&
		RANK[a.more.level] >= RANK[b.more.level]
	);
}

const LEVEL_TEXT: Record<RiskLevel, string> = {
	"": "",
	build: "read while building",
	read: "read only",
	write: "can write",
	closed: "closed network",
	open: "open network",
};

/** The value of a key in words for the owner: the path, the list, the option, and how it is used. */
export function riskValueText(key: string): string {
	const { value, more } = splitRiskKey(key);
	if (!more) return value;
	const notes = [
		more.user ? `used by ${more.user}` : "",
		LEVEL_TEXT[more.level] ?? "",
	].filter(Boolean);
	return notes.length > 0 ? `${value} (${notes.join(", ")})` : value;
}
