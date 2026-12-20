import {
	HttpsUrl,
	MAX_VULN_DESCRIPTION,
	MAX_VULN_REFERENCES,
	NeoError,
	ScannerText,
	type VulnDetail,
	type VulnFinding,
	VulnId,
	type VulnSeverity,
	type VulnStatus,
} from "@neo/shared";
import { z } from "zod";

// Reads the JSON of `trivy ... --format json`. It is untrusted: an image or a VM chooses what its packages are called, and a
// registry chooses the text of a description. Only the fields used are read, unknown fields are ignored, every text has a cap,
// and a report that does not match the schema fails the target (it is never read as "no findings").

/** More findings than this in one target: the report is refused, not cut (a cut list could hide the critical ones). */
export const MAX_FINDINGS_PER_TARGET = 20_000;
const MAX_RESULT_SECTIONS = 500;
const MAX_TITLE = 300;

const Optional = <T extends z.ZodType>(t: T) => t.nullish();

const CvssSource = z.object({
	V2Vector: Optional(z.string().max(500)),
	V3Vector: Optional(z.string().max(500)),
	V2Score: Optional(z.number()),
	V3Score: Optional(z.number()),
});

const RawVulnerability = z.object({
	VulnerabilityID: VulnId,
	PkgName: ScannerText(200),
	InstalledVersion: ScannerText(200),
	FixedVersion: Optional(z.string().max(400)),
	Status: Optional(z.string().max(40)),
	Severity: Optional(z.string().max(40)),
	Title: Optional(z.string().max(20_000)),
	Description: Optional(z.string().max(1_000_000)),
	CVSS: Optional(z.record(z.string().max(60), CvssSource)),
	References: Optional(z.array(z.string().max(2000)).max(5000)),
	PrimaryURL: Optional(z.string().max(2000)),
	PublishedDate: Optional(z.string().max(60)),
});

const RawResult = z.object({
	Target: Optional(z.string().max(1000)),
	Class: Optional(z.string().max(60)),
	Type: Optional(z.string().max(60)),
	// only the number of entries is used
	Packages: Optional(z.array(z.unknown()).max(1_000_000)),
	Vulnerabilities: Optional(
		z.array(RawVulnerability).max(MAX_FINDINGS_PER_TARGET),
	),
});

const RawReport = z.object({
	Metadata: Optional(
		z.object({
			OS: Optional(
				z.object({
					Family: Optional(z.string().max(60)),
					Name: Optional(z.string().max(60)),
				}),
			),
		}),
	),
	Results: Optional(z.array(RawResult).max(MAX_RESULT_SECTIONS)),
});

export interface TrivyReport {
	findings: VulnFinding[];
	/** What the report says about each id (without `updatedAt`, which the caller sets). */
	details: Map<string, Omit<VulnDetail, "updatedAt">>;
	/** The number of packages the report lists, or null when it lists none (an image scan does not ask for them). */
	packages: number | null;
	/** What Trivy recognised as the operating system; `family` is `none` or empty when it recognised nothing. */
	os: { family: string; name: string } | null;
	/** Whether the report has a result of class `os-pkgs`: Trivy emits one whenever it detected an OS it has a driver for. */
	osPkgsResult: boolean;
	/** The lines of Trivy's own log (stderr) that say it could not judge the operating system, capped. See `SCANNER_WARNINGS`. */
	warnings: string[];
}

/**
 * What Trivy 0.76.2 logs when it cannot judge an operating system's packages, and still exits 0 with no findings for them.
 * The scan then lists nothing, which is not the same as "nothing is wrong". Locked against the real binary by
 * `tests/integration-real/vulns-trivy.test.ts`.
 */
export const SCANNER_WARNINGS = {
	/** The release is newer than the binary's list: the report may hold no OS findings for lack of a database entry. */
	unknownRelease: "This OS version is not on the EOL list",
	/** The family has no driver: the OS result is dropped. */
	unsupportedOs: "Unsupported os",
	/** The package database is missing from the image. */
	noPackages: "No OS package is detected",
	/** The database was read for another Alpine release than the one of the image. */
	mixedAlpine: "Mixing Alpine versions is unsupported",
} as const;
const MAX_WARNING_LINES = 8;
const MAX_WARNING_LENGTH = 300;

