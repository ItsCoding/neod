#!/usr/bin/env node
// Publish export: writes a clean copy of the tracked tree into an empty directory, without the private material.
//
//   node scripts/publish-export.mjs <empty target dir>   export; exit 0 and <target>-EXPORT-MANIFEST.txt next to it, or exit 1
//   node scripts/publish-export.mjs --check              dry run: select, scan, report; writes nothing, needs no target
//
// What it does: takes `git ls-files` (the index; the tree must be clean, so that is HEAD), drops every path that matches
// publish/deny.txt (deny is final), keeps what publish/allow.txt allows, copies the files with their modes, then scans the
// copy for leaks (generic patterns below plus publish/personal-patterns.local.txt when present). Any hit fails closed: the
// copy is removed again and the hits are printed as file:line with the matched text masked.
//
// What it never does: run a git write command, `git init`, push, call `gh`, or touch the network. The owner runs
// `git init` in the target at publish time. Details: publish/README.md.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Public IPv4 addresses that may stand in the tree: public resolvers, well-known service addresses that tests use as
 * "somebody else's address", placeholder values and the edges just outside private ranges that a range check needs. Every
 * entry is a decision of a review; an address that is not here, not private, not reserved and not in the documentation ranges
 * fails the export (pattern 7).
 */
export const ALLOWED_PUBLIC_IPV4 = [
	// public DNS resolvers
	"1.1.1.1/32",
	"1.0.0.1/32",
	"8.8.8.8/32",
	"8.8.4.4/32",
	"9.9.9.9/32",
	// well-known service addresses used as "an address of somebody else" (single addresses, never a provider's range: a rented
	// server of the owner would hide in a range)
	"93.184.216.34/32", // example.com
	"168.63.129.16/32", // the Azure virtual public address
	"140.82.0.0/32",
	"140.82.112.0/32",
	"140.82.121.3/32",
	"140.82.121.4/32",
	"140.82.121.5/32",
	"140.82.121.6/32",
	"185.199.108.0/32",
	"185.199.108.133/32",
	"185.199.108.153/32",
	"151.101.0.0/32",
	"151.101.1.69/32",
	"151.101.1.140/32",
	"104.16.0.0/32",
	"104.18.0.0/32",
	"104.18.1.1/32",
	"104.18.20.10/32",
	"104.20.26.136/32",
	"172.64.0.0/32",
	"172.66.157.237/32",
	"17.253.144.0/32",
	"17.253.144.10/32",
	"17.253.144.100/32",
	"3.120.0.0/32",
	"3.120.0.9/32",
	"78.46.0.0/32",
	"78.46.10.20/32",
	"81.2.69.0/32",
	"81.2.69.142/32",
	"8.8.8.0/32",
	"8.8.8.10/32",
	// placeholders: sequences and repeated digits
	"1.2.3.0/32",
	"1.2.3.1/32",
	"1.2.3.4/32",
	"1.2.3.5/32",
	"5.6.7.8/32",
	"2.2.2.2/32",
	"3.3.3.3/32",
	"4.4.4.4/32",
	"5.5.5.5/32",
	"6.6.6.6/32",
	"7.7.7.7/32",
	// just outside a private or reserved range (range checks need both sides of every edge)
	"9.255.255.255/32",
	"11.0.0.1/32",
	"100.63.255.255/32",
	"100.128.0.0/32",
	"100.128.0.1/32",
	"172.0.0.0/32",
	"172.15.0.0/32",
	"172.15.0.1/32",
	"172.15.255.255/32",
	"172.32.0.0/32",
	"172.32.0.1/32",
	"192.167.1.1/32",
	"192.169.0.0/32",
	"192.169.0.1/32",
	"192.169.1.1/32",
	"203.0.0.0/32",
	"203.0.1.1/32",
	"203.0.4.231/32",
	"203.0.9.9/32",
	"130.0.0.0/32",
];

/** The four octets of a dotted quad as numbers, or null when it is not one (leading zeros and values above 255 are not). */
function octets(parts) {
	if (
		parts.some((x) => (x.length > 1 && x.startsWith("0")) || Number(x) > 255)
	) {
		return null;
	}
	return parts.map(Number);
}

const ipv4Int = (o) => ((o[0] * 256 + o[1]) * 256 + o[2]) * 256 + o[3];

