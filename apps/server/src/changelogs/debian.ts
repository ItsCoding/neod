import { randomBytes } from "node:crypto";
import type { RunScriptOptions, RunScriptResult } from "@neo/host";
import { type AptPackage, CHANGELOG_LIMITS } from "@neo/shared";
import { compareDebianVersions } from "../vulns/debver.js";
import { byteLength, capBytes, clean } from "./text.js";

// Debian package changelogs (spec 7.2): `apt-get changelog <pkg>` on the host, or in a VM over ssh as the enrolled user (no
// root on either side), cut to the entries newer than the installed version.

/** A Debian package name (Policy 5.6.7), also the only shape that is ever handed to the script. */
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,99}$/;

/** At most this many packages are read for one group; security updates first. The rest is counted in a note. */
export const MAX_PACKAGES = 60;
/** What one package may print before it is cut off at the source (the changelog of a kernel is megabytes). */
const RAW_PER_PACKAGE = 2 * 1024 * 1024;
/** What one run may send back in all; more ends the run. */
const RAW_TOTAL = 16 * 1024 * 1024;
const HEADER = /^(\S+) \(([^)\s]+)\) [^;\n]+; urgency=/;
const MAX_LINE = 4000;

/**
 * The script. Constant text: package names come as arguments (`$2...`), the marker nonce as `$1`; nothing is spliced in. Each
 * package's text sits between two marker lines that carry the nonce, so a changelog cannot fake the end of its own section.
 */
export const CHANGELOG_SCRIPT = `nonce="$1"; shift
for p in "$@"; do
  echo "== neo-$nonce package $p"
  PAGER=cat LC_ALL=C timeout 40 apt-get -q changelog "$p" 2>&1 | head -c ${RAW_PER_PACKAGE}
  echo
  echo "== neo-$nonce end"
done
echo "== neo-$nonce done"
`;

export interface DebianItem {
	name: string;
	from: string | null;
	to: string;
	/** The changelog entries newer than `from`, newest first. */
	text: string;
	bytes: number;
	/** The entries were cut to the 64 KB per package. */
	truncated: boolean;
}

export interface DebianCollected {
	items: DebianItem[];
	bytes: number;
	notes: string[];
}

export interface DebianDeps {
	/** The terminal driver's `runScript`, bound. */
	runScript(options: RunScriptOptions): Promise<RunScriptResult>;
	/** For tests: the marker nonce. */
	nonce?: () => string;
}

/**
 * The entries of a changelog newer than `installed`, as they stand in the file (newest first). Reading stops at the first
 * entry that is not newer. Without an installed version only the newest entry is kept. `entries` is 0 for a text without a
 * single `package (version) dist; urgency=` header.
 */
export function cutChangelog(
	raw: string,
	installed: string | null,
): { text: string; entries: number } {
	const lines = clean(raw).split("\n");
	const out: string[] = [];
	let entries = 0;
	let keeping = false;
	for (const line of lines) {
		const header = HEADER.exec(line);
		if (header) {
			const version = header[2] ?? "";
			const newer =
				installed === null
					? entries === 0
					: compareDebianVersions(version, installed) > 0;
			if (!newer) break;
			entries += 1;
			keeping = true;
		}
		if (keeping) out.push(line.slice(0, MAX_LINE));
	}
	return { text: out.join("\n").trim(), entries };
}

/** Splits the script's output into the text of each package. A section that did not end is cut off at its start. */
export function splitSections(
	lines: string[],
	nonce: string,
): { sections: Map<string, string>; done: boolean } {
	const start = `== neo-${nonce} package `;
	const end = `== neo-${nonce} end`;
	const done = `== neo-${nonce} done`;
	const sections = new Map<string, string>();
	let name: string | null = null;
	let body: string[] = [];
	let finished = false;
	for (const line of lines) {
		if (line.startsWith(start)) {
			name = line.slice(start.length).trim();
			body = [];
		} else if (line === end) {
			if (name !== null) sections.set(name, body.join("\n"));
			name = null;
		} else if (line === done) {
			finished = true;
		} else if (name !== null) {
			body.push(line);
		}
	}
	return { sections, done: finished };
}

