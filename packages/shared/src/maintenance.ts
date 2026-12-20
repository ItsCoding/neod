import { z } from "zod";
import { NeoError } from "./errors.js";
import { EpochMs } from "./terminal.js";
import { AptPackage } from "./updates.js";

// The Maintenance app (docs/superpowers/specs/2026-11-22-maintenance-design.md): updates of the host, Debian VMs, images
// and neo in one place.

export const MaintenanceTargetKind = z.enum(["host", "vm", "image", "neo"]);
export type MaintenanceTargetKind = z.infer<typeof MaintenanceTargetKind>;

/** ok: the data is current; failed: the last collection failed; not-covered: neo cannot look (see `reason`). */
export const Coverage = z.enum(["ok", "failed", "not-covered"]);
export type Coverage = z.infer<typeof Coverage>;

/** How far a target can be reached from outside, highest first (spec section 6.4). */
export const ExposureTier = z.enum([
	"public",
	"public-access",
	"lan",
	"tailnet",
	"internal",
]);
export type ExposureTier = z.infer<typeof ExposureTier>;

export const MaintenanceJobRef = z.object({
	jobId: z.string().max(40),
	state: z.string().max(20),
});
export type MaintenanceJobRef = z.infer<typeof MaintenanceJobRef>;

export const VmCheckView = z.object({
	machineId: z.string().uuid(),
	name: z.string().max(120),
	coverage: Coverage,
	reason: z.string().max(300).nullable(),
	/** The time of the last attempt, successful or not. */
	collectedAt: EpochMs.nullable(),
	/** The time of the last successful collection: what `updates` is as old as. Null before the first. */
	dataAt: EpochMs.nullable(),
	/** How old the VM's package lists were at the collection. */
	listsAgeMs: z.number().int().nonnegative().nullable(),
	updates: z.array(AptPackage).max(2000),
	rebootRequired: z.boolean(),
	/** The newest upgrade job of this VM. */
	upgrade: MaintenanceJobRef.nullable(),
});
export type VmCheckView = z.infer<typeof VmCheckView>;

/** What the Overview shows of an image with a newer version at its registry. */
export const ImageUpdateView = z.object({
	ref: z.string().max(300),
	localDigest: z.string().max(200).nullable(),
	remoteDigest: z.string().max(200).nullable(),
	checkedAt: EpochMs.nullable(),
	error: z.string().max(300).nullable(),
	/** The stacks that run the image. */
	usedBy: z.array(z.string().max(100)).max(100),
	containers: z.number().int().nonnegative(),
});
export type ImageUpdateView = z.infer<typeof ImageUpdateView>;

export const OverviewState = z.enum([
	"ok",
	"updates",
	"security",
	"failed",
	"not-covered",
]);
export type OverviewState = z.infer<typeof OverviewState>;

export const OverviewRow = z.object({
	kind: MaintenanceTargetKind,
	/** `host`, the machine uuid, the image reference, or `neo`. */
	ref: z.string().max(300),
	name: z.string().max(300),
	summary: z.string().max(400),
	state: OverviewState,
	exposure: ExposureTier.nullable(),
	updates: z.union([z.array(AptPackage).max(2000), ImageUpdateView]).nullable(),
	reason: z.string().max(300).nullable(),
	/** What fixes a row that is not covered. */
	action: z.enum(["enrol", "start"]).nullable(),
	/** VM rows: the age of the data, so a failed collection can say "data from 2 h ago". */
	collectedAt: EpochMs.nullable().optional(),
	/** VM rows: the age of the data (a failed collection keeps the earlier data). */
	dataAt: EpochMs.nullable().optional(),
	/** VM rows: how old the VM's own package lists were at the collection (apt-get update needs root, so neo cannot refresh them). */
	listsAgeMs: z.number().int().nonnegative().nullable().optional(),
	/** VM rows: the VM is waiting for a reboot. */
	rebootRequired: z.boolean().optional(),
	/** The newest run of a VM upgrade, when there is one. */
	upgrade: MaintenanceJobRef.nullable().optional(),
});
export type OverviewRow = z.infer<typeof OverviewRow>;

/** The sudo password is used once for the run and never stored (spec section 5.2). */
export const VmUpgradeInput = z.strictObject({
	machineId: z.string().uuid(),
	password: z.string().min(1).max(256).optional(),
});
export type VmUpgradeInput = z.infer<typeof VmUpgradeInput>;

export const VmCollectInput = z.strictObject({ machineId: z.string().uuid() });
export type VmCollectInput = z.infer<typeof VmCollectInput>;

export const MaintenanceRunsInput = z.strictObject({
	kind: MaintenanceTargetKind,
	ref: z.string().min(1).max(300),
});
export type MaintenanceRunsInput = z.infer<typeof MaintenanceRunsInput>;

/** The unit that runs the upgrade in a VM. */
export const VM_APT_UNIT = "neo-apt-upgrade";

/** The outcome line the unit's shell prints last: `neo-apt-exit <code>` (the unit is collected, so systemd keeps no result). */
export const VM_APT_EXIT_MARKER = "neo-apt-exit";