/** Parses `a.b.c.d/len` into [first, last] as integers. */
function cidrRange(cidr) {
	const [addr = "", len = "32"] = cidr.split("/");
	const o = octets(addr.split("."));
	if (!o) throw new Error(`not an IPv4 range: ${cidr}`);
	const size = 2 ** (32 - Number(len));
	const first = Math.floor(ipv4Int(o) / size) * size;
	return [first, first + size - 1];
}

/** Ranges that are not public: private, loopback, link-local, shared (CGNAT, Tailscale), documentation, benchmarking, multicast, reserved. */
const NON_PUBLIC = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/3",
].map(cidrRange);
const ALLOWED = ALLOWED_PUBLIC_IPV4.map(cidrRange);
const inAny = (ranges, n) => ranges.some(([a, b]) => n >= a && n <= b);

/**
 * Text right before an address that makes it a version number or a range, not an address: a product name and a slash
 * (`Chrome/130.0.0.0`), the word `version`, `^`, `~` and the comparison signs (`>=`, `<=`, `==`). Nothing else: an address
 * after `=`, `>`, `:`, `@`, `-` or `_` (`ip=A`, `<td>A`, `-> A`, `- A`, `root@A`, `postgres://u:p@A`) is an address. A letter
 * right before the digits (`v1.2.3.4`) never starts an address, see the look-behind below.
 */
const VERSION_BEFORE =
	/(?:\b[A-Z][A-Za-z]*\/|\b[Vv]ers?(?:ion)?[\s:=]+|\^|~|[<>=!]=)\s*$/;

/** A `name@1.2.3.4` in a file of package names and versions (a lock file or package.json) is a version, anywhere else it is a login at an address. */
const PACKAGE_FILE =
	/(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|[\w.-]+\.lock|requirements[\w.-]*\.txt)$/;

/**
 * The public IPv4 rule: an object with the `test(text, file)` of a regular expression. A dotted quad that is public (not
 * private, not reserved, not documentation), not on the reviewed allowlist and not a version number. The shapes that a
 * capture or a log has are all found: after `=`, `>`, `@`, `-`, `_` or `:`, in front of `_old`, with dashes instead of dots
 * (`203-0-113-9.example.net`) and as four numbers in brackets (`ip: [203, 0, 113, 9]`). Not found, a documented limit: a quad written
 * as hexadecimal, as one integer or in base64. The matched text is never reported.
 */
export function publicIpv4Rule(allowed = ALLOWED) {
	const isPublic = (parts) => {
		const o = octets(parts);
		if (!o) return false;
		const n = ipv4Int(o);
		return !(inAny(NON_PUBLIC, n) || inAny(allowed, n));
	};
	return {
		source: "public IPv4 address",
		test(text, file = "") {
			const dotted =
				/(?<![0-9A-Za-z.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![0-9A-Za-z]|\.\d)/g;
			for (const m of text.matchAll(dotted)) {
				if (!isPublic([m[1], m[2], m[3], m[4]])) continue;
				const before = text.slice(Math.max(0, m.index - 40), m.index);
				if (VERSION_BEFORE.test(before)) continue;
				if (/[A-Za-z]@$/.test(before) && PACKAGE_FILE.test(file)) continue;
				return true;
			}
			const dashed =
				/(?<![0-9A-Za-z-])(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})(?![0-9A-Za-z]|-\d)/g;
			for (const m of text.matchAll(dashed)) {
				if (isPublic([m[1], m[2], m[3], m[4]])) return true;
			}
			// Four numbers in brackets are an address only where the line says so (`ip`, `addr`, `host`, `peer`, `remote`, `src`, `dst`):
			// test data is full of arrays like [2, 4, 6, 8].
			if (
				/(?<![A-Za-z])(?:ip|ipv4|addr|address|host|peer|remote|src|dst|server)s?(?![A-Za-z])/i.test(
					text,
				)
			) {
				const array =
					/\[\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\]/g;
				for (const m of text.matchAll(array)) {
					if (isPublic([m[1], m[2], m[3], m[4]])) return true;
				}
			}
			return false;
		},
	};
}

/**
 * IPv6 prefixes (whole groups) that may stand in the tree although they are global unicast addresses: the documentation
 * range, public resolvers and well-known services that tests use as "somebody else's address", and the 6to4 range a
 * server-side request filter has to refuse. Every entry is a decision of a review (pattern 8).
 */
