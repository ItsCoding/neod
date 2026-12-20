// Whether a setting's name says it holds a secret. Shared by the adapters that make a secret from a template's default
// (Dokploy's environment entries, CapRover's settings). It reads words, not substrings: `VALKEY_VERSION` and `KEYCLOAK_ADMIN`
// are not secrets, `DB_PASS` and `API_KEY` are.

const SECRET_WORDS = new Set(["PASSWORD", "PASSWD", "PASSPHRASE", "SECRET"]);
// Words that make a secret when the name ends in them (`ENCRYPTION_SALT`, `DB_PW`, `BASIC_AUTH`); `AUTH_TYPE` and `SALT_ROUNDS` are not.
const SECRET_LAST = new Set(["PASS", "PWD", "PW", "TOKEN", "KEY", "SALT"]);
/** A name that ends in AUTH is a secret (`REDIS_AUTH`, `BASIC_AUTH`) unless it starts as a switch (`ENABLE_AUTH`, `NO_AUTH`)... */
const AUTH_SWITCH = new Set(["ENABLE", "DISABLE", "SKIP", "USE", "NO"]);
/** ...or its value is a flag or the name of a mode (`SMTP_AUTH=login`, `PROXY_AUTH=none`). */
const AUTH_MODE =
	/^(?:true|false|yes|no|on|off|0|1|none|login|plain|basic|bearer|digest|oauth|oidc|ldap)?$/i;
/** The last word of a name that always holds a password. */
const PASSWORD_LAST = new Set([
	"PASSWORD",
	"PASS",
	"PWD",
	"PW",
	"PASSWD",
	"PASSPHRASE",
]);
const NOT_SECRET_LAST = new Set([
	"FILE",
	"PATH",
	"DIR",
	"URL",
	"NAME",
	"USER",
	"USERNAME",
	"LENGTH",
	"MIN",
	"MAX",
	"ENABLED",
	"ENABLE",
	"DISABLED",
	"DISABLE",
	"REQUIRED",
	"POLICY",
]);
/**
 * A name that holds a password, secret, token or key (`POSTGRES_PASSWORD`, `JWT_SECRET`, `API_KEY`). A user name or a file of one
 * is not. With the setting's `value`, a name that is a secret by a trailing `AUTH` alone is none when the value is a flag or a mode.
 */
export function looksSecret(name: string, value?: string): boolean {
	const words = name.toUpperCase().split("_").filter(Boolean);
	const last = words.at(-1) ?? "";
	if (NOT_SECRET_LAST.has(last) || words.includes("PUBLIC")) return false;
	// the public half of a pair (`CF_TURNSTILE_SITE_KEY`, `RECAPTCHA_SITE_KEY`) is shown on the web page: no secret
	if (last === "KEY" && words.includes("SITE")) return false;
	// a secret by a trailing AUTH alone: not a switch, not a flag or a mode
	if (last === "AUTH" && !words.some((w) => SECRET_WORDS.has(w)))
		return (
			!(words.length > 1 && AUTH_SWITCH.has(words[0] ?? "")) &&
			!(value !== undefined && AUTH_MODE.test(value))
		);
	return (
		SECRET_LAST.has(last) ||
		/(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|APIKEY)$/.test(last) ||
		words.some((w) => SECRET_WORDS.has(w))
	);
}

/** Providers whose keys and secrets come from the provider's own site: whatever neo generated would be refused there. */
const PROVIDER_WORDS = new Set([
	"TURNSTILE",
	"RECAPTCHA",
	"HCAPTCHA",
	"CAPTCHA",
	"OPENAI",
	"ANTHROPIC",
	"STRIPE",
	"TWILIO",
	"SENDGRID",
	"MAILGUN",
	"SPOTIFY",
	"AWS",
	"SMTP",
]);

/** A credential the owner gets from a provider (an API token, an OIDC client secret): typed in, never generated. */
export function isCredential(name: string): boolean {
	if (!looksSecret(name)) return false;
	const upper = name.toUpperCase();
	return (
		upper.split("_").filter(Boolean).at(-1) === "TOKEN" ||
		/API_?KEY$/.test(upper) ||
		upper.includes("CLIENT_SECRET") ||
		upper.includes("OIDC") ||
		upper.split("_").some((word) => PROVIDER_WORDS.has(word))
	);
}

