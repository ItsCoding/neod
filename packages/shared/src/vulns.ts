import { z } from "zod";
import { EpochMs } from "./terminal.js";

// Vulnerabilities (Maintenance M2, spec section 6): what Trivy found in the host, the Debian VMs and the images. Everything
// here comes from a scanner's JSON, which is untrusted: every string has a cap and nothing is rendered as markup.

/** Trivy's severities; anything else it prints is `unknown`. */
export const VulnSeverity = z.enum([
	"critical",
	"high",
	"medium",
	"low",
	"unknown",
]);
export type VulnSeverity = z.infer<typeof VulnSeverity>;

/** Most severe first. */
export const VULN_SEVERITY_ORDER: readonly VulnSeverity[] = [
	"critical",
	"high",
	"medium",
	"low",
	"unknown",
];

/**
 * Trivy's `Status` of a finding, narrowed to the five the app shows. `not_affected` findings are dropped when the report
 * is read; `unknown` and `under_investigation` are read as `affected`.
 */
export const VulnStatus = z.enum([
	"affected",
	"fixed",
	"will_not_fix",
	"fix_deferred",
	"end_of_life",
]);
export type VulnStatus = z.infer<typeof VulnStatus>;

/** What is scanned. neo itself is not (it ships no OS packages of its own). */
export const VulnTargetKind = z.enum(["host", "vm", "image"]);
export type VulnTargetKind = z.infer<typeof VulnTargetKind>;

/** A vulnerability id: CVE-2026-1234, GHSA-xxxx-xxxx-xxxx, DSA-1234-1, RUSTSEC-2026-0001. */
export const VulnId = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/, "not a vulnerability id");

/** A name or version printed by a scanner: bounded, no control characters. */
const noControl = (s: string) => {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return false;
	}
	return true;
};
export const ScannerText = (max: number) =>
	z.string().min(1).max(max).refine(noControl, "control characters");

export const VulnTargetRef = z.string().min(1).max(300).refine(noControl);

/** One row of `vuln_finding`, as the store keeps it and the first scan or the next one reports it. */
export const VulnFinding = z.object({
	pkg: ScannerText(200),
	installed: ScannerText(200),
	/** Trivy lists several versions ("1.2.3, 2.0.1") when more than one branch has a fix. Null when there is none. */
	fixed: ScannerText(400).nullable(),
	cve: VulnId,
	severity: VulnSeverity,
	status: VulnStatus,
});
export type VulnFinding = z.infer<typeof VulnFinding>;

export const MAX_VULN_REFERENCES = 12;
export const MAX_VULN_DESCRIPTION = 4096;

/** An https link and nothing else (no `javascript:`, `data:`, `http:`). */
export const HttpsUrl = z
	.string()
	.max(500)
	.refine((s) => {
		try {
			const u = new URL(s);
			return u.protocol === "https:" && u.username === "" && u.password === "";
		} catch {
			return false;
		}
	}, "not an https link");

/** What is known about one vulnerability id, whichever target it was found in. */
export const VulnDetail = z.object({
	cve: VulnId,
	title: z.string().max(300).nullable(),
	description: z.string().max(MAX_VULN_DESCRIPTION).nullable(),
	cvssScore: z.number().min(0).max(10).nullable(),
	cvssVector: z.string().max(200).nullable(),
	publishedAt: EpochMs.nullable(),
	primaryUrl: HttpsUrl.nullable(),
	references: z.array(HttpsUrl).max(MAX_VULN_REFERENCES),
	updatedAt: EpochMs,
});
export type VulnDetail = z.infer<typeof VulnDetail>;

/** A finding with the ignore note, as the list shows it. */
export const VulnFindingRow = VulnFinding.extend({
	targetKind: VulnTargetKind,
	targetRef: VulnTargetRef,
	firstSeen: EpochMs,
	lastSeen: EpochMs,
	ignored: z.boolean(),
	ignoreNote: z.string().max(300).nullable(),
});
export type VulnFindingRow = z.infer<typeof VulnFindingRow>;

