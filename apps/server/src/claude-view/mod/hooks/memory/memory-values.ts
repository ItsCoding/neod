// Cutting by value: what the files that hold secrets have in them is cut wherever it is about to be sent, whatever brought it
// there. The computer reads those files for this and for nothing else: no value of them is kept, logged or sent. And the net
// for values that are in no file any more: a name in capitals keeps its name and loses its value.
//
// Two rules. A whole line of such a file is always cut. A value alone is cut where it can be a secret: it is long enough and not
// an ordinary word, or its name says that it is one (`password`, `token`, `key`, …). So `DB_CONNECTION=sqlite` goes as a line, and
// the word sqlite stays in a sentence.
//
// This file is copied as it is into the Claude Code mod; it imports nothing. One pass over the text for every rule.

const MARK = "[secret removed: secret file]";
const BLANK = "[secret removed: password]";

/** A shorter line would cut ordinary text apart, and so would a shorter value whose name does not say it is a secret. */
const LONG = 6;
/** The shortest value that is cut because of its name. */
const SHORT = 4;
/** Of a long value also a part from its beginning is cut, from this many signs on (`cut -c1-20`, `sk-abc…`). */
const PART = 12;
const PART_OF = 20;

export interface SecretText {
	text: string;
	/** Its name, for the few kinds whose lines are read in their own way. */
	path?: string;
	/** A settings file that may hold a secret among much else: only what is surely one is cut, and no whole lines. */
	settings?: boolean;
}

/** Words that are settings and never secrets, also under a name that says so (`DB_PASSWORD=password`, `KEY=default`). */
const WORDS = new Set(
	`false true null none undefined enabled disabled default localhost development production staging testing verbose warning warnings
	postgres postgresql mariadb mongodb mysql sqlite redis password changeme example secret public private console silent stdout stderr
	strict always never automatic unknown internal external primary replica master server client database single local file files
	cookie array stack daily sync smtp admin root user username users guest test tests demo sample placeholder name names value values
	token tokens keys email main live prod stage debug info error auto basic bearer oauth github google gitlab frontend backend web api
	app dev http https json text yaml base64 hidden missing required optional string number object`.split(
		/\s+/,
	),
);

/** A name that says its value is a secret, by its last word; camelCase is taken apart first. */
const SAYS_SECRET =
	/(?:^|[^a-z])(?:pass(?:words?|wd|phrase|code)?|passwords|pwd|pw|pin|secrets?|tokens?|keys?|apikeys?|credentials?|creds?|salt|pepper|seed|mnemonic|otp|cookie|signature|sig|dsn|bearer|auth|authorization)(?:[_\s-]?\d{1,2})?$/i;
const saysSecret = (name: string): boolean =>
	SAYS_SECRET.test(name.slice(-80).replace(/([a-z\d])([A-Z])/g, "$1_$2"));

/** One piece that reads like a word or a short number: letters of one case, a vowel, at most two digits behind it. */
function isWord(piece: string): boolean {
	if (/^\d{1,4}$/.test(piece)) return true;
	const letters = /^([a-z]{1,16}|[A-Z][a-z]{0,15}|[A-Z]{1,14})\d{0,2}$/.exec(
		piece,
	)?.[1];
	if (letters === undefined) return false;
	if (letters.length < 6) return true;
	return (
		(letters.match(/[aeiouyAEIOUY]/g)?.length ?? 0) * 5 >= letters.length &&
		!/[bcdfghjklmnpqrstvwxz]{5}/i.test(letters)
	);
}

const piecesOf = (value: string) =>
	value
		.replace(/([a-z])([A-Z][a-z])/g, "$1 $2")
		.split(/[\s\-_./:,+@()&]+/)
		.filter(Boolean);