/** Security updates first, then the ones that restart workloads, then by name. */
function ranked(packages: AptPackage[]): AptPackage[] {
	return [...packages].sort(
		(a, b) =>
			Number(b.security) - Number(a.security) ||
			Number(b.restarts !== null) - Number(a.restarts !== null) ||
			a.name.localeCompare(b.name),
	);
}

/**
 * Reads the changelogs of the waiting packages of one target in a single run of one script. `target` is the machine name of a
 * VM, or undefined for the host. A package name that is not a Debian package name is never passed on.
 */
export async function collectDebian(
	deps: DebianDeps,
	target: string | undefined,
	packages: AptPackage[],
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DebianCollected> {
	const notes: string[] = [];
	const candidates = ranked(packages).filter((p) => {
		if (PACKAGE_NAME.test(p.name)) return true;
		notes.push("A package with an unusual name was skipped");
		return false;
	});
	const wanted = candidates.slice(0, MAX_PACKAGES);
	if (candidates.length > wanted.length)
		notes.push(
			`${candidates.length - wanted.length} more package${candidates.length - wanted.length === 1 ? "" : "s"} were not read`,
		);
	if (wanted.length === 0) return { items: [], bytes: 0, notes };

	const nonce = (deps.nonce ?? (() => randomBytes(12).toString("hex")))();
	const lines: string[] = [];
	let received = 0;
	const stop = new AbortController();
	const onAbort = () => stop.abort();
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	let tooMuch = false;
	try {
		const result = await deps.runScript({
			...(target !== undefined ? { target } : {}),
			script: CHANGELOG_SCRIPT,
			args: [nonce, ...wanted.map((p) => p.name)],
			timeoutMs: opts.timeoutMs ?? 60_000 + wanted.length * 20_000,
			signal: stop.signal,
			onLine: (line) => {
				received += line.length + 1;
				if (received > RAW_TOTAL) {
					tooMuch = true;
					stop.abort();
					return;
				}
				lines.push(line.slice(0, MAX_LINE));
			},
		});
		if (result.code !== 0 && lines.length === 0)
			throw new Error(`the script ended with exit ${result.code}`);
	} catch (error) {
		if (!tooMuch) {
			const why = (error instanceof Error ? error.message : String(error))
				.replace(/\s+/g, " ")
				.slice(0, 160);
			notes.push(`couldn't read the changelogs: ${why}`);
			return { items: [], bytes: 0, notes };
		}
	}
	if (tooMuch) notes.push("The answer was larger than expected and was cut");

	const { sections, done } = splitSections(lines, nonce);
	if (!done && !tooMuch) notes.push("The answer ended early");
	const items: DebianItem[] = [];
	let bytes = 0;
	let groupFull = false;
	for (const pkg of wanted) {
		const raw = sections.get(pkg.name);
		if (raw === undefined) {
			notes.push(`No changelog was read for ${pkg.name}`);
			continue;
		}
		const cut = cutChangelog(raw, pkg.from);
		if (cut.entries === 0) {
			const first = clean(raw)
				.split("\n")
				.find((l) => l.trim() !== "");
			notes.push(
				`No changelog entries for ${pkg.name}${first ? `: ${first.trim().slice(0, 120)}` : ""}`,
			);
			continue;
		}
		const capped = capBytes(cut.text, CHANGELOG_LIMITS.packageBytes);
		const size = byteLength(capped.text);
		if (bytes + size > CHANGELOG_LIMITS.groupBytes) {
			if (!groupFull)
				notes.push("The group's 256 KB were reached; the rest was left out");
			groupFull = true;
			continue;
		}
		bytes += size;
		items.push({
			name: pkg.name,
			from: pkg.from,
			to: pkg.to,
			text: capped.text,
			bytes: size,
			truncated: capped.cut,
		});
	}
	return { items, bytes, notes };
}