/** The lines of the scanner's log that match one of the four messages above, and nothing else. */
export function scannerWarnings(stderr: string): string[] {
	const wanted = Object.values(SCANNER_WARNINGS);
	const out: string[] = [];
	for (const line of stderr.split("\n")) {
		if (!wanted.some((w) => line.includes(w))) continue;
		out.push(truncate(plain(line).trim(), MAX_WARNING_LENGTH));
		if (out.length >= MAX_WARNING_LINES) break;
	}
	return out;
}

const SEVERITIES: Record<string, VulnSeverity> = {
	CRITICAL: "critical",
	HIGH: "high",
	MEDIUM: "medium",
	LOW: "low",
};

const STATUSES: Record<string, VulnStatus> = {
	affected: "affected",
	fixed: "fixed",
	will_not_fix: "will_not_fix",
	fix_deferred: "fix_deferred",
	end_of_life: "end_of_life",
	// Not a status the app shows: read as affected, the safe way round.
	unknown: "affected",
	under_investigation: "affected",
};

const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** Control characters other than newline and tab out of a free text; it is shown as plain text only. */
function plain(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 0x0a || c === 0x09 || (c >= 0x20 && c !== 0x7f)) out += s[i];
	}
	return out;
}

const isHttps = (s: string) => HttpsUrl.safeParse(s).success;

/** The best score Trivy gives: NVD's v3, then any v3, then any v2. */
function bestCvss(
	cvss: Record<string, z.infer<typeof CvssSource>> | null | undefined,
): { score: number; vector: string | null } | null {
	if (!cvss) return null;
	const entries = Object.entries(cvss);
	const pick = (
		get: (
			s: z.infer<typeof CvssSource>,
		) => [number | null | undefined, string | null | undefined],
		prefer: string,
	) => {
		const candidates = entries
			.map(([source, s]) => ({ source, got: get(s) }))
			.filter(
				(
					c,
				): c is { source: string; got: [number, string | null | undefined] } =>
					typeof c.got[0] === "number" &&
					Number.isFinite(c.got[0]) &&
					c.got[0] >= 0 &&
					c.got[0] <= 10,
			);
		const nvd = candidates.find((c) => c.source === prefer);
		const best = nvd ?? candidates.sort((a, b) => b.got[0] - a.got[0])[0];
		return best
			? {
					score: best.got[0],
					vector: best.got[1] ? truncate(plain(best.got[1]), 200) : null,
				}
			: null;
	};
	return (
		pick((s) => [s.V3Score, s.V3Vector], "nvd") ??
		pick((s) => [s.V2Score, s.V2Vector], "nvd")
	);
}

function toEpoch(date: string | null | undefined): number | null {
	if (!date) return null;
	const t = Date.parse(date);
	return Number.isFinite(t) && t >= 0 ? t : null;
}

/**
 * Reads the text of a Trivy report. Throws a NeoError (`INVALID`) with a reason when it is not JSON, does not match the
 * schema, or lists more findings than the cap. `not_affected` findings are left out.
 */
export function readTrivyReport(text: string, stderr = ""): TrivyReport {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new NeoError("INVALID", "Trivy's report is not JSON");
	}
	const parsed = RawReport.safeParse(raw);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const where = issue?.path.slice(0, 4).join(".") ?? "";
		throw new NeoError(
			"INVALID",
			`Trivy's report does not match what neod reads (${truncate(plain(`${where}: ${issue?.message ?? ""}`), 120)})`,
		);
	}
	const report = parsed.data;
	const findings: VulnFinding[] = [];
	const details = new Map<string, Omit<VulnDetail, "updatedAt">>();
	let packages: number | null = null;
	for (const result of report.Results ?? []) {
		if (result.Packages) packages = (packages ?? 0) + result.Packages.length;
		for (const v of result.Vulnerabilities ?? []) {
			if (v.Status === "not_affected") continue;
			if (findings.length >= MAX_FINDINGS_PER_TARGET)
				throw new NeoError(
					"INVALID",
					`Trivy's report lists more than ${MAX_FINDINGS_PER_TARGET} findings`,
				);
			const fixed = v.FixedVersion?.trim()
				? plain(v.FixedVersion.trim())
				: null;
			if (fixed !== null && !ScannerText(400).safeParse(fixed).success)
				throw new NeoError(
					"INVALID",
					"Trivy's report has an unreadable fixed version",
				);
			const status: VulnStatus =
				(v.Status ? STATUSES[v.Status] : undefined) ??
				(v.Status ? "affected" : fixed ? "fixed" : "affected");
			findings.push({
				pkg: v.PkgName,
				installed: v.InstalledVersion,
				fixed,
				cve: v.VulnerabilityID,
				severity: SEVERITIES[(v.Severity ?? "").toUpperCase()] ?? "unknown",
				status,
			});

			if (details.has(v.VulnerabilityID)) continue;
			const cvss = bestCvss(v.CVSS);
			const references = [
				...new Set((v.References ?? []).filter(isHttps)),
			].slice(0, MAX_VULN_REFERENCES);
			const title = v.Title ? truncate(plain(v.Title).trim(), MAX_TITLE) : "";
			const description = v.Description
				? truncate(plain(v.Description).trim(), MAX_VULN_DESCRIPTION)
				: "";
			details.set(v.VulnerabilityID, {
				cve: v.VulnerabilityID,
				title: title || null,
				description: description || null,
				cvssScore: cvss?.score ?? null,
				cvssVector: cvss?.vector ?? null,
				publishedAt: toEpoch(v.PublishedDate),
				primaryUrl: v.PrimaryURL && isHttps(v.PrimaryURL) ? v.PrimaryURL : null,
				references,
			});
		}
	}
	const osRaw = report.Metadata?.OS;
	return {
		findings,
		details,
		packages,
		osPkgsResult: (report.Results ?? []).some((r) => r.Class === "os-pkgs"),
		warnings: scannerWarnings(stderr),
		os: osRaw
			? {
					family: plain(osRaw.Family ?? ""),
					name: plain(osRaw.Name ?? ""),
				}
			: null,
	};
}

