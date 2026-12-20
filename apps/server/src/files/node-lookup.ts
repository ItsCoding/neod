// Finding a `node` in a machine for the file helper (vm-helper.ts). An ssh command is not a login shell, so a Node that a
// version manager (nvm, fnm, ...) puts on the PATH from ~/.zshrc or ~/.bashrc is not there. Nothing of the login user's
// startup files is run, and no interactive shell is started (it prints banners, can hang, and runs the user's code).
// Instead a small POSIX sh program looks at the PATH and then at the places where the login user's own version managers
// keep their Nodes, checks each file and asks it for its version. The answer is lines of text from the machine: it is
// untrusted, so the program is only chosen if its line passes a strict pattern, and the path that is chosen is used in a
// command only as one single-quoted word, by its absolute name.
import { MIN_NODE } from "./vm-helper.js";

/** The places in the system that are looked at (absolute files). */
export const SYSTEM_NODES = [
	"/usr/local/bin/node",
	"/opt/homebrew/bin/node",
	"/usr/bin/node",
] as const;

/** Where, under the login user's home, version managers keep their Nodes. Each is a glob over the versions. */
const HOME_NODES = [
	".local/share/fnm/node-versions/*/installation/bin/node",
	".fnm/node-versions/*/installation/bin/node",
	".volta/tools/image/node/*/bin/node",
	".asdf/installs/nodejs/*/bin/node",
	".local/share/mise/installs/node/*/bin/node",
	"n/bin/node",
	".local/bin/node",
] as const;

/** The most files whose version is asked: a home full of old versions must not make the check slow. */
const MAX_TRIED = 40;
/** The most files looked at in all (each costs up to four `find` runs), and the most reasons for refusing that are told. */
const MAX_EXAMINED = 100;
const MAX_REFUSED = 20;
/** The most alias files followed from nvm's default. */
const MAX_HOPS = 3;
/** The longest path that is believed. */
const MAX_PATH = 300;

/**
 * The sh program. `node` is looked up on the PATH, then the nvm versions (`alias/default` when it is a plain version or a
 * name one file away, as `lts/iron`), then the other places. A file is asked only when it is an executable regular file
 * (after symlinks) owned by the login user or root that nobody else can write to, with a path of safe characters only
 * (a name with a space, quote, newline or `$` is left out, whatever it is). It prints one line per Node it can run:
 * `NEONODE <path|default|found> <version> <path>`, then `NEONODE-END`. No quote and no backslash in it.
 */
