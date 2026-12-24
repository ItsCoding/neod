import {
	APT_MAX_PACKAGES,
	type AptCheckResult,
	type AptPackage,
	kernelsBeside,
	newerKernelNote,
	parseKernelLines,
	SECURITY_KERNEL_HELD,
	workloadReason,
} from "@neo/shared";

// The log of neo-apt-check.service (install/units/neo-apt-check.service): three sections between marker lines, produced by
// apt-get in the C locale. The text can come from a repository neo does not control, so every line is matched against a
// strict pattern and a line that does not fit is dropped; nothing from the log is used as anything but display text.

export type ParsedCheck = Omit<AptCheckResult, "checkedAt">;

const NAME = /^[a-z0-9][a-z0-9+.-]{0,99}$/;
// A Debian version: epoch, upstream, revision; the characters Debian policy allows, bounded.
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+~:-]{0,99}$/;
const ORIGIN = /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,79}$/;
const MAX_LINE = 2000;
const MAX_LINES = 200_000;

/** `Inst name [from] (to Origin:Suite/Archive, Origin2:... [arch])` */
const INST =
	/^Inst (\S+)(?: \[([^\]]*)\])? \((\S+) ([^[\]()]*?)(?: \[[^\]]*\])*\)/;
/** `'url' name_version_arch.deb 12345 SHA256:...` (the version has `%3a` for an epoch colon). */
const URI =
	/^'[^']{1,1000}' ([a-z0-9][a-z0-9+.-]*)_(\S+?)_[a-z0-9-]+\.deb (\d{1,12})(?: |$)/;

/**
 * Whether one origin of a package is Debian's security archive: the origin `Debian-Security`, or an archive that ends in
 * `-security` served by the origin `Debian`. Any other repository can name itself what it likes; it does not count.
 */
export function isSecurityOrigin(origin: string): boolean {
	return (
		/^Debian-Security:/.test(origin) ||
		/^Debian:[^/]*\/[^/]*-security$/.test(origin)
	);
}

/** The lines of one `== name ==` section (empty when the marker is missing). */
function sectionOf(lines: string[], name: string): string[] | null {
	const start = lines.indexOf(`== ${name} ==`);
	if (start === -1) return null;
	const out: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^== [a-z]+ ==$/.test(line)) break;
		out.push(line);
	}
	return out;
}

/**
 * Reads the log of a check. Throws when the log is not a complete check (no end marker, no simulation), so a cut-off run
 * is never mistaken for "everything is up to date".
 */
export function parseCheckLog(text: string): ParsedCheck {
	const lines = text
		.split("\n", MAX_LINES)
		.map((l) => l.trimEnd().slice(0, MAX_LINE));
	if (!lines.includes("== end ==")) throw new Error("The check did not finish");
	const simulate = sectionOf(lines, "simulate");
	if (simulate === null) throw new Error("The check has no list of updates");
	const uris = sectionOf(lines, "uris") ?? [];
	const { waiting: kernels, manual } = parseKernelLines(
		(sectionOf(lines, "kernel") ?? []).join("\n"),
	);

	const sizes = new Map<string, number>();
	for (const line of uris) {
		const m = URI.exec(line);
		if (m?.[1] && m[3]) sizes.set(m[1], Number(m[3]));
	}

	const { packages, keptBack } = parseSimulate(simulate.join("\n"), sizes);
	const known = packages.map((p) => p.sizeBytes);
	// one that `upgrade` installs anyway (an image updated in place) is a package like the others
	const newer = manual.filter((k) => !packages.some((p) => p.name === k.meta));
	return {
		packages,
		keptBack,
		downloadBytes: known.every((s) => s !== null)
			? known.reduce<number>((sum, s) => sum + (s ?? 0), 0)
			: null,
		...(kernels.length > 0 ? { kernels } : {}),
		...(newer.length > 0 ? { manualKernels: newer } : {}),
	};
}

/**
 * Reads the output of `apt-get -s upgrade` (C locale): the `Inst` lines and the kept-back list. Every line is matched against
 * a strict pattern and a line that does not fit is dropped. The host check and the collection from VMs both use it. `sizes`
 * are the download sizes by package name, when the caller has them.
 */
export function parseSimulate(
	text: string,
	sizes: ReadonlyMap<string, number> = new Map(),
): { packages: AptPackage[]; keptBack: string[] } {
	const simulate = text
		.split("\n", MAX_LINES)
		.map((l) => l.trimEnd().slice(0, MAX_LINE));
	const packages: AptPackage[] = [];
	const seen = new Set<string>();
	const keptBack: string[] = [];
	let inKept = false;
	for (const line of simulate) {
		if (inKept) {
			if (line.startsWith("  ")) {
				for (const name of line.trim().split(/\s+/))
					if (NAME.test(name) && keptBack.length < 500) keptBack.push(name);
				continue;
			}
			inKept = false;
		}
		if (line.startsWith("The following packages have been kept back:")) {
			inKept = true;
			continue;
		}
		const m = INST.exec(line);
		if (!m) continue;
		const [, name, from, to, originText] = m;
		if (!name || !to || !NAME.test(name) || !VERSION.test(to)) continue;
		if (from !== undefined && from !== "" && !VERSION.test(from)) continue;
		if (seen.has(name)) continue;
		const origins = (originText ?? "")
			.split(",")
			.map((o) => o.trim())
			.filter((o) => ORIGIN.test(o));
		const security = origins.some(isSecurityOrigin);
		// Show the security origin when there is one, else the first.
		const origin = origins.find(isSecurityOrigin) ?? origins[0] ?? "unknown";
		if (packages.length >= APT_MAX_PACKAGES) break;
		seen.add(name);
		packages.push({
			name,
			from: from === undefined || from === "" ? null : from,
			to,
			origin,
			security,
			sizeBytes: sizes.get(name) ?? null,
			restarts: workloadReason(name),
		});
	}
	// Security first, then by name: the page shows what matters at the top.
	packages.sort(
		(a, b) =>
			Number(b.security) - Number(a.security) || a.name.localeCompare(b.name),
	);
	return { packages, keptBack };
}

/** At most `max` UTF-16 units (what an output schema counts), `…` where it was cut, never half of a surrogate pair. */
export function cutText(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 2);
	const end = last >= 0xd800 && last <= 0xdbff ? max - 2 : max - 1;
	return `${text.slice(0, end)}…`;
}

/** One line for the history: "3 updates found (1 security)". A security kernel that is only kept back counts too. */
export function summaryOfCheck(result: ParsedCheck): string {
	const kernels = kernelsBeside(result.packages, result.kernels).length;
	const n = result.packages.length + kernels;
	if (n === 0) {
		const newer = newerKernelNote(result.manualKernels);
		return newer ? `No updates, but ${newer}` : "Everything is up to date";
	}
	const security = result.packages.filter((p) => p.security).length + kernels;
	const held = result.kernels?.find((k) => k.held !== null)?.held;
	return `${n} update${n === 1 ? "" : "s"} found${security > 0 ? ` (${security} security)` : ""}${held ? `; ${SECURITY_KERNEL_HELD}: ${held}` : ""}`;
}