export const ALLOWED_PUBLIC_IPV6 = [
	"2001:db8::/32", // documentation
	"2001:4860:4860::/48", // Google public DNS
	"2606:4700::/32", // Cloudflare
	"2620:fe::/48", // Quad9
	"2620:149::/32", // Apple
	"2002::/16", // 6to4 (a filter test)
];

/** The eight 16-bit groups of an IPv6 text, or null when the text is not an address. */
function ipv6Groups(text) {
	if (!/^[0-9a-f:]+$/i.test(text) || /:::/.test(text)) return null;
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const side = (s) => (s === "" ? [] : s.split(":"));
	const head = side(halves[0] ?? "");
	const tail = halves.length === 2 ? side(halves[1] ?? "") : [];
	const all = [...head, ...tail];
	if (all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
	if (halves.length === 1 ? all.length !== 8 : all.length > 7) return null;
	const zeros = Array(8 - all.length).fill(0);
	return [...head, ...zeros, ...tail].map((g) =>
		typeof g === "number" ? g : Number.parseInt(g, 16),
	);
}

const ipv6Prefix = (cidr) => {
	const [addr = "", len = "128"] = cidr.split("/");
	const groups = ipv6Groups(addr);
	if (!groups) throw new Error(`not an IPv6 range: ${cidr}`);
	return { groups, bits: Number(len) };
};
const ALLOWED_V6 = ALLOWED_PUBLIC_IPV6.map(ipv6Prefix);
const inV6 = (g, p) =>
	g.slice(0, p.bits / 16).every((x, i) => x === p.groups[i]);

/**
 * The public IPv6 rule, same shape as the IPv4 one: a global unicast address (first group 2000 to 3fff) that is not on the reviewed list. Only
 * a text with `::` or with eight groups counts, so times (`12:30:45`) and MAC addresses are not read as addresses.
 */
export function publicIpv6Rule(allowed = ALLOWED_V6) {
	const isGlobal = (candidate) => {
		const g = ipv6Groups(candidate);
		if (!g || (g[0] ?? 0) < 0x2000 || (g[0] ?? 0) > 0x3fff) return false;
		return !allowed.some((p) => inV6(g, p));
	};
	return {
		source: "public IPv6 address",
		test(text) {
			// A run of hex digits and colons, whatever stands next to it (`addr:2001:db8::1`, `2001:db8::1.`, `"2001:db8::1"`): the run itself and
			// the run without a single leading colon. When the run is the end of a word (`id:2001:db8::1`, the `d` is a hex digit), the part
			// behind its first colon is tried too.
			for (const m of text.matchAll(/[0-9a-f:]{3,}/gi)) {
				const run = m[0];
				const tries = [run, run.replace(/^:(?!:)/, "")];
				const tail = /[A-Za-z]/.test(text.charAt(m.index - 1));
				const colon = run.indexOf(":");
				if (tail && colon > 0) tries.push(run.slice(colon + 1));
				if (tries.some((c) => c.length >= 3 && isGlobal(c))) return true;
			}
			return false;
		},
	};
}

/**
 * Generic leak patterns, in a fixed order: a hit prints its 1-based number, never the matched text. Appending is fine,
 * reordering changes the numbers people know. Written with escapes so that this file does not match itself.
 * `exceptable` patterns may be waived per exact path through publish/scan-exceptions.txt (test-only key fixtures).
 * Home directories of other users and private IPv4 addresses are deliberately not generic: tests use such values as plain
 * examples. Whatever is the owner's own (login name, home folder, host names, addresses) is in the personal pattern file,
 * which the export requires.
 */
export const GENERIC = [
	// 1: private key PEM headers (RSA, EC, OPENSSH, PGP, plain)
	{
		re: /-{5}BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-{5}/,
		exceptable: true,
	},
	// 2: Anthropic API keys (a key body, not the bare prefix a validator checks for)
	{ re: /sk-ant-[A-Za-z0-9_-]{20,}/, exceptable: true },
	// 3: a macOS home directory of anyone but the neutral login user (/Users/user)
	{ re: /\/Users\/(?!user\b)/, exceptable: false },
	// 4: a Tailscale tailnet name other than the neutral one
	{
		re: /(?<![\w-])(?!example-tailnet\.ts\.net)[a-z0-9][a-z0-9-]*\.ts\.net\b/i,
		exceptable: false,
	},
	// 5: a reference into the private docs (dangling in the public tree)
	{ re: /docs\/private\/[\w.-]+/, exceptable: false },
	// 6: tokens of common services (GitHub, AWS access key ids, Slack)
	{
		re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})/,
		exceptable: true,
	},
	// 7: a public IPv4 address that is not documentation, not on the reviewed allowlist and not a version number (text only)
	{ re: publicIpv4Rule(), exceptable: false, textOnly: true },
	// 8: a public (global unicast) IPv6 address that is not documentation and not on the reviewed list (text only)
	{ re: publicIpv6Rule(), exceptable: false, textOnly: true },
];