/** A path, a host or an address without anything in it that could be a secret. */
function isPlace(value: string): boolean {
	if (
		/^(?:[a-z0-9](?:[a-z0-9-]{0,40})\.){1,10}(?:com|net|org|io|dev|app|de|eu|uk|fr|nl|ch|at|co|ai|cloud|local|localdomain|internal|lan|home|example|test|invalid|localhost|arpa)(?::\d{1,5})?$/.test(
			value,
		)
	)
		return true;
	if (/^[\w.+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}$/.test(value))
		return true;
	const address = /^[a-z][a-z0-9+.-]{0,20}:\/\/[^/?#@\s]*/i.exec(value)?.[0];
	const rest = address === undefined ? value : value.slice(address.length);
	if (address === undefined && !/^(?:~|\.{0,2})\//.test(value)) return false;
	return (
		/^[\w./~?&=%-]*$/.test(rest) &&
		!/(?:token|key|secret|password|auth|sig)=/i.test(rest) &&
		rest
			.split(/[/?&=]+/)
			.every((part) => part === "" || piecesOf(part).every(isWord))
	);
}

/** A value that says nothing: a number, a place, or up to three ordinary words. */
function isOrdinary(value: string): boolean {
	// (a long number may be a token; a time and an amount are shorter, or have signs in them)
	if (/^[+-]?[\d._:,/-]+$/.test(value)) return !/\d{9}/.test(value);
	if (isPlace(value)) return true;
	// `jaUuvysy9`: words run together do not end in a number
	if (/[a-z][A-Z][a-z]+\d/.test(value)) return false;
	const pieces = piecesOf(value);
	return pieces.length <= 3 && pieces.every(isWord);
}

/** What stands in a template until somebody fills it in. */
const TEMPLATE =
	/^(?:<.*>|x+|\*+|\.+|-+|your[-_ ].*|change[-_ ]?me.*|\$\{?\w+\}?|\{\{.*\}\})$/i;

/** A long word of letters and digits, as keys and tokens are. */
const isToken = (value: string): boolean =>
	value.length >= 16 &&
	/^[\w+/=.~-]+$/.test(value) &&
	/\d/.test(value) &&
	/[A-Za-z]/.test(value) &&
	!isOrdinary(value) &&
	!/^sha\d{3}-|^\d{4}-\d\d-\d\d/.test(value);

interface Value {
	value: string;
	/** Its name, or one around it, says that it is a secret. */
	secret: boolean;
	/** It stands behind a name. */
	named?: boolean;
	/** The name is one of the environment that says so itself (`MASTER_PASSWORD=`), not one that may point to another (`key:`). */
	own?: boolean;
}

/** `NAME=value` and `NAME:value` as one word. */
const ASSIGNED = /^([A-Za-z_][\w.-]{0,80})[=:](?=[^=\s])/;
/** A name as programs have them in capitals: `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET_V2`. */
const isConstant = (text: string): boolean =>
	/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(text) &&
	text
		.split("_")
		.every((piece) =>
			/^(?:[A-Z]{1,24}\d{0,3}|[A-Z]?\d{1,4}[A-Z]{0,3})$/.test(piece),
		);
/** One in capitals, or made of words: `port`, `sessionLifetime`, `spring.datasource.url`. */
const isName = (text: string): boolean => {
	if (isConstant(text)) return true;
	if (!/^(?:[a-z_][\w.-]{0,80}|[A-Z]{1,30})$/.test(text)) return false;
	const pieces = piecesOf(text);
	return (
		pieces.every(isWord) &&
		pieces.some((piece) => piece.length < 4 || /[aeiouy]/i.test(piece)) &&
		(pieces.length === 1
			? /^(?:[a-z]+|[A-Z]+)$/.test(text)
			: pieces.every((piece) => piece.length > 1))
	);
};
/** Whether a word is a name with its value behind it. A secret may have a `=` in it: then only one in capitals is a name. */
const isAssigned = ({ value, secret, named }: Value): boolean => {
	const name = ASSIGNED.exec(value)?.[1];
	return (
		!named && name !== undefined && (secret ? isConstant(name) : isName(name))
	);
};

function counts(
	{ value, secret }: Value,
	own: ReadonlySet<string>,
	settings: boolean,
): boolean {
	const lower = value.toLowerCase();
	if (!/[A-Za-z0-9]/.test(value) || own.has(lower) || WORDS.has(lower))
		return false;
	if (TEMPLATE.test(value)) return false;
	if (secret)
		return (
			value.length >= SHORT &&
			!isPlace(value) &&
			// `60s`, `1.5`: a time or a size
			!/^(?:\d{1,3}[a-zA-Z]|[\d.]*\.[\d.]*)$/.test(value)
		);
	if (settings) return isToken(value);
	return value.length >= LONG && !isOrdinary(value);
}

// ---------------------------------------------------------------------------------------------------------- reading the files

/** A written value: without its quotes, without the comment behind it. */
function settled(written: string): string[] {
	let value = written.trim();
	const quote = value[0];
	if (quote === '"' || quote === "'" || quote === "`") {
		let end = 1;
		// `''` is one quote in YAML
		while (
			end < value.length &&
			(value[end] !== quote || (quote === "'" && value[end + 1] === quote))
		)
			end +=
				value[end] === quote || (value[end] === "\\" && quote === '"') ? 2 : 1;
		const inner = value.slice(1, Math.min(end, value.length));
		if (inner.includes("''")) return [inner, inner.replaceAll("''", "'")];
		return quote === '"' && inner.includes("\\")
			? [inner, inner.replace(/\\(["\\/$`])/g, "$1")]
			: [inner];
	}
	while (value.endsWith(",") || value.endsWith(";")) value = value.slice(0, -1);
	const comment = value.search(/[ \t]#/);
	// some programs read the comment as part of the value
	return comment < 0 ? [value] : [value.slice(0, comment).trim(), value];
}

/** Every value that stands in what was written behind a name; `deep`: values within it are looked for too. */
function* valuesIn(
	name: string,
	written: string,
	around: boolean,
	deep = true,
): Generator<Value> {
	const secret = around || saysSecret(name);
	for (const value of settled(written)) {
		yield {
			value,
			secret,
			named: name !== "",
			own: /^[A-Z][A-Z0-9_]*$/.test(name) && saysSecret(name),
		};
		// a key on one line, with its line ends written out
		if (/\\r?\\n|\\n/.test(value))
			for (const piece of value.split(/(?:\\r)?\\n/))
				if (!/^-----/.test(piece)) yield { value: piece, secret: true };
		// `base64:…`, `Bearer …`
		const scheme = /^(?:base64:|(?:Bearer|Basic|Token)\s+)(\S+)$/i.exec(value);
		if (scheme) yield { value: scheme[1] as string, secret: true };
		// `user:password`
		if (secret && /^[^\s:/]{1,60}:[^\s/]+$/.test(value))
			yield { value: value.slice(value.indexOf(":") + 1), secret: true };
		yield* passwordsIn(value);
		if (!deep) continue;
		// `Authorization: Bearer …`
		const header = /^([\w-]{2,60}):\s+(\S.*)$/.exec(value);
		if (header)
			yield* valuesIn(header[1] as string, header[2] as string, false, false);
		// `Server=db;User Id=sa;Password=…`, `?token=…&x=…`
		for (const part of [
			...value.split(/[;&,?]|\s(?=[\w.-]+=)/),
			...(/[&,?]/.test(value) ? value.split(";") : []),
		]) {
			const at = part.indexOf("=");
			if (at > 0 && at < part.length - 1)
				yield* valuesIn(
					part.slice(0, at),
					part.slice(at + 1),
					around && name === "",
					false,
				);
		}
		yield* quotedIn(value, false);
		// `redis-server --requirepass …`
		for (const [, option, given] of value.matchAll(
			/(?:^|\s)--?([\w-]{2,60})[ =]([^\s"']+)/g,
		))
			if (saysSecret(option as string) || /requirepass$/.test(option as string))
				yield { value: given as string, secret: true };
	}
}

/** The password of `scheme://user:password@host`, and a token that stands there alone. */
function* passwordsIn(text: string): Generator<Value> {
	if (!text.includes("://")) return;
	for (const [, user, password] of [
		...text.matchAll(/:\/\/([^/\s:@"']{0,200})(?::([^/\s"']{0,400}))?@/g),
		// a password with signs in it that belong written in another way, up to the last `@`
		...text.matchAll(/:\/\/([^/\s:@"']{0,200}):([^\s"]{1,400})@(?=[\w[.-])/g),
	]) {
		const value = password ?? "";
		if (value === "") {
			if (isToken(user as string))
				yield { value: user as string, secret: true };
			continue;
		}
		yield { value, secret: true };
		if (value.includes("%"))
			try {
				yield { value: decodeURIComponent(value), secret: true };
			} catch {
				// not written as an address has it
			}
	}
}

/** `"name": "value"`, `name = "value"`, `name="value"`, and what stands in quotes without a name. */
function* quotedIn(text: string, around: boolean): Generator<Value> {
	if (!/["']/.test(text)) return;
	for (const found of text.matchAll(
		/(?:["']?([\w.$@/:-]{1,120})["']?[ \t]{0,20}(?:=>|[:=])[ \t]{0,20})?(?:"((?:\\[\s\S]|[^"\\])*)("|\\?$)|'([^']*)')([ \t]*:)?/g,
	)) {
		const [, name = "", double, close, single, key] = found;
		if (double !== undefined && close !== '"') {
			// a quote that does not end here: what follows is looked at without it
			yield* quotedIn(double.replaceAll('"', " "), around);
			continue;
		}
		// a key of JSON is a name
		if (key !== undefined) continue;
		const secret = around || saysSecret(name);
		const value = double ?? single ?? "";
		const named = name !== "";
		yield { value, secret, named };
		if (value.includes("\\"))
			yield { value: value.replace(/\\(["\\/$`])/g, "$1"), secret, named };
		yield* passwordsIn(value);
	}
}

/** Files with one secret and little else, or with a user and a password on each line: a value without a name is the secret. */
const BARE_SECRETS =
	/(?:token|passw|secret|htpasswd|pgpass|apikey|api_key)[^/]*$/i;

/**
 * The values of one line. `around`: a name above it says that it holds secrets; `alone`: so does the file's name, for what
 * stands in it without one.
 */
function* valuesOf(
	line: string,
	around: boolean,
	alone: boolean,
): Generator<Value> {
	let text = line;
	// (`//registry.example.com/:_authToken=…` of an `.npmrc` is none)
	if (/^(?:[#;]|\/\/\s|--\s)/.test(text)) {
		// a comment holds words; a setting that was switched off is still one
		text = text.replace(/^[#;/\s-]+/, "");
		if (!/^(?:export\s+)?[\w.-]+=\S+$/.test(text)) return;
	}
	const bare = text
		.replace(/^(?:-\s+)+/, "")
		.replace(
			/^(?:(?:export|set(?:\s+-{1,2}[\w-]+)*|setx|ENV|ARG)\s+|\$env:)/i,
			"",
		);
	const equals = bare.indexOf("=");
	if (equals > 0 && equals < 400)
		yield* valuesIn(
			bare.slice(0, equals).replace(/["'\s]+$/, ""),
			bare.slice(equals + 1),
			around,
		);
	const colon =
		/^["']?([^:"'\s][^:"']{0,200})["']?\s*:(?!\/\/)(?:\s+(.*)|(\S+))$/.exec(
			bare,
		);
	if (colon)
		yield* valuesIn(
			colon[1] as string,
			(colon[2] ?? colon[3]) as string,
			around,
		);
	// a list's item, a token in a file of its own, a line of a key
	else if (equals < 0 || !/\s/.test(bare))
		yield* valuesIn("", bare, around || (alone && equals < 0));
	// `user:hash`, and a token with a colon in it
	if (alone && !/\s/.test(bare)) {
		yield { value: bare, secret: true };
		if (colon) yield { value: colon[3] ?? "", secret: true };
	}
	// `spring.datasource.password value`, `ENV NAME value`
	const pair = /^([\w.-]{1,120})\s+(\S.*)$/.exec(bare);
	if (pair && !/^[=:]/.test(pair[2] as string))
		yield* valuesIn(pair[1] as string, pair[2] as string, around, false);
	// `.netrc`
	for (const [, word, value] of text.matchAll(
		/(?:^|\s)(password|passwd|account|login)\s+(\S+)/g,
	))
		yield { value: value as string, secret: /^pass/.test(word as string) };
	// `host:port:database:user:password`
	const fields = bare.split(":");
	if (fields.length >= 5 && !/[\s{]/.test(bare))
		yield { value: fields.at(-1) as string, secret: true };
	for (const [, name, value] of text.matchAll(
		/<([\w:.-]{1,80})[^<>]{0,400}>([^<>]+)<\//g,
	)) {
		yield {
			value: value as string,
			secret: around || saysSecret(name as string),
		};
		yield* valuesIn(name as string, value as string, around, false);
	}
	// `<add key="…" value="…" />`
	const pairOf = /\b(?:key|name)="([^"]{1,200})"[^<>]*?\bvalue="([^"]+)"/i.exec(
		text,
	);
	if (pairOf)
		yield {
			value: pairOf[2] as string,
			secret: around || saysSecret(pairOf[1] as string),
		};
	yield* quotedIn(text, around);
	yield* passwordsIn(text);
}

/** Blocks of a key file that everybody may see. */
const SHOWN_BLOCK = /CERTIFICATE|PUBLIC KEY|PARAMETERS|X509 CRL/;

/** The lines of a file and the values in them. */
function* read({
	text,
	path = "",
	settings = false,
}: SecretText): Generator<{ line?: string } | Value> {
	const alone = !settings && BARE_SECRETS.test(path);
	const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
	/** The names around a line, by how far they stand in. */
	let above: { indent: number; secret: boolean }[] = [];
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i] as string;
		const line = raw.trim();
		if (line === "") continue;
		const block = /^-----BEGIN ([A-Z0-9 ]{1,60})-----$/.exec(line)?.[1];
		if (block !== undefined) {
			const shown = SHOWN_BLOCK.test(block) && !block.includes("PRIVATE");
			for (i++; i < lines.length; i++) {
				const inner = (lines[i] as string).trim();
				if (/^-----END /.test(inner)) break;
				if (shown || inner === "") continue;
				yield { line: inner };
				yield { value: inner, secret: true };
			}
			continue;
		}
		yield { line };
		const indent = raw.length - raw.trimStart().length;
		above = above.filter((a) => a.indent < indent);
		const around = above.some((a) => a.secret);
		// a name with everything below it
		const parent =
			/^(?:-\s+)?["']?([^:"'=]{1,200}?)["']?\s*[:=]\s*([|>][+-]?\d?|[[{])?\s*(?:#.*)?$/.exec(
				line,
			);
		if (parent) {
			const secret = saysSecret(parent[1] as string);
			above.push({ indent, secret });
			if (/^[|>]/.test(parent[2] ?? "")) {
				for (; i + 1 < lines.length; i++) {
					const next = lines[i + 1] as string;
					if (next.trim() === "") continue;
					if (next.length - next.trimStart().length <= indent) break;
					yield { line: next.trim() };
					yield { value: next.trim(), secret: true };
				}
			}
			continue;
		}
		// a value in quotes that goes on over the next lines
		const open =
			/^(?:export\s+)?["']?([\w.\- ]{1,120}?)["']?\s*[=:]\s*("""|'''|["'`])(.*)$/.exec(
				line,
			);
		if (open && !ends(open[3] as string, open[2] as string)) {
			const quote = open[2] as string;
			const stop = lines.findIndex(
				(l, n) => n > i && n <= i + 200 && ends(l, quote),
			);
			if (stop > 0) {
				yield { value: (open[3] as string).trim(), secret: true };
				for (i++; i < stop; i++) {
					const inner = (lines[i] as string).trim();
					yield { line: inner };
					if (!/^-----/.test(inner)) yield { value: inner, secret: true };
				}
				const last = lines[stop] as string;
				yield { line: last.trim() };
				yield {
					value: last.slice(0, last.indexOf(quote)).trim(),
					secret: true,
				};
				continue;
			}
		}
		yield* valuesOf(line, around, alone);
	}
}

/** Whether a quote is closed in a text. */
function ends(text: string, quote: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\" && quote !== "'") i++;
		else if (text.startsWith(quote, i)) return true;
	}
	return false;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

/** What a value says that is written for a certain kind of file: with entities, for an address, in base64. */
function* meant({ value, secret }: Value): Generator<Value> {
	if (/&(?:\w{2,4}|#\d{1,6});/.test(value))
		yield {
			value: value.replace(
				/&(?:(\w{2,4})|#(\d{1,6}));/g,
				(whole, name, code) =>
					code ? String.fromCodePoint(Number(code)) : (ENTITIES[name] ?? whole),
			),
			secret,
			named: true,
		};
	if (/%[0-9a-f]{2}/i.test(value))
		try {
			yield { value: decodeURIComponent(value), secret, named: true };
		} catch {
			// not written as an address has it
		}
	// Kubernetes' secrets, and `user:password` in Docker's settings
	const text = plainOf(value);
	if (text === null) return;
	yield { value: text, secret, named: true };
	const at = text.indexOf(":");
	if (at > 0) yield { value: text.slice(at + 1), secret: true };
}

// ---------------------------------------------------------------------------------------------------------------- the needles

const bytesOf = (text: string) => new TextEncoder().encode(text);

const ALPHABET =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const [a = 0, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
		const three = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
		out += ALPHABET[three >> 18];
		out += ALPHABET[(three >> 12) & 63];
		out += b === undefined ? "=" : ALPHABET[(three >> 6) & 63];
		out += c === undefined ? "=" : ALPHABET[three & 63];
	}
	return out;
}

/** The text that a value in base64 stands for, if it is one. */
function plainOf(value: string): string | null {
	if (!/^[A-Za-z0-9+/]{6,4000}={0,2}$/.test(value) || value.length % 4 !== 0)
		return null;
	const bytes: number[] = [];
	for (let i = 0; i < value.length; i += 4) {
		const part = [0, 1, 2, 3].map((n) =>
			ALPHABET.indexOf(value[i + n] as string),
		);
		const [a = 0, b = 0, c = -1, d = -1] = part;
		bytes.push((a << 2) | (b >> 4));
		if (c >= 0) bytes.push(((b & 15) << 4) | (c >> 2));
		if (d >= 0) bytes.push(((c & 3) << 6) | d);
	}
	try {
		const text = new TextDecoder().decode(new Uint8Array(bytes));
		// (any other value gives signs nobody types, or bytes that are no text)
		return /[^\P{C}\n\r\t]|\uFFFD/u.test(text) ? null : text.trim();
	} catch {
		return null;
	}
}

const urlSafe = (text: string) =>
	text.replaceAll("+", "-").replaceAll("/", "_");

/** The ways a value may be written on its way out. */
function written(value: string): string[] {
	const out = new Set([value]);
	const bytes = bytesOf(value);
	const coded = base64(bytes);
	// with and without padding, and the part that stays the same when more follows the value
	const stable = coded.slice(0, Math.floor(bytes.length / 3) * 4);
	for (const form of [coded, coded.replace(/=+$/, ""), stable])
		if (form.length >= 8) {
			out.add(form);
			out.add(urlSafe(form));
		}
	try {
		out.add(encodeURIComponent(value));
	} catch {
		// half a sign
	}
	const json = JSON.stringify(value).slice(1, -1);
	out.add(json);
	// JSON inside JSON
	out.add(JSON.stringify(json).slice(1, -1));
	out.add(value.replace(/(["\\$`!])/g, "\\$1"));
	out.add(value.replaceAll("'", "'\\''"));
	// `docker compose config`
	out.add(value.replaceAll("$", "$$$$"));
	out.add(
		value
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;"),
	);
	return [...out];
}

interface Needle {
	text: string;
	/** An ordinary word that is a secret by its name: not inside another word. */
	alone: boolean;
	/** A part from its beginning is cut too when it is at least this long; 0: only the whole. */
	part: number;
}

/** The names that stand before a value in a file. */
function* namesIn(text: string): Generator<string> {
	for (const [, name] of text.matchAll(
		/(?:^|[\s"'{,;?&])([A-Za-z_][\w.-]{0,80})["']?[ \t]{0,20}(?:=>|[=:])(?=[ \t]{0,20}[^=\s])/gm,
	))
		if (isName(name as string)) yield name as string;
}

/** The start of a needle, by which the text is looked through once. */
const HEAD = SHORT;
const inWord = (char: string | undefined) =>
	char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** How much of the text at `at` a needle takes; 0: none. */
function taken(text: string, at: number, needle: Needle): number {
	if (text.startsWith(needle.text, at)) {
		if (
			needle.alone &&
			(inWord(text[at - 1]) || inWord(text[at + needle.text.length]))
		)
			return 0;
		return needle.text.length;
	}
	if (!needle.part || !text.startsWith(needle.text.slice(0, needle.part), at))
		return 0;
	let length = needle.part;
	while (text[at + length] === needle.text[length]) length++;
	return length;
}

/** Where any of the needles stands in `text`, replaced. */
function finder(
	needles: Iterable<Needle>,
	names: ReadonlySet<string>,
): (text: string) => string {
	/** Whether what is found is, or lies in, a name: one of the files themselves, or a word that is a secret inside one in capitals. */
	const isPartOfName = (
		text: string,
		from: number,
		to: number,
		word: boolean,
	): boolean => {
		if (/[^\w.-]/.test(text.slice(from, Math.min(to, from + 90)))) return false;
		const before = /\w*$/.exec(text.slice(Math.max(0, from - 90), from))?.[0];
		const behind = /^\w*/.exec(text.slice(to, to + 90))?.[0];
		const name = `${before}${text.slice(from, to)}${behind}`;
		return (
			names.has(name) || (word && name.length > to - from && isConstant(name))
		);
	};
	const heads = new Map<string, Needle[]>();
	/** One bit for each pair of first signs that starts a needle: most places of a text end here. */
	const pairs = new Uint8Array(1 << 16);
	const pair = (a: number, b: number) => ((a << 8) ^ b) & 0xffff;
	for (const needle of needles) {
		if (needle.text.length < HEAD) continue;
		pairs[pair(needle.text.charCodeAt(0), needle.text.charCodeAt(1))] = 1;
		const head = needle.text.slice(0, HEAD);
		const list = heads.get(head);
		if (list) list.push(needle);
		else heads.set(head, [needle]);
	}
	return (text) => {
		let out = "";
		/** Up to where the text is copied, and up to where the last needle found reaches. */
		let copied = 0;
		let reach = 0;
		const last = text.length - HEAD;
		let first = text.charCodeAt(0);
		for (let i = 0; i <= last; i++) {
			const second = text.charCodeAt(i + 1);
			const bit = pairs[pair(first, second)];
			first = second;
			if (!bit) continue;
			const list = heads.get(text.slice(i, i + HEAD));
			if (!list) continue;
			let length = 0;
			let word = true;
			for (const needle of list) {
				const found = taken(text, i, needle);
				if (found > 0 && !needle.alone) word = false;
				length = Math.max(length, found);
			}
			if (length === 0 || isPartOfName(text, i, i + length, word)) continue;
			if (i >= reach) {
				out += text.slice(copied, i) + MARK;
				copied = i + length;
			} else copied = Math.max(copied, i + length);
			reach = copied;
		}
		return copied === 0 ? text : out + text.slice(copied);
	};
}

/** What a program puts before a line of another: a container's name, a time, a mark of its own. */
const BEFORE =
	/^(?:[\w.-]{1,80}[ \t]+\|[ \t]?|\[?\d{4}-\d\d-\d\d[T ][\d:.,]{5,20}(?:Z|[+-]\d\d:?\d\d)?\]?[ \t]+|\[[\w .:-]{1,40}\][ \t]+|\+{1,3}[ \t]+)+/;

/** The ways one piece of a line may have been dressed up: a diff's mark, a number, a path, quotes and escaping. */
function plain(segment: string): string[] {
	const trimmed = segment.trim();
	const out = [trimmed];
	const inner = trimmed.replace(BEFORE, "");
	if (inner !== trimmed) out.push(inner);
	const unmarked = trimmed.replace(/^[+\->][ \t]*/, "");
	out.push(unmarked);
	for (const text of [...out]) {
		out.push(text.replace(/^\d{1,9}[ \t]+/, ""));
		out.push(text.replace(/^(?:[^\s:="']{1,300}:)?\d{1,9}[:-][ \t]*/, ""));
		out.push(text.replace(/^[^\s:="']{1,300}:[ \t]*/, ""));
	}
	for (const text of [...out]) {
		if (text.includes("\\") || text.startsWith('"'))
			out.push(
				text
					.replace(/^"|",?$/g, "")
					.replace(/\\t/g, "\t")
					.replace(/\\(["\\/$`'! ])/g, "$1")
					.trim(),
			);
	}
	return out;
}

/** What ends a line: a new line, or one written as JSON writes it. */
const BREAK = /(\r?\n|\\r\\n|\\n)/;

/**
 * Cuts what `files` hold: every line of theirs that appears whole, and every value of theirs that can be a secret wherever it
 * stands, also in base64 and as an address writes it. `names` are the project's own, which are no secret.
 */
export function valueCutter(
	files: readonly (string | SecretText)[],
	names: readonly string[],
): (text: string) => string {
	const own = new Set(names.map((name) => name.toLowerCase()));
	const lines = new Set<string>();
	const needles = new Map<string, Needle>();
	const known = new Set<string>();
	const secrets = new Set<string>();
	const add = (value: string) => {
		const alone = piecesOf(value).length === 1 && isWord(value);
		// (`name=value` as one word: a part of it is one of the value)
		const part =
			value.length >= PART_OF && !/\s|:\/\//.test(value) && isToken(value)
				? PART + (ASSIGNED.exec(value)?.[0].length ?? 0)
				: 0;
		for (const text of written(value)) {
			const have = needles.get(text);
			// what is cut everywhere by one name is cut everywhere
			needles.set(text, {
				text,
				alone: alone && (have?.alone ?? true),
				part:
					part && have?.part
						? Math.min(part, have.part)
						: part || (have?.part ?? 0),
			});
		}
	};
	for (const file of files) {
		const given = typeof file === "string" ? { text: file } : file;
		const settings = given.settings === true;
		for (const name of namesIn(given.text)) known.add(name);
		for (const found of read(given))
			if ("value" in found) {
				for (const one of [found, ...meant(found)]) {
					const value = one.value.trim();
					// what is written with its name is known by its value, which was found by itself
					if (isAssigned({ ...one, value })) continue;
					if (!counts({ ...one, value }, own, settings)) continue;
					add(value);
					if (one.own) secrets.add(value);
				}
			} else {
				const { line = "" } = found;
				if (settings || line.length < LONG || !/[A-Za-z0-9]/.test(line))
					continue;
				lines.add(line);
				lines.add(line.replace(/^export[ \t]+/, ""));
			}
	}
	if (lines.size === 0 && needles.size === 0) return (text) => text;
	// a value that is a name of the files (`key: DB_PASSWORD`) tells nothing
	for (const name of known)
		if (secrets.has(name)) known.delete(name);
		else if (isConstant(name)) needles.delete(name);
	const values = finder(needles.values(), known);
	return (text) => {
		const parts = text.split(BREAK);
		let changed = false;
		for (let i = 0; i < parts.length; i += 2) {
			const part = parts[i] as string;
			if (part.length < LONG || part.length > 20_000) continue;
			if (plain(part).some((form) => lines.has(form))) {
				parts[i] = MARK;
				changed = true;
			}
		}
		return values(changed ? parts.join("") : text);
	};
}

// ------------------------------------------------------------------------------------------------------- the net for capitals

/** Words that programs print in capitals before a sentence. */
const LEVELS = new Set(
	"ERROR ERR WARN WARNING INFO DEBUG TRACE FATAL NOTE TODO FIXME HINT FAIL PASS OK URL HTTP HTTPS".split(
		" ",
	),
);

/**
 * `NAME=value` or `NAME: value` with the name in capitals, also behind a diff's mark or a search's path. Each part starts with
 * what the one before cannot take.
 */
const CAPITALS =
	/^([ \t]{0,40}(?:[+\->][ \t]{0,4})?(?:[^\s:="']{1,200}:)?(?:\d{1,9}[:-][ \t]{0,4})?(?:-[ \t]{1,4})?(?:(?:export|declare -x|ENV|ARG|env|set)[ \t]{1,4}|Environment=|\$env:)?["']?)([A-Z][A-Z0-9_]{0,80})(["']?[ \t]{0,4}[=:][ \t]{0,4})(.*)$/;
/** The same with an underscore in the name, anywhere in a line, up to the next space. */
const WITHIN =
	/(^|[\s"'`([,;=])([A-Z][A-Z0-9]*_[A-Z0-9_]{1,80})(=)("[^"]*"?|'[^']*'?|[^\s"'`,;)\]]+)/g;
/** `| NAME | value |` */
const CELL =
	/(\|[ \t]*[A-Z][A-Z0-9]*_[A-Z0-9_]{1,80}[ \t]*\|[ \t]*)([^|\s][^|]*?)([ \t]*\|)/g;

function blank(line: string): string {
	const found = CAPITALS.exec(line);
	if (!found) return line;
	const [, before, name = "", between = "", value = ""] = found;
	const rest = value.trim();
	if (rest === "" || /^["']{2}[,;]?$/.test(rest)) return line;
	if (rest.startsWith("[secret removed")) return line;
	if (between.includes(":")) {
		if (name.length < 2 || LEVELS.has(name)) return line;
		// a sentence behind a word in capitals is not a setting
		if (!name.includes("_") && !/^(?:"[^"]*"|\S+)[,;]?$/.test(rest))
			return line;
		// `C:\tools`
		if (rest.startsWith("\\")) return line;
	} else if (rest.startsWith("=")) return line;
	return `${before}${name}${between}${BLANK}`;
}

/** One line, also behind what a program puts before it. */
function blanked(line: string): string {
	if (!/[A-Z]/.test(line)) return line;
	const before = BEFORE.exec(line)?.[0] ?? "";
	const rest = blank(line.slice(before.length));
	if (rest.length > 20_000) return before + rest;
	return (
		before +
		rest
			.replace(WITHIN, (whole, a: string, name: string, sign, value: string) =>
				value.includes("[secret") || value.startsWith("=")
					? whole
					: `${a}${name}${sign}${BLANK}`,
			)
			.replace(CELL, (whole, a: string, value: string, b: string) =>
				value.startsWith("[secret") || /^:?-+:?$/.test(value)
					? whole
					: `${a}${BLANK}${b}`,
			)
	);
}

/** How many lines a value in quotes is followed over. */
const LINES_MAX = 40;

/** The net for what a command printed: a name in capitals keeps its name and loses its value. */
export function blankAssignments(text: string): string {
	const parts = text.split(BREAK);
	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i] as string;
		const out = blanked(line);
		if (out === line) continue;
		parts[i] = out;
		// `NAME="first line`, and the rest of it below
		const open = /[A-Z0-9_]=(["'])((?:(?!\1).)*)$/.exec(line)?.[1];
		if (open === undefined) continue;
		const stop = Math.min(parts.length, i + 2 * LINES_MAX);
		for (let n = i + 2; n < stop; n += 2)
			if ((parts[n] as string).includes(open)) {
				for (let k = i + 1; k <= n; k++) parts[k] = "";
				i = n;
				break;
			}
	}
	return parts.join("");
}
