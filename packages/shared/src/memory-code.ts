// A small program given on a command line (`python3 -c`, `node -e`, a heredoc fed to one of them), read by a list of what is known
// to be harmless: every name in it is one of these or made in the program itself, and a file is opened only by its name written
// out, right where it is opened. Anything else gives null, and the command then counts as not understood.
//
// This file is copied as it is into the Claude Code mod; it imports nothing.

const LENGTH_MAX = 20_000;

const set = (words: string) => new Set(words.split(/\s+/).filter(Boolean));

interface Token {
	is: "name" | "string" | "number" | "sign";
	text: string;
}

const NAME = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
const NUMBER = /\d[\w.]*/y;

// ------------------------------------------------------------------------------------------------------------------- Python

const PY_WORDS = set(
	"and as assert break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield async await",
);
/** What Python has without an import. No `open` (its name has to stand there), no `eval`, `exec`, `getattr`, `globals`, … */
const PY_NAMES = set(
	"abs all any ascii bin bool bytearray bytes callable chr complex dict divmod enumerate filter float format frozenset hash hex id int isinstance issubclass iter len list map max min next object oct ord pow print range repr reversed round set slice sorted str sum tuple type zip self Exception ValueError KeyError TypeError IndexError RuntimeError StopIteration ZeroDivisionError AssertionError FileNotFoundError OSError",
);
const PY_MODULES = set(
	"sys json re math cmath datetime time calendar collections itertools functools string random statistics textwrap decimal fractions operator csv typing dataclasses enum uuid hashlib base64 binascii html pprint difflib heapq bisect copy unicodedata struct zlib urllib.parse",
);
/** What may stand behind a dot. */
const PY_PARTS = set(
	`append extend insert remove pop clear index count sort reverse copy add discard update union intersection difference
	keys values items get setdefault fromkeys split rsplit splitlines partition rpartition strip lstrip rstrip join replace find rfind
	startswith endswith lower upper title capitalize casefold swapcase isdigit isalpha isalnum isspace isupper islower isnumeric zfill
	ljust rjust center format encode decode translate maketrans expandtabs hex
	read readline readlines write writelines flush close buffer seek
	stdin stdout stderr argv version version_info major minor micro platform maxsize exit byteorder implementation name
	load loads dump dumps JSONDecodeError
	match search fullmatch findall finditer sub subn compile escape group groups groupdict start end span
	IGNORECASE MULTILINE DOTALL VERBOSE I M S X
	sqrt floor ceil log log2 log10 exp sin cos tan pi e inf nan isnan isinf isclose gcd lcm factorial comb perm prod fsum hypot
	datetime date time timedelta timezone now utcnow today fromtimestamp fromisoformat strptime strftime isoformat timestamp utc
	total_seconds days seconds microseconds year month day hour minute second weekday isoweekday perf_counter monotonic sleep
	Counter defaultdict OrderedDict namedtuple deque most_common elements appendleft popleft rotate
	chain product permutations combinations groupby accumulate islice zip_longest cycle repeat starmap takewhile dropwhile count
	from_iterable reduce partial lru_cache cache wraps itemgetter attrgetter
	choice choices randint random shuffle sample uniform seed mean median mode stdev variance pstdev
	dedent indent fill wrap shorten ascii_letters ascii_lowercase ascii_uppercase digits punctuation
	Decimal Fraction quantize reader DictReader writer DictWriter writerow writerows writeheader fieldnames
	List Dict Set Tuple Optional Any Union Callable Iterable dataclass field asdict astuple Enum auto value
	uuid4 uuid1 UUID md5 sha1 sha256 sha512 blake2b digest hexdigest
	b64encode b64decode urlsafe_b64encode urlsafe_b64decode hexlify unhexlify unescape
	pprint pformat unified_diff ndiff SequenceMatcher ratio get_close_matches heappush heappop heapify nlargest nsmallest
	bisect_left bisect_right insort deepcopy normalize category pack unpack compress decompress crc32
	urlparse urlsplit urlunparse parse_qs parse_qsl urlencode quote unquote quote_plus netloc path query scheme hostname port params
	fragment msg args strerror errno lineno real imag numerator denominator`,
);