/** File names that look like secrets (checked on the base name; reported as `<hit: secret-looking file name>`). */
const SECRET_NAMES = [
	/^\.env(?:\.(?!example$|sample$).+)?$/,
	/\.env$/,
	/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|asc)$/i,
	/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_.*)?$/,
	/^\.(?:netrc|npmrc|pypirc|git-credentials)$/,
	/^(?:credentials|secrets?)(?:\.(?:json|ya?ml|env|txt|ini|toml))?$/i,
	/\.secret$/i,
];

const PERSONAL_FILE = "publish/personal-patterns.local.txt";
const EXCEPTIONS_FILE = "publish/scan-exceptions.txt";
/** The waivers of personal-pattern hits (`path :: text`) live in this git-ignored file next to the personal patterns, never in the tree. */
const EXCEPTIONS_LOCAL_FILE = "publish/scan-exceptions.local.txt";
/** The manifest is written next to the target, never into it: it names a private commit and counts of left-out files. */
const manifestPath = (dest) => `${dest}-EXPORT-MANIFEST.txt`;

/** Lines of a list file: trimmed, without blanks and `#` comments. */
export function parseList(text) {
	return text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l !== "" && !l.startsWith("#"));
}

/** Glob over repo-relative paths: `**` crosses slashes (`**\/` also matches nothing), `*` and `?` stay in one segment. */
export function globToRegExp(glob) {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "*") {
			if (glob.charAt(i + 1) === "*") {
				if (glob.charAt(i + 2) === "/") {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (c === "?") {
			out += "[^/]";
		} else {
			out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${out}$`);
}

const matcher = (globs) => {
	const res = globs.map(globToRegExp);
	return (path) => res.some((re) => re.test(path));
};

/**
 * The personal patterns of a text: one case-insensitive regular expression per line, blank lines and `#` lines ignored; a
 * line that is not a valid regex is taken literally. A pattern that matches the empty string is refused. This is the one
 * parser of the format (publish/personal-patterns.local.txt and its example).
 */
export function parsePersonalPatterns(text) {
	const patterns = [];
	for (const [i, line] of text.split(/\r?\n/).entries()) {
		const t = line.trim();
		if (t === "" || t.startsWith("#")) continue;
		let re;
		try {
			re = new RegExp(t, "i");
		} catch {
			re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
		}
		if (re.test("")) {
			throw new Error(
				`${PERSONAL_FILE}:${i + 1}: this pattern matches the empty string, so it would flag every file`,
			);
		}
		patterns.push(re);
	}
	return patterns;
}

/**
 * The generic patterns, then every pattern of the local personal file. The file is required: the generic patterns do not
 * know the owner's login name, domain, host names or addresses, so a scan without it would pass for the wrong reason.
 */
export function loadPatterns(repoRoot = root) {
	const file = privatePath(repoRoot, PERSONAL_FILE);
	const personal = existsSync(file)
		? parsePersonalPatterns(readFileSync(file, "utf8"))
		: [];
	if (personal.length === 0) {
		throw new Error(
			`${PERSONAL_FILE} is missing or has no patterns. The generic checks cannot know your own login name, domain, host names or addresses, so a scan without them proves nothing. Copy publish/personal-patterns.example.txt to ${PERSONAL_FILE} and put your values in.`,
		);
	}
	return [...GENERIC.map((p) => p.re), ...personal];
}

function walk(dir, base = dir, out = []) {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const abs = join(dir, e.name);
		if (e.isDirectory()) walk(abs, base, out);
		else out.push(relative(base, abs).split(sep).join("/"));
	}
	return out;
}

/** True when `fragments` is not empty and every match of `re` in `text` lies fully inside an occurrence of one of them. */
function insideFragments(re, text, fragments) {
	if (fragments.length === 0) return false;
	const spans = [];
	for (const f of fragments) {
		for (let at = text.indexOf(f); at !== -1; at = text.indexOf(f, at + 1)) {
			spans.push([at, at + f.length]);
		}
	}
	const all = new RegExp(re.source, `${re.flags.replace("g", "")}g`);
	for (const m of text.matchAll(all)) {
		const from = m.index;
		const to = from + m[0].length;
		if (!spans.some(([a, b]) => a <= from && to <= b)) return false;
	}
	return true;
}

/**
 * Scans every file under `root`: each line of text files and each relative path against `patterns`, and each file name
 * against the secret-looking names. Returns hits `{file, line, pattern, kind}`: `pattern` is 1-based, `line` is 0 for a path or
 * name hit. The matched text is never part of a hit. `opts.files` limits the scan to those repo-relative paths. `opts.exceptions` (a Set of exact repo-relative paths) waives the
 * exceptable generic patterns and the secret-name check for those files only. `opts.fragments` (a Map from exact path to
 * strings) waives a personal-pattern hit in that file when every match of the pattern on the line lies inside one of the
 * strings (false positives in generated third-party data).
 */
export function scanForLeaks(scanRoot, patterns, opts = {}) {
	const exceptions = opts.exceptions ?? new Set();
	const fragments = opts.fragments ?? new Map();
	const hits = [];
	for (const file of opts.files ?? walk(scanRoot)) {
		const waived = exceptions.has(file);
		const fileFragments = fragments.get(file) ?? [];
		const skip = (i) => waived && GENERIC[i]?.exceptable === true;
		if (!waived && SECRET_NAMES.some((re) => re.test(basename(file)))) {
			hits.push({ file, line: 0, pattern: 0, kind: "name" });
		}
		patterns.forEach((re, i) => {
			if (!skip(i) && re.test(file)) {
				hits.push({ file, line: 0, pattern: i + 1, kind: "path" });
			}
		});
		const buf = readFileSync(join(scanRoot, file));
		// A binary file is scanned as bytes (latin1 keeps every byte one character): the patterns are ASCII, so a name or a
		// token inside a font, an image or a capture is found. The text-only rules (public addresses) skip it: packets and
		// fonts hold numbers that are no addresses. Its "lines" are the chunks between newlines and zero bytes. The bytes are also
		// read as UTF-16 (little endian, from byte 0 and from byte 1, so both alignments of a string are covered): a name in
		// a Windows resource or an Office document is stored that way. Content that is compressed (a zip, a PNG chunk, a gzip)
		// is not unpacked: a limit of the scan.
		const binary = buf.subarray(0, 8192).includes(0);
		const lines = binary
			? [
					...buf.toString("latin1").split(/\n|\0/),
					...buf.toString("utf16le").split(/\n|\0/),
					...buf.subarray(1).toString("utf16le").split(/\n|\0/),
				]
			: buf.toString("utf8").split("\n");
		for (const [n, text] of lines.entries()) {
			patterns.forEach((re, i) => {
				if (skip(i) || (binary && GENERIC[i]?.textOnly === true)) return;
				if (!re.test(text, file)) return;
				if (i >= GENERIC.length && insideFragments(re, text, fileFragments)) {
					return;
				}
				if (
					binary &&
					hits.some(
						(h) =>
							h.file === file && h.kind === "binary" && h.pattern === i + 1,
					)
				) {
					return;
				}
				hits.push({
					file,
					line: n + 1,
					pattern: i + 1,
					kind: binary ? "binary" : "content",
				});
			});
		}
	}
	return hits;
}

/** One printable line per hit, never containing the matched text. */
export function formatHit(h) {
	if (h.kind === "name") return `${h.file} <hit: secret-looking file name>`;
	if (h.kind === "path")
		return `${h.file} <hit: path matches pattern ${h.pattern}>`;
	if (h.kind === "binary")
		return `${h.file} <hit: pattern ${h.pattern} in the bytes of a binary file>`;
	return `${h.file}:${h.line} <hit: pattern ${h.pattern}>`;
}

function git(repoRoot, args) {
	const env = { ...process.env };
	for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
	return execFileSync("git", ["--no-optional-locks", ...args], {
		cwd: repoRoot,
		env,
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
}

/**
 * Where a git-ignored private file (publish/*.local.txt) is: in `repoRoot`, else in the main checkout when `repoRoot` is a
 * linked worktree (git does not copy ignored files into a worktree). Without a find the path under `repoRoot`.
 */
export function privatePath(repoRoot, rel) {
	const here = join(repoRoot, rel);
	if (existsSync(here)) return here;
	try {
		const common = execFileSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			{ cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		if (basename(common) === ".git") {
			const main = join(dirname(common), rel);
			if (existsSync(main)) return main;
		}
	} catch {
		// not a git work tree: nothing to look in
	}
	return here;
}

function readList(repoRoot, rel, required) {
	const file = rel.endsWith(".local.txt")
		? privatePath(repoRoot, rel)
		: join(repoRoot, rel);
	if (!existsSync(file)) {
		if (required) throw new Error(`${rel} is missing`);
		return [];
	}
	return parseList(readFileSync(file, "utf8"));
}

/** What would be exported: `{files: [{path, mode}], denied: string[]}` from the tracked files, deny first, then allow. */
export function selectFiles(repoRoot) {
	const isDenied = matcher(readList(repoRoot, "publish/deny.txt", true));
	const isAllowed = matcher(readList(repoRoot, "publish/allow.txt", true));
	const files = [];
	const denied = [];
	for (const rec of git(repoRoot, ["ls-files", "-s", "-z"]).split("\0")) {
		if (rec === "") continue;
		const tab = rec.indexOf("\t");
		const mode = rec.slice(0, rec.indexOf(" "));
		const path = rec.slice(tab + 1);
		if (isDenied(path) || !isAllowed(path)) {
			denied.push(path);
			continue;
		}
		if (mode !== "100644" && mode !== "100755") {
			throw new Error(
				`${path}: tracked entry of mode ${mode} (symlink or submodule) is not exported; add it to publish/deny.txt or make it a plain file`,
			);
		}
		files.push({ path, mode });
	}
	return { files, denied, isDenied };
}

const fail = (msg) => {
	process.stderr.write(`publish-export: ${msg}\n`);
	return 1;
};

/** Files of the exported tree that mention a path the export leaves out (a dangling link in the public repo). */
function countDangling(tree, files) {
	const re = /docs\/superpowers|docs\/design|\.superpowers\//;
	let n = 0;
	for (const f of files) {
		const buf = readFileSync(join(tree, f));
		if (!buf.subarray(0, 8192).includes(0) && re.test(buf.toString("utf8")))
			n++;
	}
	return n;
}

/**
 * publish/scan-exceptions.txt (and the git-ignored publish/scan-exceptions.local.txt): a line `path` waives the secret-shaped
 * patterns for that file; a line `path :: text` waives a personal-pattern hit in that file when the match lies inside `text`
 * on its line (a false positive in generated data).
 * Returns `{exceptions: Set, fragments: Map}` as scanForLeaks takes them.
 */
export function parseExceptions(lines) {
	const exceptions = new Set();
	const fragments = new Map();
	for (const line of lines) {
		const at = line.indexOf(" :: ");
		if (at === -1) {
			exceptions.add(line);
			continue;
		}
		const path = line.slice(0, at).trim();
		const text = line.slice(at + 4).trim();
		if (path === "" || text === "") {
			throw new Error(
				`${EXCEPTIONS_FILE}: "${line}" needs a path and a text around " :: "`,
			);
		}
		fragments.set(path, [...(fragments.get(path) ?? []), text]);
	}
	return { exceptions, fragments };
}

export function loadExceptions(repoRoot) {
	return parseExceptions([
		...readList(repoRoot, EXCEPTIONS_FILE, false),
		...readList(repoRoot, EXCEPTIONS_LOCAL_FILE, false),
	]);
}

/** `--check`: select and scan the tracked files in place; writes nothing. */
export function check(repoRoot = root) {
	const { files, denied } = selectFiles(repoRoot);
	const hits = scanForLeaks(repoRoot, loadPatterns(repoRoot), {
		files: files.map((f) => f.path),
		...loadExceptions(repoRoot),
	});
	return { files, denied, hits };
}

/** The path with symlinks resolved as far as it exists (the target usually does not exist yet). */
function realTarget(p) {
	let head = p;
	const tail = [];
	while (!existsSync(head) && dirname(head) !== head) {
		tail.unshift(basename(head));
		head = dirname(head);
	}
	return join(realpathSync(head), ...tail);
}

/** Runs the export; returns the exit code. */
export function exportTree(target, repoDir = root) {
	const repoRoot = realpathSync(repoDir);
	if (git(repoRoot, ["status", "--porcelain"]).trim() !== "") {
		return fail(
			"working tree is dirty: commit or stash first (the export copies what HEAD tracks)",
		);
	}
	const dest = realTarget(resolve(target));
	if (repoRoot === dest || repoRoot.startsWith(dest + sep)) {
		return fail("target contains the repository itself");
	}
	const preexisted = existsSync(dest);
	if (
		preexisted &&
		(!statSync(dest).isDirectory() || readdirSync(dest).length > 0)
	) {
		return fail("target is not empty (or not a directory)");
	}
	let sel;
	let patterns;
	try {
		sel = selectFiles(repoRoot);
		patterns = loadPatterns(repoRoot);
	} catch (e) {
		return fail(e.message);
	}
	const commit = git(repoRoot, ["rev-parse", "HEAD"]).trim();
	const waivers = loadExceptions(repoRoot);

	const cleanup = () => {
		if (!preexisted) rmSync(dest, { recursive: true, force: true });
		else
			for (const e of readdirSync(dest))
				rmSync(join(dest, e), { recursive: true, force: true });
	};
	try {
		mkdirSync(dest, { recursive: true });
		for (const f of sel.files) {
			const out = join(dest, f.path);
			mkdirSync(dirname(out), { recursive: true });
			copyFileSync(join(repoRoot, f.path), out);
			chmodSync(out, f.mode === "100755" ? 0o755 : 0o644);
		}
		// Verify the copy itself, not the selection: nothing denied may be in it.
		const present = walk(dest);
		const stray = present.filter((p) => sel.isDenied(p));
		if (stray.length > 0 || present.length !== sel.files.length) {
			cleanup();
			return fail(
				`the copy does not match the selection (${stray.length} denied paths present); nothing was kept`,
			);
		}
		const hits = scanForLeaks(dest, patterns, waivers);
		if (hits.length > 0) {
			cleanup();
			for (const h of hits) process.stderr.write(`${formatHit(h)}\n`);
			return fail(
				`${hits.length} leak hit(s); the target was emptied again. Values are masked: look at file:line yourself.`,
			);
		}
		const dangling = countDangling(dest, present);
		writeFileSync(
			manifestPath(dest),
			[
				"neod publish export",
				`source-commit: ${commit}`,
				`files: ${sel.files.length}`,
				`denied: ${sel.denied.length}`,
				`files-mentioning-left-out-paths: ${dangling}`,
				"",
			].join("\n"),
		);
		process.stdout.write(
			`exported ${sel.files.length} files, left out ${sel.denied.length}, to ${dest}\n`,
		);
		if (dangling > 0) {
			process.stdout.write(
				`note: ${dangling} exported files mention docs/superpowers, docs/design or .superpowers (left out of the export)\n`,
			);
		}
		return 0;
	} catch (e) {
		cleanup();
		return fail(`${e.message}; nothing was kept`);
	}
}

function main(argv) {
	if (argv.length === 1 && argv[0] === "--check") {
		try {
			const r = check();
			for (const h of r.hits) process.stderr.write(`${formatHit(h)}\n`);
			process.stdout.write(
				`check: ${r.files.length} files would be exported, ${r.denied.length} left out, ${r.hits.length} leak hit(s)\n`,
			);
			return r.hits.length === 0 ? 0 : 1;
		} catch (e) {
			return fail(e.message);
		}
	}
	if (argv.length !== 1 || argv[0]?.startsWith("-")) {
		process.stderr.write(
			"usage: node scripts/publish-export.mjs <empty target dir> | --check\n",
		);
		return 2;
	}
	try {
		return exportTree(argv[0] ?? "");
	} catch (e) {
		return fail(e.message);
	}
}

if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	process.exitCode = main(process.argv.slice(2));
}
