import { createHash } from "node:crypto";
import { NeoError } from "@neo/shared";
import { type LiveSession, parseLiveSession } from "./locate.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import { type Bundle, encodeBundle } from "./plugin/bundle.js";
import type { RunScript } from "./probe.js";
import {
	FIND_CLAUDE,
	HOME_CHECK,
	HOME_OF,
	PERL_PROBE,
} from "./remote-paths.js";

// Installing neo's Claude Code plugin on a machine, reading its state and removing it again. Every program that runs on the
// machine is one of the fixed scripts below: no argument, no text of the owner's. The `claude` CLI is run only by
// INSTALL_SCRIPT and REMOVE_SCRIPT, with fixed words. Only neo's own fragments of Claude Code's files leave the machine,
// never the whole `settings.json` (it can hold keys).

/** The two characters `${` of the sh expansion `${f#./}`, which a String.raw template cannot hold. */
const OPEN = "${";

export const STATUS_SCRIPT = String.raw`m="$HOME/.config/neo/claude-marketplace"; s="$HOME/.local/state/neo/claude"
${FIND_CLAUDE}
if [ -n "$c" ]; then echo 'cli yes'; else echo 'cli no'; fi
if command -v jq >/dev/null 2>&1; then echo 'jq yes'; else echo 'jq no'; fi
if ${PERL_PROBE} >/dev/null 2>&1; then echo 'perl yes'; else echo 'perl no'; fi
${HOME_OF}
${HOME_CHECK}
[ -f "$m/.neo-installed" ] && printf 'stamp %s\n' "$(head -c 20 "$m/.neo-installed" | tr -cd 0123456789)"
i="$HOME/.claude/plugins/installed_plugins.json"
e=$([ -f "$i" ] && head -c 262144 "$i" | tr '\n\r\t' '   ' | grep -oE '"neo@neo-os" *: *\[.*' | head -n 1 | head -c 8192)
[ -n "$e" ] && printf 'entry %s\n' "$e"
g=$([ -f "$HOME/.claude/settings.json" ] && head -c 262144 "$HOME/.claude/settings.json" | tr '\n\r\t' '   ' | grep -oE '"neo@neo-os" *: *(true|false)' | head -n 1)
case $g in *true) echo 'enabled true';; *false) echo 'enabled false';; esac
p=$(printf '%s' "$e" | grep -oE '"installPath" *: *"[^"]*"' | head -n 1 | sed -n 's/.*: *"\(.*\)"$/\1/p')
case $p in *..*) p=;; "$HOME"/.claude/plugins/cache/neo-os/neo/*/*) p=;; "$HOME"/.claude/plugins/cache/neo-os/neo/*|"$HOME"/.config/neo/claude-marketplace/neo) ;; *) p=;; esac
if [ -n "$p" ] && [ -d "$p" ]; then
	if command -v sha256sum >/dev/null 2>&1; then h=sha256sum; else h='shasum -a 256'; fi
	# regular files are hashed; anything else that is not a folder (a symlink, a pipe) is listed with a zero hash and never opened
	(cd "$p" && {
		find . -type f 2>/dev/null | LC_ALL=C sort | head -n 65 | while IFS= read -r f; do printf 'file %s %s\n' "$($h "$f" | cut -c1-64)" "${OPEN}f#./}"; done
		find . ! -type d ! -type f 2>/dev/null | LC_ALL=C sort | head -n 65 | while IFS= read -r f; do printf 'file %064d %s\n' 0 "${OPEN}f#./}"; done
	} | head -n 65)
fi
n=0
for f in "$HOME"/.claude/sessions/*.json; do
	[ -f "$f" ] || continue
	n=$((n + 1)); [ "$n" -gt 64 ] && break
	printf 'reg '; head -c 8192 -- "$f" | tr '\n\r\t' '   '; printf '\n'
done
ps -eo pid= 2>/dev/null | head -n 4000 | sed 's/^ */pid /'
[ -f "$s/reloaded" ] && tail -n 256 "$s/reloaded" | grep -E '^[0-9a-fA-F-]{36}$' | sed 's/^/reloaded /'
echo end
`;

