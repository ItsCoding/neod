import type {
	AutoUpdateItemView,
	AutoUpdateKind,
	AutoUpdateMode,
	AutoUpdateOutcome,
	AutoUpdateSchedule,
	HeldPart,
	RunStep,
	SafetyRef,
} from "@neo/shared";
import { isKernelPackage } from "@neo/shared";
import type { BadgeKind } from "@/components/ui/badge";
import { timeAgo } from "@/features/settings/format";
import { formatClock } from "@/lib/format";

export const KIND_LABEL: Record<AutoUpdateKind, string> = {
	stack: "Stack",
	"image-project": "Image project",
	vm: "Machine",
	host: "Host",
	container: "Container",
};

/** The filter chips of the items table, in the order of the page. */
export const KIND_FILTERS: { value: "all" | AutoUpdateKind; label: string }[] =
	[
		{ value: "all", label: "All" },
		{ value: "stack", label: "Stacks" },
		{ value: "vm", label: "Machines" },
		{ value: "host", label: "Host" },
		{ value: "container", label: "Containers" },
		{ value: "image-project", label: "Image projects" },
	];

export const MODE_LABEL: Record<AutoUpdateMode, string> = {
	off: "off",
	notify: "notify",
	auto: "auto",
};

export const MODE_HELP: Record<AutoUpdateMode, string> = {
	off: "Updates are neither looked for nor listed.",
	notify: "Updates are listed; you apply them yourself.",
	auto: "neod updates by itself inside the window, with a safety copy first.",
};

export const OUTCOME_LABEL: Record<AutoUpdateOutcome, string> = {
	updated: "Updated",
	nothing: "Nothing to update",
	held: "Held",
	"rolled-back": "Rolled back",
	reverted: "Reverted",
	failed: "Failed",
};

export const OUTCOME_BADGE: Record<AutoUpdateOutcome, BadgeKind> = {
	updated: "success",
	nothing: "neutral",
	held: "warn",
	"rolled-back": "warn",
	reverted: "warn",
	failed: "error",
};

/** The colour of a run: its own level wins over the outcome's. */
export function runBadge(
	outcome: AutoUpdateOutcome | null,
	level: "warn" | "error" | null,
): { kind: BadgeKind; label: string } {
	if (outcome === null) return { kind: "running", label: "Running" };
	return {
		kind: level ?? OUTCOME_BADGE[outcome],
		label: OUTCOME_LABEL[outcome],
	};
}

export const STEP_BADGE: Record<RunStep["state"], BadgeKind> = {
	running: "running",
	done: "success",
	failed: "error",
	skipped: "neutral",
};
export const STEP_LABEL: Record<RunStep["state"], string> = {
	running: "Running",
	done: "Done",
	failed: "Failed",
	skipped: "Skipped",
};

export const HELD_LABEL: Record<HeldPart["reason"], string> = {
	restart: "Needs a restart",
	reboot: "Needs a reboot",
	approval: "Needs your approval",
	"backup-missing": "No backup",
	scope: "Outside the scope",
	sudo: "Sudo",
	other: "Waiting",
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const WEEKDAY_NAMES = WEEKDAYS;

/** "daily 04:00", "every 3 days 04:00", "weekly Sun 04:00". */
export function scheduleText(schedule: AutoUpdateSchedule): string {
	const days = schedule.weekdays ?? [];
	const names = days.map((d) => WEEKDAYS[d]).join(", ");
	const weekly =
		schedule.everyDays === 7 || (days.length > 0 && schedule.everyDays === 1);
	const every = weekly
		? "weekly"
		: schedule.everyDays === 1
			? "daily"
			: `every ${schedule.everyDays} days`;
	return [every, names, formatClock(schedule.at)].filter(Boolean).join(" ");
}

/** "updated 2 days ago" (the lower-case outcome, then the age). */
export function lastText(
	last: NonNullable<AutoUpdateItemView["last"]>,
): string {
	const what =
		last.outcome === null
			? "running"
			: OUTCOME_LABEL[last.outcome].toLowerCase();
	return `${what} ${timeAgo(last.at)}`;
}

/** The safety copy of a run in words (spec 3.6). */
export function safetyText(ref: SafetyRef): string {
	switch (ref.kind) {
		case "restic": {
			const volumes = ref.items.filter((i) => i.kind === "volume").length;
			const dir = ref.items.some((i) => i.kind === "projectDir");
			const covered = [
				volumes > 0 ? `${volumes} volume${volumes === 1 ? "" : "s"}` : "",
				dir ? "project folder" : "",
			]
				.filter(Boolean)
				.join(", ");
			const not =
				ref.notBackedUp.length > 0
					? `; not backed up: ${ref.notBackedUp.join(", ")}`
					: "";
			return `restic snapshot ${ref.snapshotId.slice(0, 8)} (${covered || "nothing"}${not})`;
		}
		case "vm-snapshot":
			return "Machine snapshot";
		case "vm-backup":
			return `Machine backup ${ref.backupId}`;
		case "host-bundle":
			return `Host bundle ${ref.dir}`;
	}
}

export const HOST_DOWNGRADE_NOTE =
	"A failed host update is not undone automatically; a downgrade is manual.";

export const KERNEL_NOTE =
	"Kernel updates stay manual, except Debian's security kernels: those are installed when auto-update updates this host by itself and may reboot, unless one is held back. Install the others on the computer with sudo apt upgrade.";

/** Whether a held part is a kernel (or a package that needs a new one, as a new kernel image does): the note applies to it. */
export function holdsKernel(held: readonly HeldPart[]): boolean {
	return held.some(
		(h) => isKernelPackage(h.what) || /new package/i.test(h.detail),
	);
}
