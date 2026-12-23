// What of a stack file is never spelled out: passwords in mount options, log addresses, driver options and URLs. The same
// rules build the keys of a new file and hide what an older neod wrote into its keys, so both come out alike.
import { hasRiskMore } from "./stack-risk-keys.js";

/** Stands where a value was. */
export const SECRET_HIDDEN = "[redacted]";

/**
 * The mount options whose value says where or how to mount. Every other option is shown by its name only: a list of the
 * names that hold a password would miss the next one.
 */
const SHOWN_OPTIONS = new Set(
	(
		"acdirmax acdirmin acregmax acregmin actimeo addr backupuid cache context cred credentials defcontext dir_mode " +
		"dom domain echo_interval file_mode fscontext gid iocharset ip lowerdir max_credits mode mountaddr mountport " +
		"mountproto netbiosname nfsvers nr_inodes port proto retrans rootcontext rsize sec servern size snapshot timeo " +
		"uid upperdir vers workdir workgroup wsize"
	).split(" "),
);
/** The mount options that stand alone. */
const SHOWN_FLAGS = new Set(
	(
		"_netdev ac acl async atime auto bg bind cto dev dfs directio exec fg forcegid forceuid guest hard intr lock " +
		"mfsymlinks noac noacl noatime noauto nobrl nocto nodev nodfs nodiratime noexec nofail nointr nolock noperm " +
		"noresvport noserverino nosetuids nostrictsync nosuid nounix perm private rbind relatime resvport ro rprivate " +
		"rshared rslave rw seal serverino setuids sfu shared slave soft strictatime strictsync suid sync tcp udp unix"
	).split(" "),
);

function hideMountOption(option: string): string {
	const cut = option.indexOf("=");
	if (cut < 0)
		return SHOWN_FLAGS.has(option.trim().toLowerCase())
			? option
			: SECRET_HIDDEN;
	const name = option.slice(0, cut).trim().toLowerCase();
	if (name === "user" || name === "username") {
		// mount.cifs also takes `user%password`
		const percent = option.indexOf("%", cut);
		return percent < 0
			? option
			: `${option.slice(0, percent)}%${SECRET_HIDDEN}`;
	}
	return SHOWN_OPTIONS.has(name)
		? option
		: `${option.slice(0, cut)}=${SECRET_HIDDEN}`;
}

/** The `o:` string of a volume with every value but the harmless ones hidden. */
export function hideMountOptions(options: string): string {
	// `,,` is a comma inside a password: what follows a hidden option across it belongs to that password
	let hidden = false;
	let glued = false;
	return options
		.split(",")
		.map((option) => {
			if (option === "") {
				glued = true;
				return option;
			}
			const out = glued && hidden ? SECRET_HIDDEN : hideMountOption(option);
			glued = false;
			hidden = out !== option || option.includes(SECRET_HIDDEN);
			return out;
		})
		.join(",");
}

/**
 * `scheme://user:password@host` and `//user:password@host`, wherever they stand in a text. The first form is a user part
 * that ends before the path; the second a password that holds a "/", which leaves no host that could be named.
 */
