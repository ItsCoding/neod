// What of a stack file is never spelled out: passwords in mount options, log addresses, driver options and URLs. The same
// rules build the keys of a new file and hide what an older neod wrote into its keys, so both come out alike.
import { RISK_MORE, splitRiskKey } from "./stack-risk-keys.js";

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

/** `scheme://user:password@host` and `//user:password@host`, wherever they stand in a text. */
const USERINFO =
	/\/\/(?:[^/\s"',@]*@|[^/\s"',:@]*:(?!\d{1,5}(?:[/\s"',]|$))[^\s"',]*@)/g;

/** `text` without the user and password of the URLs and shares in it. */
export const hideUserinfo = (text: string): string =>
	text.replace(USERINFO, `//${SECRET_HIDDEN}@`);

/**
 * An address something connects to: the host stays, so the owner sees where it goes; user, password, path and query,
 * any of which may carry a token, do not.
 */
export function hideAddress(value: string): string {
	const scheme = /^([a-z][a-z0-9+.-]*:\/\/)([\s\S]*)$/i.exec(value);
	// a socket or a file of this server
	if (scheme?.[1]?.toLowerCase().startsWith("unix")) return value;
	if (!scheme && value.startsWith("/") && !value.startsWith("//")) return value;
	const rest = scheme ? (scheme[2] as string) : value;
	const at = rest.lastIndexOf("@");
	const after = rest.slice(at + 1);
	const host = /^(?:\/\/)?[^/?#]*/.exec(after)?.[0] ?? "";
	const tail = after.slice(host.length);
	return `${scheme?.[1] ?? ""}${at < 0 ? "" : `${SECRET_HIDDEN}@`}${host}${
		tail === "" || tail === "/" ? tail : `/${SECRET_HIDDEN}`
	}`;
}

/** The `device:` of a volume: `//user:password@host/share` or a URL. */
function hideDevice(device: string): string {
	if (device.includes("://")) return hideAddress(device);
	return hideUserinfo(device);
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
	const cut = value.indexOf(":");
	if (cut < 0) return value;
	const options = value
		.slice(cut + 1)
		// a value may hold commas: an option starts where a name of an address follows one
		.split(/,(?=[\w.-]*(?:address|url|endpoint|host)[\w.-]*=)/i)
		.map((option) => {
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

/** A risk key with its value as it may be shown: what an older neod stored spells some passwords out. */
export function hideRiskKey(key: string): string {
	const { code, service, value, base } = splitRiskKey(key);
	const safe = hideRiskValue(code, value);
	if (safe === value) return key;
	const more = key.slice(base.length);
	return `${code}|${service}|${safe}${more.startsWith(RISK_MORE) ? more : ""}`;
}
