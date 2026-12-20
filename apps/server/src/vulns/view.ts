import {
	type AptPackage,
	type ExposureTier,
	type FixState,
	NeoError,
	type VulnDbStatus,
	type VulnDetailInput,
	type VulnDetailView,
	type VulnListInput,
	type VulnListRow,
	type VulnListView,
	type VulnScanStatus,
	type VulnTargetKind,
} from "@neo/shared";
import { type FixContext, fixState } from "./fix.js";
import type { VulnStore } from "./store.js";

const TIERS: ExposureTier[] = [
	"public",
	"public-access",
	"lan",
	"tailnet",
	"internal",
];

export interface VulnViewDeps {
	store: VulnStore;
	clock: () => number;
	/** The database status (for the scan line). */
	dbStatus: () => Promise<VulnDbStatus>;
	/** The scanner job that runs now, if any. */
	activeJob: () => { jobId: string; kind: string } | null;
	/** How many scanner requests wait behind it. */
	queued: () => number;
	/** The name shown for a target: the host's name, a machine's name, an image reference. */
	targetName: (kind: VulnTargetKind, ref: string) => string;
	/** The exposure tier of each target, keyed `<kind>:<ref>`. */
	exposures: (
		targets: Array<{ kind: VulnTargetKind; ref: string }>,
	) => Promise<Map<string, ExposureTier>>;
	/** The updates waiting in the host or a VM, or null when that is not known. */
	updatesOf: (
		kind: "host" | "vm",
		ref: string,
	) => Promise<readonly AptPackage[] | null>;
	/** What the registry says about the image reference now. */
	imageUpdate: (
		ref: string,
	) => { available: boolean; remoteDigest: string | null } | null;
	/** The id of the local image that carries the reference. */
	localImageId: (ref: string) => Promise<string | null>;
	needsLogin: (ref: string) => boolean;
	/** What a full scan covers now; a failure or a "not covered" of a target that is gone is not shown. Throws when not known. */
	knownTargets: () => Promise<Array<{ kind: VulnTargetKind; ref: string }>>;
}

export interface VulnViews {
	list(input: VulnListInput): Promise<VulnListView>;
	detail(input: VulnDetailInput): Promise<VulnDetailView>;
	/** Findings on Public and Public + Access targets that have a fix (the Dock badge). */
	publicFixable(): Promise<number>;
	/** Targets with a critical finding that has a fix, on a Public or Public + Access target (Home). */
	criticalPublicTargets(): Promise<string[]>;
	/** The scan line: database, newest full run, the targets whose last attempt failed or was not covered, what runs now, counts. */
	scanStatus(): Promise<VulnScanStatus>;
}

const key = (kind: string, ref: string) => `${kind}:${ref}`;

/** Which of the states of the same finding is shown when a target has several packages with the same id. */
const FIX_PRIORITY: FixState["kind"][] = [
	"apt-waiting",
	"image-fixed",
	"upstream-only",
	"image-unchecked",
	"image-private",
	"image-still",
	"image-none",
	"none",
];