export const INSTALL_SCRIPT = String.raw`umask 077
m="$HOME/.config/neo/claude-marketplace"; n="$m.new"
${FIND_CLAUDE}
[ -n "$c" ] || { echo neo-cv:no-cli; exit 0; }
rm -rf -- "$n" && mkdir -p -- "$n" || { echo neo-cv:fail=write; exit 0; }
ok=
while IFS=' ' read -r k mode path data; do
	case $k in
	f)
		case $mode in 644|755) ;; *) echo neo-cv:fail=bundle; exit 0;; esac
		case $path in ''|/*|*..*|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-]*) echo neo-cv:fail=bundle; exit 0;; esac
		mkdir -p -- "$n/$(dirname -- "$path")" && printf '%s' "$data" | base64 -d >"$n/$path" 2>/dev/null && chmod "$mode" "$n/$path" || { echo neo-cv:fail=bundle; exit 0; }
		;;
	end) ok=1; break;;
	*) echo neo-cv:fail=bundle; exit 0;;
	esac
done
[ -n "$ok" ] || { echo neo-cv:fail=bundle; exit 0; }
rm -rf -- "$m.old"; if [ -d "$m" ]; then mv -- "$m" "$m.old" || { echo neo-cv:fail=write; exit 0; }; fi
mv -- "$n" "$m" || { echo neo-cv:fail=write; exit 0; }
rm -rf -- "$m.old"
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
"$c" plugin uninstall neo@neo-os --scope user >/dev/null 2>&1
"$c" plugin marketplace remove neo-os >/dev/null 2>&1
"$c" plugin marketplace add "$m" --scope user >/dev/null 2>&1 || { echo neo-cv:fail=marketplace; exit 0; }
"$c" plugin install neo@neo-os --scope user >/dev/null 2>&1 || { echo neo-cv:fail=install; exit 0; }
date +%s >"$m/.neo-installed"
echo neo-cv:ok
`;

export const REMOVE_SCRIPT = String.raw`m="$HOME/.config/neo/claude-marketplace"; s="$HOME/.local/state/neo/claude"
${FIND_CLAUDE}
if [ -n "$c" ]; then
	export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
	"$c" plugin uninstall neo@neo-os --scope user >/dev/null 2>&1
	"$c" plugin marketplace remove neo-os >/dev/null 2>&1
fi
rm -rf -- "$m" "$m.new" "$m.old"
rm -f -- "$s/events.jsonl" "$s/events.reading.jsonl" "$s/reloaded" "$HOME/.config/neo/claude-bridge.json"
echo neo-cv:ok
`;

export type PluginState =
	| "installed"
	| "outdated"
	| "modified"
	| "disabled"
	| "not-installed"
	| "no-cli";

export type HomeProblem = "missing" | "not-directory" | "not-yours";
export type HomeCheck = "ok" | HomeProblem;
const HOME_CHECKS: readonly string[] = [
	"ok",
	"missing",
	"not-directory",
	"not-yours",
];