export const VulnScanResult = z.enum(["running", "ok", "partial", "failed"]);
export type VulnScanResult = z.infer<typeof VulnScanResult>;

/** What a scan found for one target; kept in the run's `targets` column. */
export const VulnScanTarget = z.object({
	kind: VulnTargetKind,
	ref: VulnTargetRef,
	ok: z.boolean(),
	/** Why the target failed. */
	error: z.string().max(300).nullable(),
	/** How many packages the scanner looked at (host and VMs; null for an image, where listing them all would make the report huge). */
	packages: z.number().int().nonnegative().nullable(),
	/**
	 * The operating system family the scanner recognised in an image (`alpine`, `debian`), or null when it recognised none
	 * (a scratch or language-only image). Absent in runs stored before this was kept and for hosts and VMs. "Check new image"
	 * reads it to know whether the local findings came from OS packages.
	 */
	os: z.string().max(60).nullable().optional(),
	/**
	 * Why the scan did not look at the target (a Debian testing VM, an Ubuntu VM, a VM whose package list has not been
	 * collected). Set only when `ok` is false and `error` is null: that is not a failure, but nothing was scanned either.
	 */
	notCovered: z.string().max(300).optional(),
	added: z.number().int().nonnegative(),
	/** Findings the scan no longer reports (fixed or gone), at most 200 kept for "fixed since the last scan". */
	fixed: z
		.array(
			z.object({
				pkg: ScannerText(200),
				cve: VulnId,
				severity: VulnSeverity,
			}),
		)
		.max(200),
});
export type VulnScanTarget = z.infer<typeof VulnScanTarget>;

export const VulnScanRun = z.object({
	id: z.string().max(60),
	startedAt: EpochMs,
	endedAt: EpochMs.nullable(),
	/** When the vulnerability database the scan used was built. */
	dbDate: EpochMs.nullable(),
	targets: z.array(VulnScanTarget).max(500),
	result: VulnScanResult,
	jobId: z.string().max(40).nullable(),
	/** `all`: every target; `targets`: only the ones named. */
	scope: z.enum(["all", "targets"]),
});
export type VulnScanRun = z.infer<typeof VulnScanRun>;

/** What `vuln_image_check` keeps for a remote image digest. */
export const VulnImageCheck = z.object({
	remoteDigest: ScannerText(200),
	/** The local image the comparison was made against; a check against another one does not count. */
	localDigest: ScannerText(200).nullable(),
	checkedAt: EpochMs,
	/** CVEs of the local image that the remote image no longer has. */
	fixes: z.array(VulnId).max(5000),
	stillAffected: z.array(VulnId).max(5000),
});
export type VulnImageCheck = z.infer<typeof VulnImageCheck>;

/** The state of the vulnerability database: amber after 3 days, scans refused after 7 (spec section 6.2). */
export const VulnDbState = z.enum([
	"ok",
	"old",
	"too-old",
	"missing",
	"not-installed",
	"error",
]);
export type VulnDbState = z.infer<typeof VulnDbState>;

export const VulnDbStatus = z.object({
	state: VulnDbState,
	/** When the database was built. */
	dbDate: EpochMs.nullable(),
	/** Whole days since then. */
	ageDays: z.number().int().nonnegative().nullable(),
	/** Why the state is not ok, in plain words. */
	message: z.string().max(300).nullable(),
});
export type VulnDbStatus = z.infer<typeof VulnDbStatus>;

export const VULN_DB_OLD_DAYS = 3;
export const VULN_DB_TOO_OLD_DAYS = 7;

// ---- what the Vulnerabilities tab reads (routers/vulns.ts) ----