const HASH_WORDS = new Set([
	"HASH",
	"HASHED",
	"SHA1",
	"SHA256",
	"SHA512",
	"MD5",
	"BCRYPT",
	"ARGON2",
]);
const PASSWORD_WORDS = new Set([
	"PASSWORD",
	"PASSWD",
	"PASS",
	"PWD",
	"PW",
	"PASSPHRASE",
]);

/**
 * A name that holds the hash of a password (`HASHED_PASSWORD`, `SUDO_PASSWORD_HASH`, `ADMIN_PASSWORD_SHA256`): neo cannot make
 * one from a generated password. A hash word beside no password word (`HASH_SALT`, `SESSION_HASH_KEY`) is a salt or a key,
 * which neo can make.
 */
export function isHashName(name: string): boolean {
	const words = name.toUpperCase().split("_");
	return (
		words.some((word) => HASH_WORDS.has(word)) &&
		words.some((word) => PASSWORD_WORDS.has(word))
	);
}

/**
 * A value that is the hash of a password, whatever its name: the crypt forms (`$2y$10$...`, `$argon2id$...`, also with `$` written
 * `$$` for Compose), and under a password name a hex digest of an MD5, SHA-1, SHA-256 or SHA-512 length.
 */
export function isHashValue(name: string, value: string): boolean {
	if (/^\$\$?(?:2[abxy]|argon2(?:id|i|d)|pbkdf2|scrypt|[156])\$/.test(value))
		return true;
	return (
		isPasswordName(name) &&
		/^[0-9a-fA-F]+$/.test(value) &&
		[32, 40, 64, 128].includes(value.length)
	);
}

/** A value that is a marker the app reads, not a secret (LibreChat: `OPENAI_API_KEY=user_provided` lets each user enter a key; Cloudflare's published Turnstile test keys). */
export const isMarkerValue = (value: string): boolean =>
	value.toLowerCase() === "user_provided" ||
	/^[123]x0{10,}[0-9A-Za-z]{2,3}$/.test(value);

/** `NEO4J_AUTH=neo4j/pw` and `BASIC_AUTH=admin:pw`: a user and a password in one value, whose shape the app reads. */
export function isCredentialPair(name: string, value: string): boolean {
	const last = name.toUpperCase().split("_").filter(Boolean).at(-1);
	return last === "AUTH" && /^[^\s/:]+[/:]\S+$/.test(value);
}

/** Names of secrets an app makes for itself (`SECRET_KEY`, `APP_KEY`, `JWT_SECRET`): neo makes these. Any other word names a provider. */
const OWN_SECRET_WORDS = new Set([
	"SECRET",
	"KEY",
	"APP",
	"SESSION",
	"JWT",
	"COOKIE",
	"ENCRYPTION",
	"SIGNING",
	"MASTER",
	"ACCESS",
	"REFRESH",
	"CSRF",
	"SALT",
	"AUTH",
	"TOKEN",
	"PRIVATE",
	"DJANGO",
	"RAILS",
	"SERVER",
	"INSTANCE",
	"WEB",
]);
export const isOwnSecretName = (name: string): boolean =>
	name
		.toUpperCase()
		.split("_")
		.filter(Boolean)
		.every((word) => OWN_SECRET_WORDS.has(word));

/** A name whose last word is a password word (`DB_PASSWORD`, `ADMIN_PW`): its literal value is never kept, whatever it looks like. */
export function isPasswordName(name: string): boolean {
	const last = name.toUpperCase().split("_").filter(Boolean).at(-1) ?? "";
	return PASSWORD_LAST.has(last);
}

/** A secret shorter than this is not looked for elsewhere: `root` or `test` is also a user name. */
const MIN_REPEAT = 4;
/** The longest secret that is looked for: a longer text is no password somebody typed, and the search stays cheap. */
const MAX_REPEAT = 512;
/** Characters of a name, a path or a host: a secret between two of them is part of that name (`app-db`, `/sonar`), not written on its own. */
const NAME_CHAR = /[A-Za-z0-9_.\-/]/;
/** Whether `needle` stands on its own in `text`: not inside a longer name, a path or a host (`postgres://u:secret@db`, `--pass secret`). */
function standsAlone(text: string, needle: string): boolean {
	for (
		let at = text.indexOf(needle);
		at >= 0;
		at = text.indexOf(needle, at + 1)
	) {
		const before = at === 0 ? "" : text.charAt(at - 1);
		const after = text.charAt(at + needle.length);
		if (!NAME_CHAR.test(before) && !NAME_CHAR.test(after)) return true;
	}
	return false;
}

