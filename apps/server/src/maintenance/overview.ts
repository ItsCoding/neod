import {
	type AptPackage,
	type AptStatusView,
	type ExposureTier,
	type Machine,
	type NeoUpdateState,
	newerKernelNote,
	type OverviewRow,
	type OverviewState,
	securityKernelNote,
	type VmCheckView,
} from "@neo/shared";
import { cutText } from "../updates/apt/parse.js";
import type { ExposureFacts, ExposureTarget } from "./exposure.js";
import { exposureOf } from "./exposure.js";

/** What the Overview reads. Each source is optional where its feature can be off. */
export interface OverviewDeps {
	apt: { status(): Promise<AptStatusView> };
	/** Docker image updates; without it (Docker off) there are no image rows. */
	images?: {
		status(ref: string): {
			checkedAt: number;
			available: boolean;
			remoteDigest: string | null;
			error: string | null;
		} | null;
		usedRefs(): Promise<string[]>;
		/** Resolves when the checks that ended jobs asked for are stored (a pull just ended: its answer is not in yet). */
		idle?(): Promise<void>;
	};
	/** The digest this host has of an image, for the row (null when it has none). */
	localDigest?: (ref: string) => Promise<string | null>;
	/**
	 * Every digest this host has of the image's repository. The stored check says "newer" while none of them is the registry's
	 * (as the check itself decides); when one is, the check is stale (a pull ended since) and the image is not a row.
	 */
	localDigests?: (ref: string) => Promise<string[]>;
	/** How long a read waits for `images.idle` (default `IMAGE_WAIT_MS`). */
	imageWaitMs?: number;
	/** How many containers run each image reference. */
	containerCounts?: () => Promise<Record<string, number>>;
	neo?: { state(): Promise<NeoUpdateState> };
	machines: () => Machine[];
	vms: {
		view(machine: Machine): VmCheckView;
		coverage(machine: Machine): {
			covered: boolean;
			reason: string | null;
			action: "enrol" | "start" | null;
		};
	};
	exposureFacts: () => Promise<ExposureFacts>;
	hostname: () => string;
	/** A source that fails must not take the page down; it becomes a failed row (or is left out). */
	onError?: (what: string, error: unknown) => void;
}

export interface Overview {
	rows(): Promise<OverviewRow[]>;
}

/** How long a read waits for the image re-checks that ended jobs started. */
export const IMAGE_WAIT_MS = 3000;

/** Waits for `work` (when there is some) for at most `ms`; a failure of it is not the caller's. */
async function waitAtMost(
	work: Promise<unknown> | undefined,
	ms: number,
): Promise<void> {
	if (!work) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cap = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
	try {
		await Promise.race([work.catch(() => undefined), cap]);
	} finally {
		clearTimeout(timer);
	}
}

const HOLD_SUFFIX: Record<
	NonNullable<AptStatusView["kernelHold"]>["why"],
	string
> = {
	"not-used": " · old kernel still running",
	incomplete: " · do not reboot, kernel incomplete",
	unreadable: " · /boot cannot be read",
};

const MAX_REASON = 300;
const reasonOf = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, MAX_REASON);

/** "3 updates (1 security)" */
export function updatesSummary(packages: AptPackage[]): string {
	const n = packages.length;
	const security = packages.filter((p) => p.security).length;
	return `${n} update${n === 1 ? "" : "s"}${security > 0 ? ` (${security} security)` : ""}`;
}

const stateOfPackages = (packages: AptPackage[]): OverviewState =>
	packages.length === 0
		? "ok"
		: packages.some((p) => p.security)
			? "security"
			: "updates";