export function probeScript(systemNodes: readonly string[] = SYSTEM_NODES) {
	const homes = HOME_NODES.map((glob) => `"$h"/${glob}`).join(" ");
	const system = systemNodes.join(" ");
	return [
		"u=$(id -u); n=0; e=0; r=0; h=$HOME; case $h in /*) ;; *) h=/nonexistent;; esac;",
		// A file that was found and not used, with the reason (at most 20 lines). A name that is not safe is only told for the PATH node.
		`neo_no() { if [ "$2" = chars ] && [ "$1" != path ]; then return 0; fi; r=$((r+1)); if [ "$r" -le ${MAX_REFUSED} ]; then echo "NEONODE-REFUSED $2 $3"; fi; return 0; };`,
		"neo_try() {",
		"case $2 in /*) ;; *) neo_no $1 chars -; return 0;; esac;",
		`case $2 in *[!A-Za-z0-9._/+@-]*) neo_no $1 chars -; return 0;; esac;`,
		`if [ \${#2} -gt ${MAX_PATH} ]; then neo_no $1 chars -; return 0; fi;`,
		// A name that is not a file (a glob that matched nothing, a dangling link) is nothing to tell; the checks are capped.
		`[ -e "$2" ] || return 0;`,
		`e=$((e+1)); [ "$e" -le ${MAX_EXAMINED} ] || return 0;`,
		`if [ ! -f "$2" ] || [ ! -x "$2" ]; then neo_no $1 notexec "$2"; return 0; fi;`,
		// Owned by the login user or root, and not writable by group or others (the target of a symlink, not the link).
		// One `find` per question, so that "find cannot do this" is told apart from "no". -prune: it never looks below the file.
		`o=$(find -L "$2" -prune -user "$u" -print 2>/dev/null) || { neo_no $1 find "$2"; return 0; };`,
		`if [ -z "$o" ]; then o=$(find -L "$2" -prune -user 0 -print 2>/dev/null) || { neo_no $1 find "$2"; return 0; }; [ -n "$o" ] || { neo_no $1 owner "$2"; return 0; }; fi;`,
		`o=$(find -L "$2" -prune -perm -020 -print 2>/dev/null) || { neo_no $1 find "$2"; return 0; }; [ -z "$o" ] || { neo_no $1 group "$2"; return 0; };`,
		`o=$(find -L "$2" -prune -perm -002 -print 2>/dev/null) || { neo_no $1 find "$2"; return 0; }; [ -z "$o" ] || { neo_no $1 others "$2"; return 0; };`,
		`n=$((n+1)); [ "$n" -le ${MAX_TRIED} ] || return 0;`,
		`v=$("$2" --version </dev/null 2>/dev/null | head -n 1);`,
		`case $v in "") return 0;; *[!0-9A-Za-z.+-]*) return 0;; v[0-9]*.[0-9]*.[0-9]*) ;; *) return 0;; esac;`,
		`[ \${#v} -le 40 ] || return 0;`,
		`echo "NEONODE $1 $v $2";`,
		"};",
		'c=$(command -v node 2>/dev/null); case $c in /*) neo_try path "$c";; esac;',
		`for d in "$h/.nvm" "$h/.config/nvm"; do`,
		`a=; [ -f "$d/alias/default" ] && a=$(head -n 1 "$d/alias/default" 2>/dev/null);`,
		`case $a in *[!A-Za-z0-9._/*-]*|*..*) a=;; esac;`,
		// An alias may point to another alias (default -> lts/* -> lts/iron -> v20.19.4): at most ${MAX_HOPS} hops.
		`i=0; while [ -n "$a" ] && [ "$i" -lt ${MAX_HOPS} ] && [ -f "$d/alias/$a" ]; do a=$(head -n 1 "$d/alias/$a" 2>/dev/null); case $a in *[!A-Za-z0-9._/*-]*|*..*) a=;; esac; i=$((i+1)); done;`,
		`a=\${a#v}; case $a in [0-9]*) ;; *) a=;; esac;`,
		`for p in "$d"/versions/node/*/bin/node; do`,
		`t=found; b=\${p%/bin/node}; b=\${b##*/};`,
		`if [ -n "$a" ]; then case $b in v$a|v$a.*) t=default;; esac; fi;`,
		`neo_try $t "$p";`,
		"done; done;",
		`for p in ${homes} ${system}; do neo_try found "$p"; done;`,
		"echo NEONODE-END",
	].join(" ");
}

/** The command that asks a machine for its Node: run by `sh`, whatever the login shell is. */
export const PROBE_COMMAND = ["sh", "-c", probeScript(), "neo-probe"];

/** A Node the machine said it can run. */
export interface NodeCandidate {
	/** `path`: first on the PATH of the ssh command; `default`: nvm's default; `found`: anywhere else. */
	tag: "path" | "default" | "found";
	version: string;
	path: string;
}

/** Why a file that looks like a Node was not used. `path` is `-` for a PATH node whose name is not safe to show. */
export interface Refusal {
	reason: "chars" | "notexec" | "find" | "owner" | "group" | "others";
	path: string;
}

export type NodeProbe =
	| { ok: true; version: string; path: string }
	| {
			ok: false;
			/** `refused`: Node.js was found, but not in a way that may be used (see `refused`). */
			reason: "missing" | "old" | "unknown" | "refused";
			refused?: Refusal[];
			version?: string;
			path?: string;
	  };

const LINE =
	/^NEONODE (path|default|found) (v\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,30}) (\/[A-Za-z0-9._/+@-]{1,299})$/;
const REFUSED =
	/^NEONODE-REFUSED (chars|notexec|find|owner|group|others) (-|\/[A-Za-z0-9._/+@-]{1,299})$/;
/** The only paths that are ever put in a command. */
export const SAFE_NODE_PATH = /^\/[A-Za-z0-9._/+@-]{1,299}$/;

/** True for a path that is safe to use as a word of a command. */
export function isSafeNodePath(path: string): boolean {
	return SAFE_NODE_PATH.test(path) && !path.split("/").includes("..");
}

