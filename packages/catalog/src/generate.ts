// The `SERVICE_<KIND>_<NAME>` variables of Coolify's templates, and the values neo makes for them. The generators follow
// Coolify's `generateEnvValue` (checked at commit 2b9ad52f).

/** The kinds of Coolify's `SERVICE_<KIND>_<NAME>` variables: the app's address, and values neo makes itself. */
const COOLIFY_KINDS = [
	"URL",
	"FQDN",
	"PASSWORD",
	"PASSWORD_64",
	"PASSWORDWITHSYMBOLS",
	"PASSWORDWITHSYMBOLS_64",
	"USER",
	"LOWERCASEUSER",
	"BASE64",
	"BASE64_32",
	"BASE64_64",
	"BASE64_128",
	"REALBASE64",
	"REALBASE64_32",
	"REALBASE64_64",
	"REALBASE64_128",
	"HEX_32",
	"HEX_64",
	"HEX_128",
] as const;
/** What a field can name as its generator: the Coolify kinds, and `UUID`, which only a field asks for (not `SERVICE_UUID_`). */
export type ServiceKind = (typeof COOLIFY_KINDS)[number] | "UUID";

/** Longest first, so that `SERVICE_PASSWORD_64_X` is a `PASSWORD_64` and not a `PASSWORD` called `64_X`. */
const BY_LENGTH = [...COOLIFY_KINDS].sort((a, b) => b.length - a.length);

export function kindOf(variable: string): ServiceKind | null {
	return (
		BY_LENGTH.find((kind) => variable.startsWith(`SERVICE_${kind}_`)) ?? null
	);
}

export const isKnownKind = (variable: string): boolean =>
	kindOf(variable) !== null;

/** The app's address: filled from the addresses the owner chose, not made up. */
export const isAddressKind = (kind: ServiceKind): boolean =>
	kind === "URL" || kind === "FQDN";

type Random = (bytes: number) => Uint8Array;

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALNUM = `${LOWER}${LOWER.toUpperCase()}${DIGITS}`;
/** Symbols that need no escaping in an env file: no quote, `$`, `#`, space, backslash or backtick. */
const SYMBOLS = "!%*+,-./:=?@^_~";

/** `length` characters of `alphabet`, every one as likely as any other. */
function pick(random: Random, alphabet: string, length: number): string {
	const limit = 256 - (256 % alphabet.length);
	let out = "";
	while (out.length < length)
		for (const byte of random(length - out.length))
			if (byte < limit) out += alphabet[byte % alphabet.length];
	return out;
}

/** A password with a symbol at every eighth place, so that an app that asks for one is content. */
function withSymbols(random: Random, length: number): string {
	const chars = [...pick(random, ALNUM, length)];
	const symbols = pick(random, SYMBOLS, Math.floor(length / 8));
	for (let i = 0; i < symbols.length; i++)
		chars[i * 8 + 7] = symbols[i] as string;
	return chars.join("");
}

const hex = (random: Random, bytes: number) =>
	Buffer.from(random(bytes)).toString("hex");
const base64 = (random: Random, bytes: number) =>
	Buffer.from(random(bytes)).toString("base64");

/** A version 4 UUID out of 16 random bytes. */
function uuid(random: Random): string {
	const b = Uint8Array.from(random(16));
	b[6] = ((b[6] as number) & 0x0f) | 0x40;
	b[8] = ((b[8] as number) & 0x3f) | 0x80;
	const h = Buffer.from(b).toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function generate(kind: ServiceKind, random: Random): string {
	switch (kind) {
		case "UUID":
			return uuid(random);
		case "PASSWORD":
			return pick(random, ALNUM, 32);
		case "PASSWORD_64":
			return pick(random, ALNUM, 64);
		case "PASSWORDWITHSYMBOLS":
			return withSymbols(random, 32);
		case "PASSWORDWITHSYMBOLS_64":
			return withSymbols(random, 64);
		case "USER":
			return pick(random, ALNUM, 16);
		case "LOWERCASEUSER":
			return pick(random, `${LOWER}${DIGITS}`, 16);
		case "BASE64":
		case "BASE64_32":
			return pick(random, ALNUM, 32);
		case "BASE64_64":
			return pick(random, ALNUM, 64);
		case "BASE64_128":
			return pick(random, ALNUM, 128);
		case "REALBASE64":
		case "REALBASE64_32":
			return base64(random, 32);
		case "REALBASE64_64":
			return base64(random, 64);
		case "REALBASE64_128":
			return base64(random, 128);
		case "HEX_32":
			return hex(random, 16);
		case "HEX_64":
			return hex(random, 32);
		case "HEX_128":
			return hex(random, 64);
		case "URL":
		case "FQDN":
			throw new Error("an address is not made up");
	}
}