// --------------------------------------------------------------------------------------------------------------- JavaScript

const JS_WORDS = set(
	"async await break case catch class const continue default delete do else export extends false finally for from function if in instanceof let new null of return static switch this throw true try typeof undefined var void while yield get set",
);
const JS_NAMES = set(
	"console JSON Object Array Math Number String Boolean Date Map Set WeakMap WeakSet Symbol BigInt RegExp Promise Error TypeError RangeError SyntaxError parseInt parseFloat isNaN isFinite NaN Infinity Intl encodeURIComponent decodeURIComponent encodeURI decodeURI structuredClone setTimeout clearTimeout setImmediate queueMicrotask TextEncoder TextDecoder URL URLSearchParams Buffer performance atob btoa",
);
const JS_MODULES = set("path url util assert querystring string_decoder");
const JS_PARTS = set(
	`log error warn info debug table dir group groupEnd time timeEnd
	parse stringify keys values entries assign freeze fromEntries is hasOwn create isArray from of
	length push pop shift unshift slice splice concat join reverse sort map filter reduce reduceRight forEach some every find findIndex
	findLast findLastIndex includes indexOf lastIndexOf flat flatMap fill at with toSorted toReversed toSpliced copyWithin
	split trim trimStart trimEnd toLowerCase toUpperCase toLocaleLowerCase toLocaleUpperCase toLocaleString replace replaceAll match
	matchAll search startsWith endsWith padStart padEnd repeat charAt charCodeAt codePointAt fromCharCode fromCodePoint substring substr
	normalize localeCompare test exec source flags lastIndex index groups input raw
	get set has delete clear add size next done value return throw then catch finally all allSettled race any resolve reject
	now getTime toISOString toJSON toString valueOf toFixed toPrecision getFullYear getMonth getDate getDay getHours getMinutes getSeconds
	UTC toLocaleDateString toLocaleTimeString format formatToParts DateTimeFormat NumberFormat
	floor ceil round abs min max sqrt pow random trunc sign log2 log10 exp sin cos tan PI E hypot cbrt
	isInteger isSafeInteger isNaN isFinite parseFloat parseInt MAX_SAFE_INTEGER MIN_SAFE_INTEGER EPSILON MAX_VALUE MIN_VALUE
	message name stack cause code version versions node v8 argv exit exitCode platform arch stdin stdout stderr write on once end
	setEncoding uptime memoryUsage hrtime heapUsed rss data
	basename dirname extname relative sep inspect deepEqual deepStrictEqual equal strictEqual ok
	href host hostname port pathname protocol searchParams hash origin append getAll
	byteLength buffer encode decode subarray toUpperCase scripts dependencies devDependencies exports`,
);
/** Words after which a value begins. */
const JS_BEFORE = set(
	"return typeof case in of do else void delete throw new instanceof await yield default",
);
/** `fs.readFileSync("name")`: only with the name written out. */
const JS_FILES = set(
	"readFileSync existsSync writeFileSync appendFileSync statSync mkdirSync unlinkSync",
);
/** Of these only what is behind a dot, and only from this list. */
const JS_PROCESS = set(
	"version versions argv exit exitCode platform arch stdin stdout stderr uptime memoryUsage hrtime",
);
/** What Python and Node have without an import and is not in the lists above. */
const BROUGHT = set(
	`breakpoint compile delattr dir eval exec getattr globals hasattr help input locals memoryview open setattr super vars
	global globalThis fetch process module exports require navigator crypto localStorage sessionStorage Worker WebSocket EventSource
	Function Reflect Proxy WebAssembly async_hooks child_process cluster dgram dns domain http http2 https inspector net os
	readline repl sqlite stream tls trace_events tty v8 vm worker_threads zlib`,
);
/** Ways to what the program did not name itself. */
const FORBIDDEN = set("constructor __proto__ prototype eval Function");

