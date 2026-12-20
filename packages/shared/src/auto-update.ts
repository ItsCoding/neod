import { z } from "zod";
import { VolumeName } from "./docker.js";
import { JobId } from "./jobs.js";
import { EpochMs } from "./terminal.js";

// Auto-update (spec 2026-11-23-auto-update-design.md): the settings, the effective settings of an item, and the views
// and inputs of the `autoUpdate` router.

export const AutoUpdateKind = z.enum([
	"stack",
	"image-project",
	"vm",
	"host",
	"container",
]);
export type AutoUpdateKind = z.infer<typeof AutoUpdateKind>;

export const AutoUpdateMode = z.enum(["off", "notify", "auto"]);
export type AutoUpdateMode = z.infer<typeof AutoUpdateMode>;

export const AutoUpdateSchedule = z.strictObject({
	everyDays: z.number().int().min(1).max(30),
	at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
	/** 0 = Sunday. Sorted and unique. */
	weekdays: z
		.array(z.number().int().min(0).max(6))
		.min(1)
		.max(7)
		.refine((days) => days.every((d, i) => i === 0 || d > (days[i - 1] ?? 0)), {
			message: "weekdays must be sorted and unique",
		})
		.optional(),
});
export type AutoUpdateSchedule = z.infer<typeof AutoUpdateSchedule>;

/** `project` is the project folder; `volume:<name>` is a named volume. A bind mount cannot be chosen. */
export const MountId = z.union([
	z.literal("project"),
	z
		.string()
		.regex(/^volume:/)
		.refine((v) => VolumeName.safeParse(v.slice("volume:".length)).success, {
			message: "not a volume name",
		}),
]);
export type MountId = "project" | `volume:${string}`;

export const MountChoice = z.union([
	z.literal("stack-backup-selection"),
	z.array(MountId).max(200),
]);
export type MountChoice = z.infer<typeof MountChoice>;

export const HostScope = z.enum(["security", "all"]);
export type HostScope = z.infer<typeof HostScope>;

const WindowMinutes = z.number().int().min(30).max(360);

export const AutoUpdateDefaults = z.strictObject({
	mode: AutoUpdateMode,
	schedule: AutoUpdateSchedule,
	windowMinutes: WindowMinutes,
	allowRestart: z.boolean(),
	allowReboot: z.boolean(),
	stackBackup: z.strictObject({ enabled: z.boolean(), mounts: MountChoice }),
	vmBackup: z.strictObject({ enabled: z.boolean() }),
	hostScope: HostScope,
});
export type AutoUpdateDefaults = z.infer<typeof AutoUpdateDefaults>;

export const DEFAULT_AUTO_UPDATE: AutoUpdateDefaults = {
	mode: "notify",
	schedule: { everyDays: 7, at: "04:00" },
	windowMinutes: 120,
	allowRestart: false,
	allowReboot: false,
	stackBackup: { enabled: true, mounts: "stack-backup-selection" },
	vmBackup: { enabled: true },
	hostScope: "security",
};

/** Every field is optional and nullable: null or absent means inherit from the defaults. */
export const AutoUpdateOverrides = z.strictObject({
	mode: AutoUpdateMode.nullable().optional(),
	schedule: AutoUpdateSchedule.nullable().optional(),
	windowMinutes: WindowMinutes.nullable().optional(),
	allowRestart: z.boolean().nullable().optional(),
	allowReboot: z.boolean().nullable().optional(),
	backupEnabled: z.boolean().nullable().optional(),
	backupMounts: MountChoice.nullable().optional(),
	hostScope: HostScope.nullable().optional(),
});
export type AutoUpdateOverrides = z.infer<typeof AutoUpdateOverrides>;

export const AutoUpdateOutcome = z.enum([
	"updated",
	"nothing",
	"held",
	"rolled-back",
	"reverted",
	"failed",
]);
export type AutoUpdateOutcome = z.infer<typeof AutoUpdateOutcome>;