/** Whether Trivy recognised an operating system. A report where it did not (family `none`) says nothing about the packages. */
export function osRecognised(report: TrivyReport): boolean {
	const family = report.os?.family.trim().toLowerCase() ?? "";
	return family !== "" && family !== "none";
}

/**
 * Why a report cannot be trusted to list the findings of the operating system's packages, or null when nothing says so. The
 * scanner exits 0 and lists no findings in each of these cases, so "no findings" would read as "clean" (spec section 10).
 * The one case it cannot see: a release on the binary's own list that the downloaded database does not cover yet.
 */
export function osGap(report: TrivyReport): string | null {
	const has = (m: string) => report.warnings.some((w) => w.includes(m));
	const label =
		report.os && osRecognised(report)
			? `${report.os.family} ${report.os.name}`.trim().slice(0, 80)
			: "this operating system";
	if (has(SCANNER_WARNINGS.unknownRelease))
		return `the scanner does not know ${label} yet, so it cannot say what is fixed`;
	if (has(SCANNER_WARNINGS.unsupportedOs))
		return `the scanner has no support for ${label}`;
	if (has(SCANNER_WARNINGS.noPackages))
		return "the image has no package database the scanner can read";
	if (has(SCANNER_WARNINGS.mixedAlpine))
		return "the image mixes Alpine releases, which the scanner does not support";
	// ActiveState images have no OS packages by design: Trivy 0.76.2 (`OSType.HasOSPackages`) emits no `os-pkgs` result
	// for them and logs nothing, and their language packages are still scanned.
	if (
		osRecognised(report) &&
		!report.osPkgsResult &&
		!NO_OS_PACKAGES.has(report.os?.family.trim().toLowerCase() ?? "")
	)
		return `the scanner reported no operating-system packages for ${label}`;
	return null;
}

/** The families Trivy recognises but never gives an `os-pkgs` result (`OSType.HasOSPackages` is false). */
const NO_OS_PACKAGES = new Set(["activestate"]);

const Version = z.object({
	Version: z.string().max(60),
	VulnerabilityDB: Optional(
		z.object({
			UpdatedAt: Optional(z.string().max(60)),
			DownloadedAt: Optional(z.string().max(60)),
		}),
	),
});

/** `trivy --version --format json`: the build date of the vulnerability database (`UpdatedAt`), null when there is none. */
export function readTrivyVersion(text: string): {
	version: string;
	dbDate: number | null;
	dbDownloadedAt: number | null;
} {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new NeoError("INVALID", "Trivy's version answer is not JSON");
	}
	const parsed = Version.safeParse(raw);
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			"Trivy's version answer is not what neod reads",
		);
	return {
		version: parsed.data.Version,
		dbDate: toEpoch(parsed.data.VulnerabilityDB?.UpdatedAt),
		dbDownloadedAt: toEpoch(parsed.data.VulnerabilityDB?.DownloadedAt),
	};
}