/**
 * Where a fix is, for one finding (spec section 6.5). The text of each is composed by the page.
 *
 * - `apt-waiting`: host or VM; the fixed version is at most the apt candidate, so the waiting updates include it.
 * - `upstream-only`: host or VM; a fixed version exists, the waiting updates do not reach it ("not yet in Debian").
 * - `none`: no fixed version; Trivy's status says why ("will not fix").
 * - `image-unchecked`: an update of the image is waiting and nobody has looked at what it fixes: Check new image.
 * - `image-private`: the image needs a registry login, so it cannot be checked before it is pulled.
 * - `image-fixed` / `image-still`: the new image was checked and does / does not carry the fix.
 * - `image-none`: no newer image yet.
 */
export const FixState = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("apt-waiting"),
		fixedIn: z.string().max(400),
		/** The version the waiting update installs. */
		candidate: z.string().max(120),
		/** How many updates are waiting in the target. */
		waiting: z.number().int().nonnegative(),
		/** The package restarts workloads or needs a reboot. */
		restarts: z.string().max(200).nullable(),
	}),
	z.object({ kind: z.literal("upstream-only"), fixedIn: z.string().max(400) }),
	z.object({ kind: z.literal("none"), status: VulnStatus }),
	z.object({
		kind: z.literal("image-unchecked"),
		remoteDigest: z.string().max(200),
	}),
	z.object({ kind: z.literal("image-private") }),
	z.object({
		kind: z.literal("image-fixed"),
		remoteDigest: z.string().max(200),
		checkedAt: EpochMs,
	}),
	z.object({
		kind: z.literal("image-still"),
		remoteDigest: z.string().max(200),
		checkedAt: EpochMs,
	}),
	z.object({ kind: z.literal("image-none") }),
]);
export type FixState = z.infer<typeof FixState>;

export const VulnListInput = z.strictObject({
	/** Only findings that have a fixed version. */
	fixOnly: z.boolean().default(true),
	/** Empty: every severity. */
	severities: z.array(VulnSeverity).max(5).default([]),
	showIgnored: z.boolean().default(false),
});
export type VulnListInput = z.infer<typeof VulnListInput>;

const ExposureTierName = z.enum([
	"public",
	"public-access",
	"lan",
	"tailnet",
	"internal",
]);

export const VulnListRow = VulnFindingRow.extend({
	targetName: z.string().max(300),
	score: z.number().min(0).max(10).nullable(),
	title: z.string().max(300).nullable(),
});
export type VulnListRow = z.infer<typeof VulnListRow>;

export const VulnTierGroup = z.object({
	tier: ExposureTierName,
	rows: z.array(VulnListRow).max(50_000),
});
export type VulnTierGroup = z.infer<typeof VulnTierGroup>;

export const VulnFixedSince = z.object({
	targetKind: VulnTargetKind,
	targetRef: VulnTargetRef,
	targetName: z.string().max(300),
	pkg: z.string().max(200),
	cve: VulnId,
	severity: VulnSeverity,
	at: EpochMs,
});
export type VulnFixedSince = z.infer<typeof VulnFixedSince>;

/** All five tiers, in order (Public first), each with its findings; and what the last day's scans stopped reporting. */
export const VulnListView = z.object({
	groups: z.array(VulnTierGroup).length(5),
	fixedSince: z.array(VulnFixedSince).max(500),
});
export type VulnListView = z.infer<typeof VulnListView>;

export const VulnDetailInput = z.strictObject({
	cve: VulnId,
	kind: VulnTargetKind,
	ref: VulnTargetRef,
});
export type VulnDetailInput = z.infer<typeof VulnDetailInput>;

export const VulnAffected = z.object({
	pkg: z.string().max(200),
	installed: z.string().max(200),
	fixed: z.string().max(400).nullable(),
	status: VulnStatus,
	severity: VulnSeverity,
});
export type VulnAffected = z.infer<typeof VulnAffected>;