const PATH_START = /[/?#\s"']/;
const NAME_END = /[/\s"',:@]/;
const WORD_END = /[\s"',]/;
/** What follows the ":" of a host is a port, not a password. */
const PORT = /^\d{1,5}(?:[/\s"',]|$)/;

/** The first place from `at` on whose character is one of `stop`, or the end. */
function endOf(text: string, at: number, stop: RegExp): number {
	let end = at;
	while (end < text.length && !stop.test(text[end] as string)) end++;
	return end;
}

/**
 * `text` without the user and password of the URLs and shares in it. The end of a word is looked for once, however many
 * "//" it holds: the text may be a file or a log line that someone wrote to keep neod busy.
 */
export function hideUserinfo(text: string): string {
	if (!text.includes("@")) return text;
	let out = "";
	let done = 0;
	let wordEnd = -1;
	let lastAt = -1;
	for (let i = text.indexOf("//"); i >= 0; ) {
		const from = i + 2;
		let next = i + 1;
		const user = text
			.slice(from, endOf(text, from, PATH_START))
			.lastIndexOf("@");
		if (user >= 0) {
			next = from + user + 1;
			out += `${text.slice(done, from)}${SECRET_HIDDEN}@`;
			done = next;
		} else {
			const colon = endOf(text, from, NAME_END);
			const password = colon + 1;
			if (
				text[colon] === ":" &&
				!PORT.test(text.slice(password, password + 6))
			) {
				if (password > wordEnd) {
					wordEnd = endOf(text, password, WORD_END);
					lastAt = text.slice(password, wordEnd).lastIndexOf("@");
					if (lastAt >= 0) lastAt += password;
				}
				if (lastAt >= password) {
					// (an "@" at the very end stays, as in the form above)
					next = lastAt === wordEnd - 1 ? lastAt : wordEnd;
					out += `${text.slice(done, from)}${SECRET_HIDDEN}`;
					done = next;
				}
			}
		}
		i = text.indexOf("//", next);
	}
	return out + text.slice(done);
}

/** A host name or `[address]`, with a port or without. */
const PLAIN_HOST = /^(?:\[[0-9a-fA-F:.]+(?:%[\w.-]+)?\]|[\w.-]*)(?::\d{1,5})?$/;

/** What a program connects to: up to the first "/", "?" or "#". */
const authorityOf = (rest: string): string => /^[^/?#]*/.exec(rest)?.[0] ?? "";

/**
 * An address something connects to: the host stays, so the owner sees where it goes; user, password, path and query,
 * any of which may carry a token, do not. The host is the one the program that reads the address takes, so nothing
 * behind it can stand in its place; when what stands there is no plain host, nothing of the address is shown.
 */
export function hideAddress(value: string): string {
	const scheme = /^([a-z][a-z0-9+.-]*:\/\/)([\s\S]*)$/i.exec(value);
	// a socket or a file of this server
	if (/^unix(?:gram|packet)?:/i.test(scheme?.[1] ?? "")) return value;
	if (!scheme && value.startsWith("/") && !value.startsWith("//")) return value;
	const prefix = scheme?.[1] ?? (value.startsWith("//") ? "//" : "");
	const rest = scheme ? (scheme[2] ?? "") : value.slice(prefix.length);
	const authority = authorityOf(rest);
	const at = authority.lastIndexOf("@");
	const host = authority.slice(at + 1);
	if (!PLAIN_HOST.test(host)) return `${prefix}${SECRET_HIDDEN}`;
	const tail = rest.slice(authority.length);
	return `${prefix}${at < 0 ? "" : `${SECRET_HIDDEN}@`}${host}${
		tail === "" || tail === "/" ? tail : `/${SECRET_HIDDEN}`
	}`;
}

/** The `device:` of a volume: `//user:password@host/share`, a URL or a path. */
export function hideDevice(device: string): string {
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(device)) return hideAddress(device);
	if (!device.startsWith("//")) return hideUserinfo(device);
	const rest = device.slice(2);
	const authority = authorityOf(rest);
	const tail = rest.slice(authority.length);
	// an "@" behind a "user:..." that is not ended yet: a password with a "/" in it, and no server to name
	if (tail.includes("@") && /[:@]/.test(authority)) return `//${SECRET_HIDDEN}`;
	const at = authority.lastIndexOf("@");
	return at < 0
		? device
		: `//${SECRET_HIDDEN}@${authority.slice(at + 1)}${tail}`;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The options of a volume: its type, where it mounts from and the harmless mount options; the rest by name. */
function hideVolumeOptions(options: Obj): Obj {
	return Object.fromEntries(
		Object.entries(options).map(([key, value]) => {
			const text = typeof value === "string" ? value : null;
			if (key === "type" && text !== null) return [key, text];
			if (key === "o" && text !== null) return [key, hideMountOptions(text)];
			if (key === "device" && text !== null) return [key, hideDevice(text)];
			return [key, SECRET_HIDDEN];
		}),
	);
}

/** `driver_opts`-like maps inside a `gpus` or device reservation entry: the names, without the values. */
const hideDriverOptions = (entries: unknown): unknown =>
	Array.isArray(entries)
		? entries.map((entry) => {
				if (!isObj(entry) || entry.options === undefined) return entry;
				const options = entry.options;
				return {
					...entry,
					options: Array.isArray(options)
						? options.map((o) => `${String(o).split("=")[0]}=${SECRET_HIDDEN}`)
						: isObj(options)
							? Object.fromEntries(
									Object.keys(options).map((k) => [k, SECRET_HIDDEN]),
								)
							: SECRET_HIDDEN,
				};
			})
		: entries;

/** `text` after `prefix` read as JSON, changed and written back; `text` itself when it is not JSON. */
function inJson(
	text: string,
	prefix: number,
	change: (value: unknown) => unknown,
): string {
	try {
		const value: unknown = JSON.parse(text.slice(prefix));
		return text.slice(0, prefix) + JSON.stringify(change(value));
	} catch {
		return text;
	}
}

/** The options of a log driver as `logging=<driver>:name=value,...` spells the addresses among them. */
function hideLogging(value: string): string {
	// (a plugin's name holds a ":" itself: the options start after the last one before the first name)
	const first = value.indexOf("=", "logging=".length);
	const cut = first < 0 ? -1 : value.lastIndexOf(":", first);
	if (cut < 0) return value;
	// a value may hold commas: an option starts where a name of an address follows one
	const parts: string[] = [];
	for (const part of value.slice(cut + 1).split(",")) {
		const name = /^[\w.-]*(?==)/.exec(part)?.[0] ?? "";
		if (parts.length === 0 || /address|url|endpoint|host/i.test(name))
			parts.push(part);
		else parts[parts.length - 1] += `,${part}`;
	}
	const options = parts.map((option) => {
		const equals = option.indexOf("=");
		return equals < 0
			? SECRET_HIDDEN
			: `${option.slice(0, equals)}=${hideAddress(option.slice(equals + 1))}`;
	});
	return `${value.slice(0, cut + 1)}${options.join(",")}`;
}

/** The value of a risk key of `code` as it may be shown and kept. Hiding it twice changes nothing. */
export function hideRiskValue(code: string, value: string): string {
	let out = value;
	// `<volume>:<its driver options as JSON>`
	const options = code === "volume_mount" ? out.indexOf(":{") : -1;
	if (options >= 0)
		out = inJson(out, options + 1, (o) =>
			isObj(o) ? hideVolumeOptions(o) : o,
		);
	if (code === "network_driver" && out.startsWith("logging="))
		out = hideLogging(out);
	if (code === "devices")
		for (const prefix of ["gpus:", "reservations:"])
			if (out.startsWith(prefix))
				out = inJson(out, prefix.length, hideDriverOptions);
	return hideUserinfo(out);
}

/**
 * A risk key with its value as it may be shown: what an older neod stored spells some passwords out. A key with a second
 * part was made with its value hidden already; hiding it once more would make another key of it.
 */
export function hideRiskKey(key: string): string {
	if (hasRiskMore(key)) return key;
	const [code = "", service = "", ...rest] = key.split("|");
	const value = rest.join("|");
	const safe = hideRiskValue(code, value);
	return safe === value ? key : `${code}|${service}|${safe}`;
}
