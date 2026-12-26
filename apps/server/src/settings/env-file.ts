import { readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { type EnvFileView, FeatureId, NeoError } from "@neo/shared";

// The settings file of the server (`neo.env`), read for Settings > Advanced. It can hold anything a hand wrote into it,
// so this reader is strict, not clever. A value leaves the server only when its key is on the list below and the value has
// the plain form of that key. Comments never leave. A line this reader cannot follow ends the reading, and then no value of
// the file is shown.

/** What this server knows by name. Where any word could stand for a name, only these are shown. */
export interface Known {
	hosts: readonly string[];
	users: readonly string[];
}

type Form = (value: string, known: Known) => boolean;

const matches =
	(pattern: RegExp): Form =>
	(value) =>
		pattern.test(value);
const oneOf = (...words: string[]): Form => {
	const set = new Set(words);
	return (value) => set.has(value);
};
const listOf =
	(item: Form): Form =>
	(value, known) =>
		value.split(",").every((part) => item(part.trim(), known));

const number = matches(/^\d{1,15}$/);
const port: Form = (value) =>
	/^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
const onOff = oneOf("0", "1", "on", "off", "true", "false");
const database = matches(/^\/[A-Za-z0-9._+/-]*\.(db|sqlite3?)$/);
const webFolder = matches(/^\/[A-Za-z0-9._+/-]*\/(web|dist)\/?$/);
const address: Form = (value) => isIP(value) !== 0;
const listenOn: Form = (value) => isIP(value) !== 0 || value === "localhost";
const subnet: Form = (value) => {
	const [ip, prefix, more] = value.split("/");
	return (
		more === undefined && isIP(ip ?? "") !== 0 && number(prefix ?? "", NONE)
	);
};

// scheme, host and port, nothing else: no name or password before the host, no path, query or fragment
const ORIGIN =
	/^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(:(\d{1,5}))?\/?$/;
const origin: Form = (value, known) => {
	const found = ORIGIN.exec(value);
	if (!found) return false;
	const [, host = "", , , at] = found;
	if (at !== undefined && !port(at, known)) return false;
	if (host.startsWith("[")) return isIP(host.slice(1, -1)) === 6;
	// a single word could as well be somebody's name with a number as password after it
	const name = host.toLowerCase();
	return (
		isIP(host) !== 0 ||
		host.includes(".") ||
		name === "localhost" ||
		known.hosts.some((h) => h.toLowerCase() === name)
	);
};

const feature: Form = (value) => FeatureId.safeParse(value).success;

// registry/name with a tag or a digest, or a name with a digest
const PART = "[a-z0-9]+(?:[._-]+[a-z0-9]+)*";
const TAG = ":[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}";
const DIGEST = "@sha256:[a-f0-9]{64}";
const image = matches(
	new RegExp(
		`^(?:${PART}(?::\\d{1,5})?(?:/${PART})+(?:${TAG}(?:${DIGEST})?|${DIGEST})|${PART}(?:${TAG})?${DIGEST})$`,
	),
);

/**
 * The keys neod or the installer write whose values are no secret, each with the form its value has. `free` marks a form
 * that further text could be joined to unnoticed: the running value of such a key is shown only where it is the file's.
 */
const FORMS: ReadonlyMap<string, { form: Form; free?: true }> = new Map([
	["NEO_BIND", { form: listenOn }],
	[
		"NEO_BRIDGE",
		{ form: matches(/^(br|virbr|bond|eth|vlan|lan)\d{1,4}(\.\d{1,4})?$/) },
	],
	["NEO_COOKIE_SECURE", { form: oneOf("auto", "true", "false") }],
	["NEO_DB", { form: database, free: true }],
	["NEO_DOCKER", { form: onOff }],
	["NEO_DOCKER_LAN_SUBNET", { form: subnet }],
	["NEO_DOCKER_POOL", { form: subnet }],
	["NEO_DOCKER_PROXY_SUBNET", { form: subnet }],
	["NEO_FEATURES", { form: listOf(feature) }],
	["NEO_FEATURES_OFFERED", { form: listOf(feature) }],
	["NEO_FILES_MAX_UPLOAD_BYTES", { form: number }],
	["NEO_GATEWAY_ACME_CA", { form: oneOf("production", "staging") }],
	["NEO_GATEWAY_ISSUER", { form: oneOf("acme", "internal") }],
	["NEO_HOST", { form: oneOf("real", "mock") }],
	["NEO_LAN_IP", { form: address }],
	["NEO_LOGIN_USER", { form: (value, known) => known.users.includes(value) }],
	["NEO_NETFLOWS", { form: onOff }],
	["NEO_ORIGINS", { form: listOf(origin), free: true }],
	["NEO_PORT", { form: port }],
	["NEO_RESTIC_IMAGE", { form: image, free: true }],
	["NEO_ROLE", { form: oneOf("panel", "worker") }],
	["NEO_TPM_LIVE_SNAPSHOTS", { form: onOff }],
	["NEO_VM_ACCEL", { form: oneOf("kvm", "tcg") }],
	["NEO_WEB_DIST", { form: webFolder, free: true }],
]);

const NONE: Known = { hosts: [], users: [] };

/** What a key reads like: capitals in words joined by "_". A line that is something else is counted, not shown. */
const KEY = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

const MAX_BYTES = 64 * 1024;
/** No setting is longer; a longer line is not followed. */
const MAX_LINE = 4096;

const blank = (c: string | undefined) => c === " " || c === "\t";

/** Spaces and tabs at both ends, and nothing else: they are all that systemd drops inside a line. */
function trim(text: string): string {
	let from = 0;
	let to = text.length;
	while (from < to && blank(text[from])) from++;
	while (to > from && blank(text[to - 1])) to--;
	return text.slice(from, to);
}

/** A control character other than a tab. A CR is one: systemd ends a line there. */
const hasControl = (text: string) => /\p{Cc}/u.test(text.replaceAll("\t", ""));

function endsInBackslash(line: string): boolean {
	let count = 0;
	while (line[line.length - 1 - count] === "\\") count++;
	return count % 2 === 1;
}

/**
 * The value of an entry as written after its "=": `text` for a plain or a wholly quoted one, `null` for one with a quote
 * or a backslash inside (never shown). `open` says that it may run on over further lines, so they cannot be told apart.
 */
function readValue(raw: string): { text: string | null; open: boolean } {
	const value = trim(raw);
	if (value.startsWith('"') || value.startsWith("'")) {
		const whole = /^"([^"\\]*)"$|^'([^']*)'$/.exec(value);
		return whole
			? { text: whole[1] ?? whole[2] ?? "", open: false }
			: { text: null, open: true };
	}
	return { text: /["'\\]/.test(value) ? null : value, open: false };
}

/**
 * The entries of an environment file, one per line: `#` and `;` comments, plain and quoted values. The last of a repeated
 * key counts. `others` counts the lines that are no entry. `lostAt` is the number of the first line this reader cannot
 * follow (too long, a control character, a quote left open, a backslash at the end): nothing after it is read.
 */
export function parseEnvFile(text: string): {
	entries: { key: string; value: string | null }[];
	others: number;
	lostAt: number | null;
} {
	const entries = new Map<string, string | null>();
	let others = 0;
	let lostAt: number | null = null;
	const lines = text.split("\n");
	for (const [index, raw] of lines.entries()) {
		if (raw.length > MAX_LINE) {
			lostAt = index + 1;
			break;
		}
		// the CR of a CRLF belongs to the line end; a last line has no line end
		const line = index < lines.length - 1 ? raw.replace(/\r$/, "") : raw;
		const control = hasControl(line);
		let open = control || endsInBackslash(line);
		const content = trim(line);
		if (content !== "" && !/^[#;]/.test(content)) {
			const at = content.indexOf("=");
			const key = trim(content.slice(0, Math.max(at, 0)));
			const value = readValue(content.slice(at + 1));
			if (at >= 0) open ||= value.open;
			if (at >= 0 && KEY.test(key)) entries.set(key, open ? null : value.text);
			else others++;
		}
		if (open) {
			lostAt = index + 1;
			break;
		}
	}
	return {
		entries: [...entries].map(([key, value]) => ({ key, value })),
		others,
		lostAt,
	};
}

/** What may be shown of the file, beside what the running server has. */
export function envFileView(
	text: string,
	running: Readonly<Record<string, string | undefined>>,
	known: Known = NONE,
): EnvFileView {
	const { entries, others, lostAt } = parseEnvFile(text);
	return {
		rows: entries.map(({ key, value }) => {
			const now = running[key] ?? null;
			const entry = FORMS.get(key);
			const plain = (v: string) =>
				v.length <= MAX_LINE &&
				!hasControl(v) &&
				(v === "" || (entry?.form(v, known) ?? false));
			// Once a line is not followed, any key may be set again after it: no value read before it is the file's for sure.
			const unreadable =
				lostAt !== null || value === null || (!!entry && !plain(value));
			const hidden = !entry && !unreadable;
			const saved = !hidden && !unreadable ? value : null;
			const runningUnreadable =
				!unreadable &&
				!!entry &&
				now !== null &&
				(!plain(now) || (entry.free === true && now !== value));
			const shownNow = !unreadable && entry && !runningUnreadable ? now : null;
			return {
				key,
				saved,
				running: shownNow,
				hidden,
				unreadable,
				runningUnreadable,
				// Not said where it cannot be known. A hidden key the server does not have at all is not "changed": it may be
				// another program's.
				differs:
					!unreadable &&
					(hidden ? now !== null && now !== value : now !== value),
			};
		}),
		others,
		lostAt,
	};
}

/** The accounts of this server, by name. */
async function accounts(): Promise<string[]> {
	const list = await readFile("/etc/passwd", "utf8").catch(() => "");
	return list
		.split("\n")
		.map((line) => line.slice(0, Math.max(line.indexOf(":"), 0)))
		.filter((name) => name !== "");
}

export async function readEnvFile(
	path: string,
	running: Readonly<Record<string, string | undefined>>,
): Promise<EnvFileView> {
	let text: string;
	try {
		const info = await stat(path);
		if (!info.isFile()) throw new Error("not a file");
		if (info.size > MAX_BYTES)
			throw new NeoError("UNAVAILABLE", "neo.env is too large to show.");
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof NeoError) throw error;
		throw new NeoError(
			"UNAVAILABLE",
			(error as NodeJS.ErrnoException).code === "ENOENT"
				? "There is no neo.env file on this server."
				: "neod cannot read neo.env.",
		);
	}
	return envFileView(text, running, {
		hosts: [hostname()],
		users: await accounts(),
	});
}