export const HeldPart = z.strictObject({
	what: z.string().max(300),
	reason: z.enum([
		"restart",
		"reboot",
		"approval",
		"backup-missing",
		"scope",
		"sudo",
		"other",
	]),
	detail: z.string().max(500),
});
export type HeldPart = z.infer<typeof HeldPart>;

export const RunStep = z.strictObject({
	name: z.string().max(100),
	state: z.enum(["running", "done", "failed", "skipped"]),
	startedAt: EpochMs,
	endedAt: EpochMs.nullable(),
	detail: z.string().max(500).nullable(),
	jobId: JobId.nullable(),
});
export type RunStep = z.infer<typeof RunStep>;

export const SafetyRef = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("restic"),
		snapshotId: z.string().max(100),
		items: z
			.array(
				z.discriminatedUnion("kind", [
					z.strictObject({ kind: z.literal("volume"), name: VolumeName }),
					z.strictObject({ kind: z.literal("projectDir") }),
				]),
			)
			.max(200),
		notBackedUp: z.array(z.string().max(500)).max(200),
	}),
	z.strictObject({
		kind: z.literal("vm-snapshot"),
		name: z.string().max(200),
		firmware: z.boolean(),
		/**
		 * The overlay is to be merged, not reverted (a crash or a failed merge leaves it so): "updated" when the update was
		 * checked and is kept, "untouched" when the upgrade never started in the VM.
		 */
		merge: z.enum(["updated", "untouched"]).optional(),
	}),
	z.strictObject({
		kind: z.literal("vm-backup"),
		backupId: z.string().max(200),
	}),
	z.strictObject({
		kind: z.literal("host-bundle"),
		dir: z.string().max(500),
		dbCopy: z.string().max(500),
	}),
]);
export type SafetyRef = z.infer<typeof SafetyRef>;

export const EffectiveSettings = z.object({
	mode: AutoUpdateMode,
	schedule: AutoUpdateSchedule,
	windowMinutes: WindowMinutes,
	allowRestart: z.boolean(),
	allowReboot: z.boolean(),
	backup: z.object({ enabled: z.boolean(), mounts: MountChoice.nullable() }),
	hostScope: HostScope.nullable(),
	inherited: z.object({
		mode: z.boolean(),
		schedule: z.boolean(),
		windowMinutes: z.boolean(),
		allowRestart: z.boolean(),
		allowReboot: z.boolean(),
		backupEnabled: z.boolean(),
		backupMounts: z.boolean(),
		hostScope: z.boolean(),
	}),
	/** Why the mode is lower than asked (git stack, loose container, no pipeline yet), or null. */
	clamp: z.string().nullable(),
});
export type EffectiveSettings = z.infer<typeof EffectiveSettings>;
export type Inherited = EffectiveSettings["inherited"];

export interface ResolveFacts {
	git?: boolean;
	autoSupported: boolean;
}

const CLAMP_GIT =
	"A git stack is updated by its branch; auto-update only notifies";
const CLAMP_CONTAINER = "Not in a neod stack: notify only";
const CLAMP_UNSUPPORTED = "Not available yet";

/** An override wins when it is set (not null, not absent); otherwise the default applies. */
function pick<T>(
	override: T | null | undefined,
	fallback: T,
): { value: T; inherited: boolean } {
	return override === null || override === undefined
		? { value: fallback, inherited: true }
		: { value: override, inherited: false };
}