/** Where the unit writes its output when the enrolled user cannot read the journal (see `VM_APT_UPGRADE_SCRIPT_FILE`). */
export const VM_APT_LOG_FILE = "/run/neo-apt-upgrade.log";

// The shell of the unit. Constant text: nothing the owner, a VM or a registry says reaches it. It runs apt-get update, then
// the same `upgrade` the host runs: never `dist-upgrade`, never a removal (`--no-remove`), never a new package by name.
const APT_INNER =
	"apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -y -q --no-remove -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade";
const APT_UNIT_SHELL = `${APT_INNER}; rc=$?; echo "${VM_APT_EXIT_MARKER} $rc"; exit $rc`;

/**
 * The program `sudo sh -c` runs in the VM: it starts the upgrade as a systemd unit, so the run survives a neo restart or a
 * dropped connection. Its output goes to the journal (`journalctl -fu neo-apt-upgrade`).
 */
export const VM_APT_UPGRADE_SCRIPT = `systemd-run --unit=${VM_APT_UNIT} --collect --quiet -- sh -c '${APT_UNIT_SHELL}'`;

/**
 * The same, for a VM where the enrolled user cannot read the journal: the unit appends its output to a file under /run
 * (only root can create files there, so nobody can plant a link in its place), which the job follows with `tail -F`.
 */
export const VM_APT_UPGRADE_SCRIPT_FILE = `: > ${VM_APT_LOG_FILE} && systemd-run --unit=${VM_APT_UNIT} --collect --quiet -p StandardOutput=append:${VM_APT_LOG_FILE} -p StandardError=inherit -- sh -c '${APT_UNIT_SHELL}'`;

// ---- auto-update: passwordless sudo for exactly these command lines (spec 3.4, verified by AU0) ----

const UNIT_ARGV = [
	"systemd-run",
	`--unit=${VM_APT_UNIT}`,
	"--collect",
	"--quiet",
];

/**
 * The argv neo runs with `sudo -n` for auto-update. No shell around it and no wildcard in the rules: the only `sh -c` is the
 * unit's own constant program (`APT_UNIT_SHELL`), the text the manual upgrade runs as well. The file variant lets systemd
 * truncate the log file (`StandardOutput=truncate:`), so it is one command and needs no `: > file &&` shell prefix.
 */
export const VM_AUTO_SUDO_COMMANDS: {
	upgradeJournal: string[];
	upgradeFile: string[];
	aptUpdate: string[];
	reboot: string[];
} = {
	upgradeJournal: [...UNIT_ARGV, "--", "sh", "-c", APT_UNIT_SHELL],
	upgradeFile: [
		...UNIT_ARGV,
		"-p",
		`StandardOutput=truncate:${VM_APT_LOG_FILE}`,
		"-p",
		"StandardError=inherit",
		"--",
		"sh",
		"-c",
		APT_UNIT_SHELL,
	],
	aptUpdate: ["apt-get", "update"],
	reboot: ["systemctl", "reboot"],
};

/**
 * A fingerprint of the command lines (FNV-1a over their JSON text, 8 hex digits): a stored sudo check is valid only for the
 * same one. It only tells "the same lines or not" (nobody forges a check by it: the check is stored by the server after it
 * asked the VM), so it needs no cryptographic hash, which this package, also running in the browser, would have to write by hand.
 */
export function vmAutoSudoHash(commands: typeof VM_AUTO_SUDO_COMMANDS): string {
	const text = JSON.stringify([
		commands.upgradeJournal,
		commands.upgradeFile,
		commands.aptUpdate,
		commands.reboot,
	]);
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++)
		h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(16).padStart(8, "0");
}
export const VM_AUTO_SUDO_HASH = vmAutoSudoHash(VM_AUTO_SUDO_COMMANDS);

const SUDO_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

/** sudoers wants a backslash before `\`, `,`, `:` and `=` in a command line. */
const sudoersEscape = (text: string): string =>
	text.replace(/[\\,:=]/g, (c) => `\\${c}`);

/**
 * The text of `/etc/sudoers.d/neo-auto-update` for `user`: one line for each exact command line, no wildcard. sudo joins
 * the argv with spaces and compares the result, so the program of `sh -c` is plain text here. Verified on the NUC (AU0).
 */
export function vmSudoersSnippet(user: string): string {
	if (!SUDO_USER.test(user))
		throw new NeoError(
			"INVALID",
			`${JSON.stringify(user.slice(0, 40))} is not an account name`,
		);
	const rule = (argv: string[]): string =>
		`${user} ALL=(root) NOPASSWD: /usr/bin/${sudoersEscape(argv.join(" "))}`;
	return `${[
		VM_AUTO_SUDO_COMMANDS.upgradeJournal,
		VM_AUTO_SUDO_COMMANDS.upgradeFile,
		VM_AUTO_SUDO_COMMANDS.aptUpdate,
		VM_AUTO_SUDO_COMMANDS.reboot,
	]
		.map(rule)
		.join("\n")}\n`;
}