export function createOverview(deps: OverviewDeps): Overview {
	async function hostRow(facts: ExposureFacts): Promise<OverviewRow> {
		const base = {
			kind: "host" as const,
			ref: "host",
			name: deps.hostname(),
			exposure: exposureOf({ kind: "host" }, facts),
			action: null,
		};
		let status: AptStatusView;
		try {
			status = await deps.apt.status();
		} catch (error) {
			deps.onError?.("overview host", error);
			return {
				...base,
				summary: `couldn't read the host's updates: ${reasonOf(error)}`,
				state: "failed",
				updates: null,
				reason: reasonOf(error),
			};
		}
		if (!status.available)
			return {
				...base,
				summary: "Not covered: the host's helper does not answer",
				state: "not-covered",
				updates: null,
				reason: "the host's helper does not answer",
			};
		// while the kernel holds reboots the row must not say that one is waiting
		const reboot = status.kernelHold
			? HOLD_SUFFIX[status.kernelHold.why]
			: status.reboot.required
				? " · reboot waiting"
				: "";
		if (status.lastCheckError)
			return {
				...base,
				summary: `last check failed: ${status.lastCheckError}${reboot}`,
				state: "failed",
				updates: status.lastCheck?.packages ?? null,
				reason: status.lastCheckError,
			};
		if (!status.lastCheck)
			return {
				...base,
				summary: `not checked yet${reboot}`,
				state: "failed",
				updates: null,
				reason: "not checked yet",
			};
		const { packages, kernels, manualKernels } = status.lastCheck;
		// A security kernel is only kept back by `upgrade`, so it is in none of the packages. A newer kernel of the main archive
		// is named and nothing more: no security update, and the row's state stays what the packages make it.
		const kernel = securityKernelNote(packages, kernels);
		const waiting = [
			packages.length > 0 ? updatesSummary(packages) : null,
			// (without its full stop: more may follow it)
			kernel?.replace(/\.$/, "") ?? null,
			newerKernelNote(manualKernels),
		]
			.filter((part) => part !== null)
			.join(" · ");
		return {
			...base,
			// `OverviewRow.summary` takes 400: a longer one would fail the whole overview. The reboot hint is not what is cut.
			summary:
				cutText(
					waiting
						? `${waiting.charAt(0).toUpperCase()}${waiting.slice(1)}`
						: "Up to date",
					400 - reboot.length,
				) + reboot,
			state: kernel ? "security" : stateOfPackages(packages),
			updates: packages,
			reason: null,
		};
	}

	function vmRow(machine: Machine, facts: ExposureFacts): OverviewRow {
		const view = deps.vms.view(machine);
		const live = deps.vms.coverage(machine);
		const base = {
			kind: "vm" as const,
			ref: machine.id,
			name: machine.name,
			exposure: exposureOf({ kind: "vm", ref: machine.id }, facts),
			collectedAt: view.collectedAt,
			dataAt: view.dataAt,
			listsAgeMs: view.listsAgeMs,
			rebootRequired: view.rebootRequired,
			upgrade: view.upgrade,
		};
		if (view.coverage === "not-covered")
			return {
				...base,
				summary: `Not covered: ${view.reason ?? "unknown"}`,
				state: "not-covered",
				updates: null,
				reason: view.reason,
				action: live.covered ? null : live.action,
			};
		if (view.coverage === "failed")
			return {
				...base,
				summary: view.reason ?? "couldn't check",
				state: "failed",
				updates: view.updates.length > 0 ? view.updates : null,
				reason: view.reason,
				action: null,
			};
		return {
			...base,
			summary:
				(view.updates.length === 0
					? "Up to date"
					: updatesSummary(view.updates)) +
				(view.rebootRequired ? " · reboot waiting" : ""),
			state: stateOfPackages(view.updates),
			updates: view.updates,
			reason: null,
			action: null,
		};
	}

	async function imageRows(facts: ExposureFacts): Promise<OverviewRow[]> {
		const { images } = deps;
		if (!images) return [];
		let refs: string[];
		try {
			refs = await images.usedRefs();
		} catch (error) {
			deps.onError?.("overview images", error);
			return [];
		}
		// A pull or a deploy that just ended refreshes the stored checks; a page that reads now waits for that, but not for long: an
		// unreachable registry (a 15 s limit per request, one after the other) must not hold the overview, the Dock badge or the
		// changelogs. The digest comparison below drops an image the host already has, so the wait is only an optimisation.
		await waitAtMost(images.idle?.(), deps.imageWaitMs ?? IMAGE_WAIT_MS);
		const counts: Record<string, number> =
			(await deps.containerCounts?.().catch(() => ({}))) ?? {};
		const rows: OverviewRow[] = [];
		for (const ref of refs) {
			const update = images.status(ref);
			// An image with nothing waiting is not a row: this page lists what needs a look.
			if (!update || (!update.available && !update.error)) continue;
			const stacks = facts.imageStacks[ref] ?? [];
			const target: ExposureTarget = { kind: "image", ref };
			const base = {
				kind: "image" as const,
				ref,
				name: ref,
				exposure: exposureOf(target, facts),
				action: null,
			};
			if (update.error && !update.available) {
				rows.push({
					...base,
					summary: `couldn't check: ${update.error}`.slice(0, 400),
					state: "failed",
					updates: null,
					reason: update.error.slice(0, MAX_REASON),
				});
				continue;
			}
			// The stored check can be older than a pull: what the host has now decides.
			// (one read of the host's image list per image: the row's own digest is the first of them)
			const have = (
				(await deps.localDigests?.(ref).catch(() => null)) ?? [
					await deps.localDigest?.(ref).catch(() => null),
				]
			).filter((d): d is string => typeof d === "string" && d !== "");
			if (update.remoteDigest !== null && have.includes(update.remoteDigest))
				continue;
			const local = have[0] ?? null;
			rows.push({
				...base,
				summary: "A newer image is at the registry",
				state: "updates",
				updates: {
					ref,
					localDigest: local,
					remoteDigest: update.remoteDigest,
					checkedAt: update.checkedAt,
					error: null,
					usedBy: stacks,
					containers: counts[ref] ?? 0,
				},
				reason: null,
			});
		}
		return rows.sort((a, b) => a.name.localeCompare(b.name));
	}

	async function neoRow(): Promise<OverviewRow | null> {
		if (!deps.neo) return null;
		const base = {
			kind: "neo" as const,
			ref: "neo",
			exposure: null as ExposureTier | null,
			action: null,
			updates: null,
		};
		try {
			const state = await deps.neo.state();
			if (!state.available)
				return {
					...base,
					name: state.runningVersion,
					summary: "Not covered: neod cannot update itself on this host",
					state: "not-covered",
					reason: "neod cannot update itself on this host",
				};
			if (state.pending)
				return {
					...base,
					name: state.runningVersion,
					summary: `Version ${state.pending.version} is uploaded and waits for your go`,
					state: "updates",
					reason: null,
				};
			return {
				...base,
				name: state.runningVersion,
				summary: "Up to date (updates arrive as an upload)",
				state: "ok",
				reason: null,
			};
		} catch (error) {
			deps.onError?.("overview neod", error);
			return {
				...base,
				name: "neo",
				summary: `couldn't read neod's state: ${reasonOf(error)}`,
				state: "failed",
				reason: reasonOf(error),
			};
		}
	}

	return {
		async rows() {
			const facts = await deps.exposureFacts().catch((error) => {
				deps.onError?.("overview exposure", error);
				return null;
			});
			const safe: ExposureFacts = facts ?? {
				hostnames: [],
				stacks: [],
				exposures: [],
				routes: [],
				bridged: [],
				imageStacks: {},
			};
			const vms = [...deps.machines()]
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((m) => vmRow(m, safe));
			const [host, images, neo] = await Promise.all([
				hostRow(safe),
				imageRows(safe),
				neoRow(),
			]);
			return [host, ...vms, ...images, ...(neo ? [neo] : [])].map((row) =>
				// Without the tables the tiers are unknown: show none rather than a wrong "internal".
				facts ? row : { ...row, exposure: null },
			);
		},
	};
}