export function resolveSettings(
	kind: AutoUpdateKind,
	defaults: AutoUpdateDefaults,
	overrides: AutoUpdateOverrides,
	facts: ResolveFacts,
): EffectiveSettings {
	const mode = pick(overrides.mode, defaults.mode);
	const schedule = pick(overrides.schedule, defaults.schedule);
	const windowMinutes = pick(overrides.windowMinutes, defaults.windowMinutes);
	const allowRestart = pick(overrides.allowRestart, defaults.allowRestart);
	const allowReboot = pick(overrides.allowReboot, defaults.allowReboot);
	const backupDefaultEnabled =
		kind === "stack"
			? defaults.stackBackup.enabled
			: kind === "vm"
				? defaults.vmBackup.enabled
				: false;
	const backupEnabled = pick(overrides.backupEnabled, backupDefaultEnabled);
	const backupMounts = pick(
		overrides.backupMounts,
		defaults.stackBackup.mounts,
	);
	const hostScope = pick(overrides.hostScope, defaults.hostScope);

	let effectiveMode: AutoUpdateMode = mode.value;
	let clamp: string | null = null;
	if (effectiveMode === "auto") {
		if (kind === "stack" && facts.git) clamp = CLAMP_GIT;
		else if (kind === "container") clamp = CLAMP_CONTAINER;
		else if (!facts.autoSupported) clamp = CLAMP_UNSUPPORTED;
		if (clamp) effectiveMode = "notify";
	}

	let backup: EffectiveSettings["backup"];
	if (kind === "host") backup = { enabled: true, mounts: null };
	else if (kind === "stack")
		backup = { enabled: backupEnabled.value, mounts: backupMounts.value };
	else if (kind === "vm")
		backup = { enabled: backupEnabled.value, mounts: null };
	else backup = { enabled: false, mounts: null };

	return {
		mode: effectiveMode,
		schedule: schedule.value,
		windowMinutes: windowMinutes.value,
		allowRestart: allowRestart.value,
		allowReboot: allowReboot.value,
		backup,
		hostScope: kind === "host" ? hostScope.value : null,
		inherited: {
			mode: mode.inherited,
			schedule: schedule.inherited,
			windowMinutes: windowMinutes.inherited,
			allowRestart: allowRestart.inherited,
			allowReboot: allowReboot.inherited,
			backupEnabled: backupEnabled.inherited,
			backupMounts: backupMounts.inherited,
			hostScope: hostScope.inherited,
		},
		clamp,
	};
}

// Views and router inputs.

export const SudoCheck = z.strictObject({
	at: EpochMs,
	ok: z.boolean(),
	hash: z.string().max(200),
	detail: z.string().max(500),
	/** The account may run other commands without a password too (wider than the four lines); a warning, not a refusal. */
	broad: z.boolean().optional(),
});
export type SudoCheck = z.infer<typeof SudoCheck>;

export const AutoUpdateRunView = z.object({
	id: z.string(),
	itemId: z.string(),
	itemName: z.string(),
	kind: AutoUpdateKind,
	jobId: JobId.nullable(),
	startedAt: EpochMs,
	finishedAt: EpochMs.nullable(),
	/** Null while the run is going. */
	outcome: AutoUpdateOutcome.nullable(),
	summary: z.string(),
	level: z.enum(["warn", "error"]).nullable(),
	held: z.array(HeldPart),
	safety: SafetyRef.nullable(),
	rebootWaiting: z.boolean(),
	seen: z.boolean(),
});
export type AutoUpdateRunView = z.infer<typeof AutoUpdateRunView>;

export const AutoUpdateRunDetail = AutoUpdateRunView.extend({
	steps: z.array(RunStep),
});
export type AutoUpdateRunDetail = z.infer<typeof AutoUpdateRunDetail>;

export const AutoUpdateItemView = z.object({
	id: z.string(),
	kind: AutoUpdateKind,
	ref: z.string(),
	name: z.string(),
	git: z.boolean(),
	overrides: AutoUpdateOverrides,
	effective: EffectiveSettings,
	/** The hold reason, or null when the item is not held. */
	hold: z.object({ reason: z.string(), at: EpochMs }).nullable(),
	/** Updates the last check knows of, or null when unknown. */
	waiting: z.number().int().nonnegative().nullable(),
	nextDue: EpochMs.nullable(),
	last: z
		.object({
			runId: z.string(),
			at: EpochMs,
			outcome: AutoUpdateOutcome.nullable(),
			summary: z.string(),
		})
		.nullable(),
	/** AU2: the result of the last VM sudo check, or null. */
	sudoCheck: SudoCheck.nullable(),
	/** Why `auto` cannot be set now (no pipeline, sudo check missing), or null. */
	autoBlocked: z.string().nullable(),
});
export type AutoUpdateItemView = z.infer<typeof AutoUpdateItemView>;

