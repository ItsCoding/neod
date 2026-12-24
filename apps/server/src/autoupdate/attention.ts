import type {
	AttentionItem,
	AutoUpdateKind,
	AutoUpdateOutcome,
	HeldPart,
	SafetyRef,
} from "@neo/shared";
import type { AutoUpdateStore, ItemRow, RunRow } from "./store.js";

// Home's attention list for auto-update (owner answer 1): a failed, rolled-back, reverted or held run, an item that is held
// and a reboot that waits. A run that updated or found nothing, with nothing waiting, is in the run history only.

const MAX_DETAIL = 500;
const MAX_PARTS = 3;

const cut = (text: string, max: number): string =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

const hrefOf = (item: ItemRow): string => `/maintenance/auto-update/${item.id}`;

const OUTCOME_TEXT: Partial<Record<AutoUpdateOutcome, string>> = {
	failed: "failed",
	"rolled-back": "was rolled back",
	reverted: "was reverted",
	held: "is waiting for you",
};

/** The safety copy of a run, in words. */
function safetyText(safety: SafetyRef): string {
	switch (safety.kind) {
		case "restic":
			return cut(
				`Safety copy: backup ${safety.snapshotId.slice(0, 8)}${
					safety.notBackedUp.length > 0
						? `; not backed up: ${safety.notBackedUp.join(", ")}`
						: ""
				}`,
				120,
			);
		case "vm-snapshot":
			return cut(`Safety copy: VM snapshot ${safety.name}`, 120);
		case "vm-backup":
			return cut(`Safety copy: VM backup ${safety.backupId}`, 120);
		case "host-bundle":
			return cut(`Safety copy: saved in ${safety.dir}`, 120);
	}
}

function partsText(parts: HeldPart[]): string {
	const shown = parts
		.slice(0, MAX_PARTS)
		.map((p) => cut(`${p.what}: ${p.detail}`, 70));
	const more = parts.length - shown.length;
	return `Waiting: ${shown.join("; ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function runItem(item: ItemRow, run: RunRow): AttentionItem | null {
	const outcome = run.outcome as AutoUpdateOutcome | null;
	if (outcome === null || run.seen) return null;
	const text = OUTCOME_TEXT[outcome];
	const hasParts = run.held.length > 0;
	if (!text && !hasParts) return null;
	const title = text
		? `Auto-update: ${item.name} ${text}`
		: `Auto-update: ${item.name} updated; some parts are waiting for you`;
	const detail = [
		run.summary ? cut(run.summary, 120) : "",
		run.safety ? safetyText(run.safety) : "",
		hasParts ? partsText(run.held) : "",
	]
		.filter(Boolean)
		.join(" ");
	return {
		id: `autoupdate-run:${item.id}`,
		level: run.level === "error" ? "error" : "warn",
		title: cut(title, 300),
		detail: cut(detail, MAX_DETAIL),
		href: hrefOf(item),
	};
}

/** How a host run could ask for a reboot in its summary (`host-pipeline.ts`, the ways out after "a reboot is needed"). */
const ASKS =
	/, (a reboot is waiting( for you \(unlock needed\))?|the reboot did not start \(.*\), it is waiting|cancelled before the reboot, it is waiting)/;

/**
 * A host run as it is shown while the kernel holds reboots (`AptService.kernelHold`): an earlier run's words and flag must not
 * ask for one either. The hold's own part is "Kernel", the parts that ask are "Reboot". The stored run stays as it was.
 */
export const underKernelHold = (run: RunRow): RunRow => ({
	...run,
	summary: run.summary.replace(ASKS, ""),
	held: run.held.filter((p) => p.what !== "Reboot"),
	rebootWaiting: false,
});

/** The attention items of every auto-update item, by the name of the item. */
export function autoUpdateAttention(
	store: AutoUpdateStore,
	opts: { stateLocked?: boolean; kernelHeld?: boolean } = {},
): AttentionItem[] {
	const out: AttentionItem[] = [];
	const items = [...store.items()].sort((a, b) => a.name.localeCompare(b.name));
	for (const item of items) {
		const stored = item.lastRunId ? store.run(item.lastRunId) : null;
		const run =
			stored && item.kind === "host" && opts.kernelHeld
				? underKernelHold(stored)
				: stored;
		if (run) {
			const entry = runItem(item, run);
			if (entry) out.push(entry);
			const kind = item.kind as AutoUpdateKind;
			if (
				run.outcome !== null &&
				run.rebootWaiting &&
				!run.seen &&
				(kind === "host" || kind === "vm")
			)
				out.push(
					kind === "host" && opts.stateLocked
						? {
								id: `autoupdate-reboot:${item.id}`,
								level: "warn",
								title: "Reboot waiting — you will need to unlock after it",
								detail:
									"Updates were installed that take effect after a reboot. neod does not reboot this host by itself: the encrypted state stays locked after a reboot until you unlock it. Reboot when you can unlock it afterwards.",
								href: hrefOf(item),
								action: "reboot",
							}
						: {
								id: `autoupdate-reboot:${item.id}`,
								level: "warn",
								title: cut(`Auto-update: ${item.name} needs a reboot`, 300),
								detail:
									"Updates were installed that take effect after a reboot, and it has not rebooted yet.",
								href: hrefOf(item),
							},
				);
		}
		if (item.holdReason !== null)
			out.push({
				id: `autoupdate-held:${item.id}`,
				level: "warn",
				title: cut(`Auto-update is held for ${item.name}`, 300),
				detail: cut(item.holdReason, MAX_DETAIL),
				href: hrefOf(item),
			});
	}
	return out;
}