export const VulnDetailView = z.object({
	cve: VulnId,
	severity: VulnSeverity,
	/** What Trivy says about the id; null when no detail was stored. */
	detail: VulnDetail.nullable(),
	target: z.object({
		kind: VulnTargetKind,
		ref: VulnTargetRef,
		name: z.string().max(300),
		tier: ExposureTierName,
	}),
	/** The packages of the target this id is in. */
	affected: z.array(VulnAffected).min(1).max(200),
	fix: FixState,
	ignored: z.boolean(),
	ignoreNote: z.string().max(300).nullable(),
	/** The other targets with the same id. */
	alsoOn: z
		.array(
			z.object({
				kind: VulnTargetKind,
				ref: VulnTargetRef,
				name: z.string().max(300),
			}),
		)
		.max(100),
	firstSeen: EpochMs,
	lastSeen: EpochMs,
});
export type VulnDetailView = z.infer<typeof VulnDetailView>;

export const VulnIgnoreInput = z.strictObject({
	kind: VulnTargetKind,
	ref: VulnTargetRef,
	cve: VulnId,
	note: z
		.string()
		.max(300)
		.refine((s) => noControl(s), "control characters")
		.optional(),
});
export type VulnIgnoreInput = z.infer<typeof VulnIgnoreInput>;

export const VulnUnignoreInput = z.strictObject({
	kind: VulnTargetKind,
	ref: VulnTargetRef,
	cve: VulnId,
});
export type VulnUnignoreInput = z.infer<typeof VulnUnignoreInput>;

export const VulnScanRunInput = z.strictObject({
	/** Absent: every target. */
	targets: z
		.array(z.strictObject({ kind: VulnTargetKind, ref: VulnTargetRef }))
		.min(1)
		.max(100)
		.optional(),
});
export type VulnScanRunInput = z.infer<typeof VulnScanRunInput>;

export const VulnJobStart = z.object({
	/** The job that started; null when the request waits behind a running scanner job. */
	jobId: z.string().max(40).nullable(),
	queued: z.boolean(),
	/** A database update was asked for first (the database was missing or too old). */
	withDbUpdate: z.boolean(),
});
export type VulnJobStart = z.infer<typeof VulnJobStart>;

const VulnTargetName = z.object({
	kind: VulnTargetKind,
	ref: VulnTargetRef,
	name: z.string().max(300),
});

export const VulnScanStatus = z.object({
	db: VulnDbStatus,
	/** The newest scan over every target that has ended; single-target scans do not replace it. */
	lastRun: z
		.object({
			id: z.string().max(60),
			startedAt: EpochMs,
			endedAt: EpochMs.nullable(),
			dbDate: EpochMs.nullable(),
			result: VulnScanResult,
			scope: z.enum(["all", "targets"]),
			jobId: z.string().max(40).nullable(),
			/** Targets the run scanned (or failed to scan); not-covered targets are not counted. */
			targets: z.number().int().nonnegative(),
			/** Packages the host and VMs of this run have (images are not counted). */
			packages: z.number().int().nonnegative(),
		})
		.nullable(),
	/**
	 * The targets whose newest scan attempt, in any run, failed, with the reason (never shown as clean). Only a later
	 * successful scan of the same target clears an entry.
	 */
	failures: z
		.array(VulnTargetName.extend({ error: z.string().max(300) }))
		.max(500),
	/** The targets whose newest scan attempt found they cannot be scanned (not an error), with the reason. */
	notCovered: z
		.array(VulnTargetName.extend({ reason: z.string().max(300) }))
		.max(500),
	/** A scanner job that runs now. */
	active: z
		.object({ jobId: z.string().max(40), kind: z.string().max(40) })
		.nullable(),
	queued: z.number().int().nonnegative(),
	/** Findings and targets with findings (ignored ones included). */
	findings: z.number().int().nonnegative(),
	targets: z.number().int().nonnegative(),
});
export type VulnScanStatus = z.infer<typeof VulnScanStatus>;

export const VulnImageCheckInput = z.strictObject({
	ref: z.string().min(1).max(300),
});
export type VulnImageCheckInput = z.infer<typeof VulnImageCheckInput>;