// ------------------------------------------------------------------------------------------------------------------- tokens

class Unread extends Error {}
const fail: () => never = () => {
	throw new Unread();
};

/** A string's own text, where nothing in it is written in numbers. */
function plain(inner: string): string {
	if (/\\[xuUN0-7]/.test(inner)) fail();
	return inner.replace(/\\([\s\S])/g, (_, sign: string) =>
		sign === "n" ? "\n" : sign === "t" ? "\t" : sign === "\n" ? "" : sign,
	);
}

/** Up to the bracket that closes the one before `from`; strings inside it are passed over, notes are not read. */
function closing(code: string, from: number, python: boolean): number {
	let depth = 1;
	for (let i = from; i < code.length; i++) {
		const char = code[i] as string;
		if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return i;
		else if (char === '"' || char === "'") {
			i = code.indexOf(char, i + 1);
			if (i < 0) fail();
		} else if (char === "`" || char === "\\") fail();
		else if (
			python
				? char === "#" && code.includes("\n", i)
				: /^\/[/*]/.test(code.slice(i, i + 2))
		)
			fail();
	}
	fail();
}

function tokensOf(code: string, python: boolean, depth = 0): Token[] {
	// (other signs that end a line, and with it a note)
	if (depth > 4 || /\r(?!\n)|[\u2028\u2029]/.test(code)) fail();
	const out: Token[] = [];
	let i = 0;
	while (i < code.length) {
		const char = code[i] as string;
		if (/\s/.test(char)) {
			if (char === "\n") out.push({ is: "sign", text: "\n" });
			i++;
			continue;
		}
		if (python ? char === "#" : code.startsWith("//", i)) {
			const stop = code.indexOf("\n", i);
			i = stop < 0 ? code.length : stop;
			continue;
		}
		if (!python && code.startsWith("/*", i)) {
			const stop = code.indexOf("*/", i + 2);
			if (stop < 0) fail();
			i = stop + 2;
			continue;
		}
		const prefix = python
			? (/^[rbfuRBFU]{0,2}(?=["'])/.exec(code.slice(i, i + 3))?.[0] ?? null)
			: null;
		const quote = code[i + (prefix?.length ?? 0)] as string;
		if (quote === '"' || quote === "'" || (!python && quote === "`")) {
			// a kind of string that is not known: `t"…"`
			if (python && (prefix === null || /\w/.test(code[i - 1] ?? ""))) fail();
			i += prefix?.length ?? 0;
			const three = python && code.startsWith(quote.repeat(3), i);
			const end = three ? quote.repeat(3) : quote;
			let stop = i + end.length;
			while (stop < code.length && !code.startsWith(end, stop)) {
				if (code[stop] === "\\") stop++;
				else if (quote === "`" && code.startsWith("${", stop))
					stop = closing(code, stop + 2, python);
				// no string goes on in the next line like this
				else if (code[stop] === "\n" && end.length === 1 && quote !== "`")
					fail();
				stop++;
			}
			if (stop >= code.length) fail();
			const inner = code.slice(i + end.length, stop);
			i = stop + end.length;
			if (quote === "`" || /f/i.test(prefix ?? "")) {
				// what stands in brackets is code; a text with code in it names no file
				let filled = false;
				for (let at = 0; at < inner.length; at++) {
					if (inner[at] === "\\") {
						// (Python writes the sign and fills in what follows)
						if (python && inner[at + 1] === "{") fail();
						at++;
						continue;
					}
					if (python && inner.startsWith("{{", at)) {
						at++;
						continue;
					}
					if (python ? inner[at] !== "{" : !inner.startsWith("${", at))
						continue;
					const from = at + (python ? 1 : 2);
					const close = closing(inner, from, python);
					const written = python
						? inner
								.slice(from, close)
								.replace(/(?:![rsa])?(?::[^{}'"()[\]]*)?$/, "")
						: inner.slice(from, close);
					filled = true;
					out.push({ is: "sign", text: "(" });
					out.push(...tokensOf(written, python, depth + 1));
					out.push({ is: "sign", text: ")" });
					at = close;
				}
				if (!filled) out.push({ is: "string", text: plain(inner) });
			} else
				out.push({
					is: "string",
					text: /r/i.test(prefix ?? "") ? inner : plain(inner),
				});
			continue;
		}
		if (!python && char === "/") {
			// a pattern, where no value stands before it
			const last = out.findLast((t) => t.text !== "\n");
			const value =
				last !== undefined &&
				(last.is === "string" ||
					last.is === "number" ||
					(last.is === "name" && !JS_BEFORE.has(last.text)) ||
					last.text === ")" ||
					last.text === "}" ||
					last.text === "]");
			// `if (a) /x/`, `{} /x/` and `a++ / 2 / 1` look like the other one: read only where no second sign follows
			const line = code.slice(i + 1).split("\n", 1)[0] as string;
			if (/^[)}+-]$/.test(last?.text ?? "") && line.includes("/")) fail();
			if (!value) {
				const pattern =
					/^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/.exec(
						code.slice(i),
					);
				if (!pattern) fail();
				out.push({ is: "number", text: "0" });
				i += pattern[0].length;
				continue;
			}
		}
		NUMBER.lastIndex = i;
		const number = NUMBER.exec(code)?.[0];
		if (number !== undefined) {
			// `1..constructor`, `1if x`: what is glued to it is no part of it
			if (
				!/^(?:0[xob][\da-f_]+n?|[\d_]*\.?[\d_]*(?:e\d*)?[jn]?)$/i.test(number)
			)
				fail();
			out.push({ is: "number", text: number });
			i += number.length;
			continue;
		}
		NAME.lastIndex = i;
		const name = NAME.exec(code)?.[0];
		if (name !== undefined) {
			out.push({ is: "name", text: name });
			i += name.length;
			continue;
		}
		if (code.startsWith("...", i)) {
			out.push({ is: "sign", text: "..." });
			i += 3;
			continue;
		}
		if (!python && code.startsWith("?.", i)) {
			out.push({ is: "sign", text: "." });
			i += 2;
			continue;
		}
		if (python && char === "\\" && code[i + 1] === "\n") {
			i += 2;
			continue;
		}
		if (!/[()[\]{}.,:;=+\-*/%<>!&|^~?@]/.test(char)) fail();
		// `==`, `=>` and the like are told from `=`
		const two = code.slice(i, i + 2);
		const sign = /^(?:==|=>|:=|!=|<=|>=)$/.test(two) ? two : char;
		out.push({ is: "sign", text: sign });
		i += sign.length;
	}
	return out;
}

// --------------------------------------------------------------------------------------------------------------------- rules

/** A file's name written out as the first thing in the brackets at `at`. */
function fileAt(tokens: Token[], at: number): string | null {
	const [open, name, after] = [tokens[at], tokens[at + 1], tokens[at + 2]];
	if (open?.text !== "(") return null;
	// `readFileSync(0)`: what is fed in
	if (name?.is === "number" && name.text === "0" && after?.is === "sign")
		return "";
	return name?.is === "string" && (after?.text === ")" || after?.text === ",")
		? name.text
		: null;
}

/** The names a program makes itself. */
function madeIn(tokens: Token[], python: boolean): Set<string> {
	const made = new Set<string>();
	for (const [i, token] of tokens.entries()) {
		if (token.is !== "name") continue;
		const before = tokens[i - 1]?.text ?? "";
		if (before === ".") continue;
		const after = tokens[i + 1]?.text ?? "";
		if (
			after === "=" ||
			after === ":=" ||
			after === "=>" ||
			["as", "def", "class", "const", "let", "var", "function"].includes(before)
		)
			made.add(token.text);
		// `for a, b in`, `lambda a, b:`, `def f(a, b)`, `const {a, b} =`
		if (
			(python
				? ["for", "lambda", "def"]
				: ["const", "let", "var", "function"]
			).includes(token.text)
		)
			for (let n = i + 1; n < Math.min(tokens.length, i + 60); n++) {
				const next = tokens[n] as Token;
				if (/^(?:in|of|=|:|=>)$/.test(next.text)) break;
				if (token.text === "function" && next.text === ")") break;
				// `let x; other()`
				if (
					/^(?:const|let|var)$/.test(token.text) &&
					/^[;\n(]$/.test(next.text)
				)
					break;
				if (next.is === "name" && tokens[n - 1]?.text !== ".")
					made.add(next.text);
			}
	}
	// lists of names before `=` and `=>`: `a, b = …`, `(a, b) =>`, `[a, b] = …`
	for (const [i, token] of tokens.entries()) {
		if (token.text !== "=" && token.text !== "=>") continue;
		let n = i - 1;
		const close = /^[)}\]]$/.test(tokens[n]?.text ?? "");
		if (close) n--;
		const names: string[] = [];
		for (; n >= 0; n--) {
			const at = tokens[n] as Token;
			if (at.is === "name" && tokens[n - 1]?.text !== ".") names.push(at.text);
			// (a value given to one of several: `(a, b = 2) =>`)
			else if (at.text !== "," && !(close && /^(?:=|\d+)$/.test(at.text)))
				break;
		}
		// in brackets it is a list where nothing is called or looked up with them; without, where a line begins
		const before = tokens[close ? n - 1 : n];
		const list = close
			? before === undefined ||
				(before.is === "sign" && !/^[)\]]$/.test(before.text)) ||
				/^(?:const|let|var|async|return|default)$/.test(before.text)
			: python && (before === undefined || /^[\n;:]$/.test(before.text));
		if (list) for (const name of names) made.add(name);
	}
	// what the language brings along is not taken for the program's own, whatever stands before a `=`
	for (const name of made) if (BROUGHT.has(name)) fail();
	return made;
}

function python(tokens: Token[]): string[] {
	const files: string[] = [];
	const made = madeIn(tokens, true);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] as Token;
		if (token.text === "@") fail();
		// `"{0.modules}".format(sys)` reaches into what it is given
		if (token.is === "string" && /\{\w*[.[]/.test(token.text)) fail();
		if (token.is !== "name") continue;
		const { text } = token;
		if (text.startsWith("__") || FORBIDDEN.has(text)) fail();
		const before = tokens[i - 1]?.text;
		if (before === ".") {
			if (!PY_PARTS.has(text)) fail();
			// `sys.modules` is not in the list; `sys.path` is where Python looks for its modules
			if (text === "path" && tokens[i - 2]?.text === "sys") fail();
			continue;
		}
		if (text === "import" || text === "from") {
			let n = i + 1;
			for (;;) {
				let module = "";
				while (
					tokens[n]?.is === "name" ||
					(module !== "" && tokens[n]?.text === ".")
				) {
					if (tokens[n]?.text === "import" || tokens[n]?.text === "as") break;
					module += tokens[n++]?.text;
				}
				if (!PY_MODULES.has(module)) fail();
				if (tokens[n]?.text === "as") n += 2;
				if (text === "from" || tokens[n]?.text !== ",") break;
				n++;
			}
			if (text === "from") {
				if (tokens[n]?.text !== "import") fail();
				for (n++; tokens[n] && !/^[\n;]$/.test(tokens[n]?.text ?? ""); n++) {
					const name = tokens[n] as Token;
					if (name.text === "as") n++;
					else if (name.is === "name" && !PY_PARTS.has(name.text)) fail();
					else if (name.is !== "name" && !/^[(),]$/.test(name.text)) fail();
					if (name.is === "name") made.add(name.text);
				}
			} else
				for (let m = i + 1; m < n; m++) {
					const name = tokens[m] as Token;
					if (name.is === "name") made.add(name.text);
				}
			i = n - 1;
			continue;
		}
		if (text === "open") {
			const file = fileAt(tokens, i + 1);
			if (file === null) fail();
			else if (file !== "") files.push(file);
			continue;
		}
		if (!PY_WORDS.has(text) && !PY_NAMES.has(text) && !made.has(text)) fail();
	}
	return files;
}

const FS = /^(?:node:)?fs$/;

function script(tokens: Token[]): string[] {
	const files: string[] = [];
	const made = madeIn(tokens, false);
	for (const token of tokens)
		if (token.is === "string" && FORBIDDEN.has(token.text)) fail();
	/** Whether the names between `{` and `}` before `at` are ones that need a file's name behind them. */
	const taken = (at: number): boolean => {
		if (tokens[at]?.text !== "}") return tokens[at]?.text === "fs";
		for (let n = at - 1; n >= 0; n--) {
			const { text, is } = tokens[n] as Token;
			if (text === "{") return true;
			if (is === "name" ? !JS_FILES.has(text) : text !== ",") return false;
		}
		return false;
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] as Token;
		if (token.is !== "name") continue;
		const { text } = token;
		if (FORBIDDEN.has(text)) fail();
		const before = tokens[i - 1]?.text;
		const after = tokens[i + 1]?.text;
		if (JS_FILES.has(text)) {
			// named in `const { readFileSync } = require("fs")`
			if (after === "," || after === "}") {
				let end = i;
				while (
					JS_FILES.has(tokens[end]?.text ?? "") ||
					tokens[end]?.text === ","
				)
					end++;
				if (!/^(?:=|from)$/.test(tokens[end + 1]?.text ?? "") || !taken(end))
					fail();
				continue;
			}
			const file = fileAt(tokens, i + 1);
			if (file === null) fail();
			else if (file !== "") files.push(file);
			continue;
		}
		if (before === ".") {
			if (!JS_PARTS.has(text) && !made.has(text)) fail();
			continue;
		}
		if (text === "import") {
			// `import fs from "fs"`, `import { readFileSync } from "node:fs"`
			let n = i + 1;
			while (tokens[n] && tokens[n]?.is !== "string" && n < i + 40) n++;
			const module = tokens[n]?.text ?? "";
			if (tokens[n - 1]?.text !== "from") fail();
			if (FS.test(module)) {
				if (!taken(n - 2)) fail();
			} else if (JS_MODULES.has(module.replace(/^node:/, ""))) {
				for (let m = i + 1; m < n - 1; m++) {
					const name = tokens[m] as Token;
					if (name.is === "name") made.add(name.text);
				}
			} else fail();
			i = n;
			continue;
		}
		if (text === "require") {
			const module = fileAt(tokens, i + 1);
			if (!module) fail();
			if (FS.test(module)) {
				const direct = tokens[i + 4]?.text === ".";
				if (!direct && !(before === "=" && taken(i - 2))) fail();
			} else if (/^\.{1,2}\//.test(module)) files.push(module);
			else if (!JS_MODULES.has(module.replace(/^node:/, ""))) fail();
			continue;
		}
		if (text === "fs") {
			// made from `require("fs")`, and used with a function that names its file
			const use = after === "." && JS_FILES.has(tokens[i + 2]?.text ?? "");
			const given = after === "=" && tokens[i + 2]?.text === "require";
			if (!use && !given) fail();
			continue;
		}
		if (text === "process") {
			if (after !== "." || !JS_PROCESS.has(tokens[i + 2]?.text ?? "")) fail();
			continue;
		}
		// the name of a field: `{ name: … }`
		if (after === ":" && (before === "{" || before === ",")) continue;
		if (!JS_WORDS.has(text) && !JS_NAMES.has(text) && !made.has(text)) fail();
	}
	return files;
}

/** The files a small program names, or null where not all of it is known to be harmless. */
export function readCode(
	language: "python" | "node",
	code: string,
): string[] | null {
	if (code.length > LENGTH_MAX) return null;
	try {
		const tokens = tokensOf(code, language === "python");
		return language === "python" ? python(tokens) : script(tokens);
	} catch (error) {
		if (error instanceof Unread || error instanceof RangeError) return null;
		throw error;
	}
}