const versionOf = (version: string): [number, number, number] => {
	const m = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
	return [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
};

const compare = (a: NodeCandidate, b: NodeCandidate) => {
	const x = versionOf(a.version);
	const y = versionOf(b.version);
	return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/** `module.register` came with 20.6 and was backported to 18.19; 19.x and 20.0 to 20.5 do not have it. */
export function hasRegister(version: string): boolean {
	const [major, minor] = versionOf(version);
	return (
		(major as number) >= 21 ||
		(major === 20 && (minor as number) >= 6) ||
		(major === 18 && (minor as number) >= MIN_NODE.minor)
	);
}

/** The answer of the probe command as a verdict. */
export function parseProbe(stdout: string): NodeProbe {
	const found: NodeCandidate[] = [];
	const refused: Refusal[] = [];
	let ended = false;
	for (const raw of stdout.split("\n").slice(0, 200)) {
		const line = raw.trim();
		if (line === "NEONODE-END") {
			ended = true;
			continue;
		}
		const no = REFUSED.exec(line);
		if (no) {
			const path = no[2] as string;
			if (
				refused.length < MAX_REFUSED &&
				(path === "-" || isSafeNodePath(path))
			) {
				refused.push({ reason: no[1] as Refusal["reason"], path });
			}
			continue;
		}
		const match = LINE.exec(line);
		if (match && isSafeNodePath(match[3] as string)) {
			found.push({
				tag: match[1] as NodeCandidate["tag"],
				version: match[2] as string,
				path: match[3] as string,
			});
		}
	}
	// An answer that was not finished (or is not ours at all) is not believed: the machine's words are data.
	if (!ended) return { ok: false, reason: "unknown" };
	if (found.length === 0) {
		return refused.length === 0
			? { ok: false, reason: "missing" }
			: { ok: false, reason: "refused", refused };
	}
	const usable = found.filter((c) => hasRegister(c.version));
	const chosen =
		usable.find((c) => c.tag === "path") ??
		usable
			.filter((c) => c.tag === "default")
			.sort(compare)
			.at(-1) ??
		usable.sort(compare).at(-1);
	if (chosen) {
		return { ok: true, version: chosen.version, path: chosen.path };
	}
	const newest = [...found].sort(compare).at(-1) as NodeCandidate;
	return {
		ok: false,
		reason: "old",
		version: newest.version,
		path: newest.path,
		...(refused.length > 0 ? { refused } : {}),
	};
}

/** One refusal as a sentence: the file, why, and what to do about it. */
function refusalText(refusal: Refusal): string {
	const { path } = refusal;
	switch (refusal.reason) {
		case "group":
			return `${path} is writable by its group (run "chmod g-w ${path}")`;
		case "others":
			return `${path} is writable by everyone (run "chmod o-w ${path}")`;
		case "owner":
			return `${path} belongs to a user other than the login user and root (install Node.js for the login user, or "chown" it)`;
		case "notexec":
			return `${path} is not an executable file (run "chmod +x ${path}")`;
		case "find":
			return `${path} could not be checked, because the machine's find does not support -L, -user and -perm`;
		default:
			return "the node on the PATH has a name with characters that are not used (only letters, digits and . _ / + @ - are)";
	}
}

/** What to tell the owner when the machine cannot run the helper. */
export function probeMessage(machine: string, probe: NodeProbe): string {
	if (probe.ok) return "";
	const need = `${MIN_NODE.major}.${MIN_NODE.minor}, 20.6 or newer`;
	if (probe.reason === "missing") {
		return `Node.js is not installed in ${machine}. The Files panel needs it there (version ${need}). It looked on the PATH of an ssh command and in the login user's nvm, fnm, volta, asdf, mise and n folders, ~/.local/bin, /usr/local/bin, /opt/homebrew/bin and /usr/bin. Install it in the machine (for example "sudo apt install nodejs" or with nvm for the login user) and open Files again`;
	}
	const why = (probe.refused ?? []).slice(0, 3).map(refusalText).join("; ");
	if (probe.reason === "refused") {
		return `Node.js was found in ${machine} but cannot be used by the Files panel: ${why}. Fix that, or install Node.js (${need}) for the login user, and open Files again`;
	}
	if (probe.reason === "old") {
		const where = probe.path === undefined ? "" : ` (${probe.path})`;
		return `Node.js ${probe.version}${where} in ${machine} is too old for the Files panel (needs ${need}); it is the newest one that was found.${why === "" ? "" : ` Others were found but cannot be used: ${why}.`} Update it in the machine and open Files again`;
	}
	return `Could not tell whether ${machine} has Node.js (the check gave an unexpected answer)`;
}