export function createVulnViews(deps: VulnViewDeps): VulnViews {
	const { store } = deps;

	// What a full scan covers costs a Docker call and every VM's package list, and the scan line is polled. The answer is kept for
	// a minute. It is used only while it has already judged every target that is open now: a target that failed after it was
	// taken (a new image) makes the next poll ask again, so a fresh failure is never hidden by an old list.
	const KNOWN_TTL_MS = 60_000;
	let knownCache: {
		at: number;
		known: Set<string>;
		judged: Set<string>;
	} | null = null;
	async function knownNow(openKeys: string[]): Promise<Set<string>> {
		const now = deps.clock();
		if (
			knownCache &&
			now - knownCache.at >= 0 &&
			now - knownCache.at < KNOWN_TTL_MS &&
			openKeys.every((k) => knownCache?.judged.has(k))
		)
			return knownCache.known;
		const known = new Set(
			(await deps.knownTargets()).map((t) => key(t.kind, t.ref)),
		);
		knownCache = { at: now, known, judged: new Set(openKeys) };
		return known;
	}

	async function tiersOf(
		targets: Array<{ kind: VulnTargetKind; ref: string }>,
	): Promise<Map<string, ExposureTier>> {
		const out = await deps.exposures(targets);
		// a target without an answer is treated as reachable from the LAN: never understate how far it reaches
		for (const t of targets)
			if (!out.has(key(t.kind, t.ref))) out.set(key(t.kind, t.ref), "lan");
		return out;
	}

	const distinctTargets = (
		rows: Array<{ targetKind: VulnTargetKind; targetRef: string }>,
	) => {
		const seen = new Map<string, { kind: VulnTargetKind; ref: string }>();
		for (const r of rows)
			seen.set(key(r.targetKind, r.targetRef), {
				kind: r.targetKind,
				ref: r.targetRef,
			});
		return [...seen.values()];
	};

	async function fixContext(
		kind: VulnTargetKind,
		ref: string,
	): Promise<FixContext> {
		if (kind === "image") {
			const update = deps.imageUpdate(ref);
			const remote = update?.remoteDigest ?? null;
			return {
				aptCandidates: null,
				imageUpdate: update,
				imageCheck: remote ? store.imageCheck.get(remote) : null,
				localImageId: await deps.localImageId(ref),
				needsLogin: deps.needsLogin(ref),
			};
		}
		return {
			aptCandidates: await deps.updatesOf(kind, ref),
			imageUpdate: null,
			imageCheck: null,
		};
	}

	return {
		async list(input) {
			const rows = store.list({
				hasFix: input.fixOnly,
				...(input.severities.length > 0
					? { severities: input.severities }
					: {}),
				showIgnored: input.showIgnored,
			});
			const tiers = await tiersOf(distinctTargets(rows));
			const details = new Map<string, ReturnType<VulnStore["detail"]>>();
			const rowsByTier = new Map<ExposureTier, VulnListRow[]>(
				TIERS.map((t) => [t, []]),
			);
			for (const r of rows) {
				if (!details.has(r.cve)) details.set(r.cve, store.detail(r.cve));
				const d = details.get(r.cve);
				rowsByTier
					.get(tiers.get(key(r.targetKind, r.targetRef)) ?? "lan")
					?.push({
						...r,
						targetName: deps.targetName(r.targetKind, r.targetRef),
						score: d?.cvssScore ?? null,
						title: d?.title ?? null,
					});
			}
			return {
				groups: TIERS.map((tier) => ({
					tier,
					rows: rowsByTier.get(tier) ?? [],
				})),
				fixedSince: store.fixedSince(deps.clock()).map((f) => ({
					...f,
					targetName: deps.targetName(f.targetKind, f.targetRef),
				})),
			};
		},

		async detail(input) {
			const rows = store.list({
				targetKind: input.kind,
				targetRef: input.ref,
				cve: input.cve,
				showIgnored: true,
			});
			const first = rows[0];
			if (!first) throw new NeoError("NOT_FOUND", "No such finding");
			const tier =
				(await tiersOf([{ kind: input.kind, ref: input.ref }])).get(
					key(input.kind, input.ref),
				) ?? "lan";
			const ctx = await fixContext(input.kind, input.ref);
			const fixes = rows.map((r) => fixState({ kind: input.kind }, r, ctx));
			fixes.sort(
				(a, b) => FIX_PRIORITY.indexOf(a.kind) - FIX_PRIORITY.indexOf(b.kind),
			);
			const others = store
				.list({ cve: input.cve, showIgnored: true })
				.filter(
					(r) => !(r.targetKind === input.kind && r.targetRef === input.ref),
				);
			return {
				cve: input.cve,
				// `list` is most severe first
				severity: first.severity,
				detail: store.detail(input.cve),
				target: {
					kind: input.kind,
					ref: input.ref,
					name: deps.targetName(input.kind, input.ref),
					tier,
				},
				affected: rows.map((r) => ({
					pkg: r.pkg,
					installed: r.installed,
					fixed: r.fixed,
					status: r.status,
					severity: r.severity,
				})),
				fix: fixes[0] as FixState,
				ignored: first.ignored,
				ignoreNote: first.ignoreNote,
				alsoOn: distinctTargets(others).map((t) => ({
					kind: t.kind,
					ref: t.ref,
					name: deps.targetName(t.kind, t.ref),
				})),
				firstSeen: Math.min(...rows.map((r) => r.firstSeen)),
				lastSeen: Math.max(...rows.map((r) => r.lastSeen)),
			};
		},

		async publicFixable() {
			const rows = store.list({ hasFix: true });
			if (rows.length === 0) return 0;
			const tiers = await tiersOf(distinctTargets(rows));
			return rows.filter((r) => {
				const tier = tiers.get(key(r.targetKind, r.targetRef));
				return tier === "public" || tier === "public-access";
			}).length;
		},

		async scanStatus() {
			// The scan line reads the newest scan over every target; a scan of one target (after an upgrade) must not hide what
			// the full scan found. Failures and "not covered" come from each target's own newest attempt, in any run: only a
			// later scan of that target clears them.
			const run = store.lastEndedRun("all");
			let open = [...store.latestAttempts().values()].filter((t) => !t.ok);
			if (open.length > 0) {
				try {
					const known = await knownNow(open.map((t) => key(t.kind, t.ref)));
					open = open.filter((t) => known.has(key(t.kind, t.ref)));
				} catch {
					// what a full scan covers is not known now: show everything rather than drop a failure
				}
			}
			const counts = store.counts();
			const named = (t: { kind: VulnTargetKind; ref: string }) => ({
				kind: t.kind,
				ref: t.ref,
				name: deps.targetName(t.kind, t.ref),
			});
			return {
				db: await deps.dbStatus(),
				lastRun: run
					? {
							id: run.id,
							startedAt: run.startedAt,
							endedAt: run.endedAt,
							dbDate: run.dbDate,
							result: run.result,
							scope: run.scope,
							jobId: run.jobId,
							targets: run.targets.filter((t) => t.notCovered === undefined)
								.length,
							packages: run.targets.reduce(
								(n, t) => n + (t.ok ? (t.packages ?? 0) : 0),
								0,
							),
						}
					: null,
				failures: open
					.filter((t) => t.notCovered === undefined)
					.map((t) => ({ ...named(t), error: t.error ?? "the scan failed" })),
				notCovered: open
					.filter((t) => t.notCovered !== undefined)
					.map((t) => ({ ...named(t), reason: t.notCovered as string })),
				active: deps.activeJob(),
				queued: deps.queued(),
				findings: counts.findings,
				targets: counts.targets,
			};
		},

		async criticalPublicTargets() {
			const rows = store.list({ hasFix: true, severities: ["critical"] });
			if (rows.length === 0) return [];
			const tiers = await tiersOf(distinctTargets(rows));
			const names = new Set<string>();
			for (const r of rows) {
				const tier = tiers.get(key(r.targetKind, r.targetRef));
				if (tier === "public" || tier === "public-access")
					names.add(deps.targetName(r.targetKind, r.targetRef));
			}
			return [...names].sort();
		},
	};
}