export const AutoUpdateItemsView = z.object({
	defaults: AutoUpdateDefaults,
	items: z.array(AutoUpdateItemView),
});
export type AutoUpdateItemsView = z.infer<typeof AutoUpdateItemsView>;

export const SetDefaultsInput = AutoUpdateDefaults;
export type SetDefaultsInput = z.infer<typeof SetDefaultsInput>;

export const SetItemInput = z.strictObject({
	itemId: z.string().uuid(),
	overrides: AutoUpdateOverrides,
});
export type SetItemInput = z.infer<typeof SetItemInput>;

export const ReleaseHoldInput = z.strictObject({ itemId: z.string().uuid() });
export type ReleaseHoldInput = z.infer<typeof ReleaseHoldInput>;

export const RunsInput = z.strictObject({
	itemId: z.string().uuid().optional(),
	limit: z.number().int().min(1).max(200),
});
export type RunsInput = z.infer<typeof RunsInput>;

export const RunInput = z.strictObject({ runId: z.string().uuid() });
export type RunInput = z.infer<typeof RunInput>;

export const MarkSeenInput = RunInput;
export type MarkSeenInput = z.infer<typeof MarkSeenInput>;

export const MountsInput = z.strictObject({ itemId: z.string().uuid() });
export type MountsInput = z.infer<typeof MountsInput>;

/** What a stack's pre-update backup can cover. `id` is a `MountId`, or `bind:<path>` for a bind mount (never selectable). */
export const AutoUpdateMount = z.strictObject({
	id: z.string().max(600),
	label: z.string().max(600),
	backupable: z.boolean(),
	/** In the stack's own Docker backup selection. */
	inSelection: z.boolean(),
});
export type AutoUpdateMount = z.infer<typeof AutoUpdateMount>;

export const AutoUpdateMountsView = z.strictObject({
	/** Whether a backup could start now, or why not. */
	backup: z.union([
		z.strictObject({ ok: z.literal(true) }),
		z.strictObject({ ok: z.literal(false), reason: z.string().max(500) }),
	]),
	mounts: z.array(AutoUpdateMount).max(500),
});
export type AutoUpdateMountsView = z.infer<typeof AutoUpdateMountsView>;

// The VM sudo card (AU2-1, not built yet): the shapes the Maintenance UI is written against. The procedures
// `autoUpdate.vmSudo` and `autoUpdate.checkVmSudo` come with the VM milestone.

export const VmSudoInput = z.strictObject({ itemId: z.string().uuid() });
export type VmSudoInput = z.infer<typeof VmSudoInput>;

export const VmSudoInfo = z.strictObject({
	user: z.string().max(100),
	snippet: z.string().max(5000),
	check: z
		.strictObject({
			at: EpochMs,
			ok: z.boolean(),
			detail: z.string().max(500),
			broad: z.boolean().optional(),
		})
		.nullable(),
});
export type VmSudoInfo = z.infer<typeof VmSudoInfo>;

export const VmSudoCheckResult = z.strictObject({
	ok: z.boolean(),
	detail: z.string().max(500),
	/** The command lines that sudo refused. */
	missing: z.array(z.string().max(500)).max(20),
	/** The account has wider passwordless sudo rights than the four lines (it passed anyway). */
	broad: z.boolean().optional(),
});
export type VmSudoCheckResult = z.infer<typeof VmSudoCheckResult>;