/** Compose keys that hold a name, never a secret: an image called `postgres` is not the password `postgres`. */
const NAME_KEYS = new Set([
	"image",
	"container_name",
	"hostname",
	"domainname",
	"user",
	"working_dir",
]);
/** Settings that hold a name (`POSTGRES_USER=postgres`, `POSTGRES_DB=postgres`), as the last word of the setting's name. */
const NAME_LAST = new Set([
	"USER",
	"USERNAME",
	"NAME",
	"DB",
	"DATABASE",
	"HOST",
	"HOSTNAME",
]);
const holdsName = (setting: string) =>
	NAME_LAST.has(
		setting.toUpperCase().split(/[_.-]/).filter(Boolean).at(-1) ?? "",
	);
/** Compose keys whose content is names (mounts, networks, labels, links), where a password is never written. */
const NAME_LISTS = new Set([
	"volumes",
	"depends_on",
	"networks",
	"labels",
	"ports",
	"expose",
	"profiles",
	"links",
	"external_links",
	"extra_hosts",
]);
/** The setting a list entry `NAME=value` sets, or "" when the text is not one. */
function settingOf(text: string): string {
	const cut = text.indexOf("=");
	const name = cut < 1 ? "" : text.slice(0, cut);
	return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) ? name : "";
}

/**
 * Whether any of `texts` (secrets neo replaced) is still written on its own in a string of `node` (not as a part of a longer
 * name, path or host). A secret kept in a command or in
 * `postgres://user:secret@db` beside its generated setting would be a literal secret in the app. Keys are not read, nor
 * are the values that hold a name (an `image`, `POSTGRES_USER`), which may be the same word.
 */
export function appearsIn(node: unknown, texts: Iterable<string>): boolean {
	const found = [...texts].filter(
		(t) => t.length >= MIN_REPEAT && t.length <= MAX_REPEAT,
	);
	if (found.length === 0) return false;
	// a setting that holds a name (`DB_USER=app`, `POSTGRES_DB=app`) is left out only when its value IS the text: the same
	// word as a name. A longer value around the text (`NC_DB=pg://db?u=app&p=secret`) is a connection string and is read.
	const holds = (text: string, value: string) =>
		found.some((t) => t !== value.trim() && standsAlone(text, t));
	const visit = (value: unknown): boolean => {
		if (typeof value === "string") {
			// per line: the lines of a file or a script around a name setting are read as well
			return value.split(/\r?\n/).some((line) => {
				const setting = settingOf(line);
				return holdsName(setting)
					? holds(line, unquoted(line.slice(setting.length + 1)))
					: found.some((t) => standsAlone(line, t));
			});
		}
		if (Array.isArray(value)) return value.some(visit);
		if (value && typeof value === "object")
			return Object.entries(value).some(([key, item]) => {
				if (NAME_LISTS.has(key)) return false;
				if (NAME_KEYS.has(key) && typeof item === "string") return false;
				if (typeof item === "string" && holdsName(key))
					return holds(item, unquoted(item));
				return visit(item);
			});
		return false;
	};
	return visit(node);
}

const unquoted = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, "$2");

/**
 * Whether a text shorter than `appearsIn` looks for (a password of one to three characters) is written in the place a
 * password goes: the user info of an address (`postgres://qui:qui@db`) or a value in an address's query (`?u=app&p=pw`). A
 * short word standing anywhere else is most likely a name, so it is not looked for there.
 */
export function shortAppearsIn(
	node: unknown,
	texts: Iterable<string>,
): boolean {
	const found = [...texts].filter((t) => t.length > 0 && t.length < MIN_REPEAT);
	if (found.length === 0) return false;
	const visit = (value: unknown): boolean => {
		if (typeof value === "string")
			return found.some(
				(t) =>
					value.includes(`:${t}@`) ||
					value.includes(`=${t}&`) ||
					value.includes(`=${t};`) ||
					(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && value.endsWith(`=${t}`)),
			);
		if (Array.isArray(value)) return value.some(visit);
		if (value && typeof value === "object")
			return Object.entries(value).some(
				([key, item]) => !NAME_LISTS.has(key) && visit(item),
			);
		return false;
	};
	return visit(node);
}