export interface PluginFacts {
	cli: boolean;
	/** The tools of the hook on the machine: without jq the events lose detail, without perl they go by the spool file. */
	jq: boolean;
	perl: boolean;
	/** The home folder the hook writes under (the passwd entry's): `ok`, or why no event can arrive. */
	home: HomeCheck;
	/** Unix seconds of the last install. */
	stamp: number | null;
	entry: { version?: string; installPath?: string } | null;
	enabled: boolean | null;
	/** Path relative to installPath -> sha256. */
	files: Map<string, string>;
	/** More files than the script prints (64): a plugin with that many files is not neo's. */
	filesTruncated: boolean;
	registry: LiveSession[];
	pids: Set<number>;
	reloaded: Set<string>;
	/** The `end` line arrived: nothing was cut off. */
	complete: boolean;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The first `[...]` of `text`, found by counting brackets outside strings: the script cuts the file's text at 8 KiB after the key
 * and does not know where the array ends, so a nested array (or anything after the entry) cannot confuse it. Null when the array
 * is not closed inside the text.
 */
function firstArray(text: string): string | null {
	const start = text.indexOf("[");
	if (start < 0) return null;
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i += 1;
			else if (ch === '"') inString = false;
		} else if (ch === '"') inString = true;
		else if (ch === "[") depth += 1;
		else if (ch === "]") {
			depth -= 1;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

function parseEntry(snippet: string): {
	version?: string;
	installPath?: string;
} {
	try {
		const array = firstArray(snippet);
		if (array === null) return {};
		const list: unknown = JSON.parse(array);
		const first: unknown = Array.isArray(list) ? list[0] : undefined;
		if (typeof first !== "object" || first === null) return {};
		const raw = first as Record<string, unknown>;
		return {
			...(typeof raw.version === "string"
				? { version: raw.version.slice(0, 32) }
				: {}),
			...(typeof raw.installPath === "string"
				? { installPath: raw.installPath.slice(0, 1024) }
				: {}),
		};
	} catch {
		return {};
	}
}

/** The output of STATUS_SCRIPT. Every line is untrusted: what does not parse is left out. */
export function parsePluginStatus(stdout: string): PluginFacts {
	const facts: PluginFacts = {
		cli: false,
		jq: true,
		perl: true,
		home: "ok",
		stamp: null,
		entry: null,
		enabled: null,
		files: new Map(),
		filesTruncated: false,
		registry: [],
		pids: new Set(),
		reloaded: new Set(),
		complete: false,
	};
	for (const line of stdout.split("\n")) {
		if (line === "end") facts.complete = true;
		else if (line === "cli yes") facts.cli = true;
		else if (line === "jq no") facts.jq = false;
		else if (line === "perl no") facts.perl = false;
		else if (line.startsWith("homecheck ")) {
			const word = line.slice(10);
			if (HOME_CHECKS.includes(word)) facts.home = word as HomeCheck;
		} else if (line.startsWith("stamp ")) {
			const text = line.slice(6).trim();
			if (/^\d{1,12}$/.test(text)) facts.stamp = Number(text);
		} else if (line.startsWith("entry "))
			facts.entry = parseEntry(line.slice(6));
		else if (line === "enabled true") facts.enabled = true;
		else if (line === "enabled false") facts.enabled = false;
		else if (line.startsWith("file ")) {
			const match = /^file ([0-9a-f]{64}) (.+)$/.exec(line);
			if (match && facts.files.size < 64)
				facts.files.set(match[2] as string, match[1] as string);
			else if (match) facts.filesTruncated = true;
		} else if (line.startsWith("reg ")) {
			try {
				const session = parseLiveSession(JSON.parse(line.slice(4)));
				if (session) facts.registry.push(session);
			} catch {
				// a file that was being written
			}
		} else if (line.startsWith("pid ")) {
			const text = line.slice(4).trim();
			if (/^\d{1,10}$/.test(text)) facts.pids.add(Number(text));
		} else if (line.startsWith("reloaded ")) {
			const text = line.slice(9).trim();
			if (UUID.test(text)) facts.reloaded.add(text.toLowerCase());
		}
	}
	return facts;
}

export interface PluginJudgement {
	state: PluginState;
	installedVersion?: string;
	running: number;
	notLoaded: number;
	jq: boolean;
	perl: boolean;
	/** Set when the hook has no home folder to write under: no event reaches neo from this machine until it is fixed there. */
	homeProblem?: HomeProblem;
}

const sha256 = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");

/** startedAt above 1e12 is milliseconds, else seconds. */
const startedSeconds = (startedAt: number) =>
	startedAt > 1e12 ? startedAt / 1000 : startedAt;

export function judgePlugin(
	facts: PluginFacts,
	bundle: Bundle,
	seen: ReadonlySet<string>,
): PluginJudgement {
	const running = facts.registry.filter((s) => facts.pids.has(s.pid));
	const out = (state: PluginState, notLoaded = 0): PluginJudgement => ({
		state,
		...(facts.entry?.version ? { installedVersion: facts.entry.version } : {}),
		running: running.length,
		notLoaded,
		jq: facts.jq,
		perl: facts.perl,
		...(facts.home !== "ok" ? { homeProblem: facts.home } : {}),
	});
	if (facts.entry === null) return out(facts.cli ? "not-installed" : "no-cli");
	if (facts.entry.version !== bundle.version) return out("outdated");
	// exactly neo's files and nothing else: a foreign plugin that carries neo's three files plus a command or a hook is not neo's
	const shipped = new Set<string>();
	for (const file of bundle.files) {
		if (!file.path.startsWith("neo/")) continue;
		shipped.add(file.path.slice(4));
		if (facts.files.get(file.path.slice(4)) !== sha256(file.content))
			return out("modified");
	}
	if (facts.filesTruncated) return out("modified");
	for (const path of facts.files.keys())
		if (!shipped.has(path)) return out("modified");
	if (facts.enabled === false) return out("disabled");
	const stamp = facts.stamp;
	const notLoaded =
		stamp === null
			? 0
			: running.filter(
					(s) =>
						startedSeconds(s.startedAt) < stamp &&
						!facts.reloaded.has(s.sessionId.toLowerCase()) &&
						!seen.has(s.sessionId) &&
						!seen.has(s.sessionId.toLowerCase()),
				).length;
	return out("installed", notLoaded);
}

const withTarget = (target: string | undefined) =>
	target !== undefined ? { target } : {};

/** Throws on an ssh failure (the caller says "not reachable"). */
export async function pluginStatus(
	run: RunScript,
	target: string | undefined,
	seen: ReadonlySet<string>,
): Promise<PluginJudgement> {
	const result = await run({
		...withTarget(target),
		script: STATUS_SCRIPT,
		timeoutMs: 20_000,
	});
	return judgePlugin(parsePluginStatus(result.stdout), BUNDLE, seen);
}

/** The marker word of a failed install, for the audit row. */
export type InstallStep =
	"no-cli" | "bundle" | "write" | "marketplace" | "install";

export class InstallFailure extends NeoError {
	readonly step: InstallStep | undefined;

	constructor(
		code: "CONFLICT" | "INTERNAL",
		message: string,
		step?: InstallStep,
	) {
		super(code, message);
		this.step = step;
	}
}

/** NeoError (an InstallFailure) with a fixed sentence on failure; nothing else the script printed reaches an error. */
export async function installPlugin(
	run: RunScript,
	target: string | undefined,
	label: string,
): Promise<void> {
	const result = await run({
		...withTarget(target),
		script: INSTALL_SCRIPT,
		stdin: encodeBundle(BUNDLE),
		timeoutMs: 120_000,
	});
	const marker = result.stdout
		.split("\n")
		.map((line) => line.trim())
		.find((line) => /^neo-cv:(ok|no-cli|fail=[a-z]{1,12})$/.test(line));
	switch (marker) {
		case "neo-cv:ok":
			return;
		case "neo-cv:no-cli":
			throw new InstallFailure(
				"CONFLICT",
				`Claude Code is not installed on ${label} (no claude command found for its login user)`,
				"no-cli",
			);
		case "neo-cv:fail=bundle":
		case "neo-cv:fail=write":
			throw new InstallFailure(
				"INTERNAL",
				`The plugin files could not be written on ${label}`,
				marker === "neo-cv:fail=bundle" ? "bundle" : "write",
			);
		case "neo-cv:fail=marketplace":
			throw new InstallFailure(
				"CONFLICT",
				`claude plugin marketplace add failed on ${label}; run it there to see why: claude plugin marketplace add ~/.config/neo/claude-marketplace`,
				"marketplace",
			);
		case "neo-cv:fail=install":
			throw new InstallFailure(
				"CONFLICT",
				`claude plugin install neo@neo-os failed on ${label}`,
				"install",
			);
		default:
			throw new InstallFailure("INTERNAL", "The plugin could not be installed");
	}
}

export async function removePlugin(
	run: RunScript,
	target: string | undefined,
): Promise<void> {
	const result = await run({
		...withTarget(target),
		script: REMOVE_SCRIPT,
		timeoutMs: 20_000,
	});
	if (!result.stdout.split("\n").some((line) => line.trim() === "neo-cv:ok"))
		throw new NeoError("INTERNAL", "The plugin could not be removed");
}
