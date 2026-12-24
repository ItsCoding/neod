import { z } from "zod";
import { StackName } from "./stack-names.js";

// Settings > Updates: apt packages of the host (check, apply, reboot, automatic security updates) and the update policy
// of Docker images. The root side is neo-helper (`apt.*`, `system.reboot` in helper.ts); these are the shapes both sides share.

/**
 * The eight fixed systemd units the helper starts (installed by stage 69). The caller names one of these, never a command.
 * `upgrade-list`, `needrestart` and `restart-services` belong to auto-update (host pipeline).
 */
export const AptUnit = z.enum([
	"check",
	"upgrade",
	"simulate",
	"security-on",
	"security-off",
	"upgrade-list",
	"needrestart",
	"restart-services",
]);
export type AptUnit = z.infer<typeof AptUnit>;

export const AptUnitState = z.enum(["idle", "running", "succeeded", "failed"]);
export type AptUnitState = z.infer<typeof AptUnitState>;

/** One unit as `systemctl show` reports it. `invocation` tells a run from an earlier one of the same unit. */
export const AptUnitView = z.object({
	state: AptUnitState,
	invocation: z.string().max(64).nullable(),
	/** Epoch milliseconds. */
	startedAt: z.number().int().nonnegative().nullable(),
	endedAt: z.number().int().nonnegative().nullable(),
	exitStatus: z.number().int().nullable(),
});
export type AptUnitView = z.infer<typeof AptUnitView>;

export const AptStatusResult = z.object({
	units: z.object({
		check: AptUnitView,
		upgrade: AptUnitView,
		simulate: AptUnitView,
		"security-on": AptUnitView,
		"security-off": AptUnitView,
		"upgrade-list": AptUnitView,
		needrestart: AptUnitView,
		"restart-services": AptUnitView,
	}),
});
export type AptStatusResult = z.infer<typeof AptStatusResult>;

/** What starting a unit answers: the invocation that was started (null when systemd did not report one). */
export const AptStarted = z.object({
	ok: z.literal(true),
	invocation: z.string().max(64).nullable(),
});
export type AptStarted = z.infer<typeof AptStarted>;

/** The most of a unit's log the helper hands out. */
export const APT_LOG_MAX_BYTES = 256 * 1024;
export const AptLogResult = z.object({
	text: z.string().max(APT_LOG_MAX_BYTES * 4),
	/** The log is longer than what is returned (only its end is). */
	truncated: z.boolean(),
});
export type AptLogResult = z.infer<typeof AptLogResult>;

// ---- packages that restart workloads ----

/**
 * Packages whose upgrade can restart or stop what runs on the host, or needs a reboot. The Apply button asks for one more
 * acknowledgement when any of these is in the list. A name matches a rule when it equals it, or starts with it where the
 * rule ends in `*`.
 */
export const WORKLOAD_PACKAGE_RULES: readonly {
	pattern: string;
	reason: string;
}[] = [
	{
		pattern: "docker-ce",
		reason: "restarts the Docker engine; containers without live restore stop",
	},
	{
		pattern: "containerd.io",
		reason: "restarts containerd; running containers may stop",
	},
	{ pattern: "libvirt*", reason: "restarts the virtual machine service" },
	{
		pattern: "qemu*",
		reason: "running machines keep the old QEMU until restarted",
	},
	{ pattern: "linux-image*", reason: "a new kernel needs a reboot" },
	{
		pattern: "systemd*",
		reason: "restarts system services, may need a reboot",
	},
	{ pattern: "openssh-server", reason: "restarts the SSH service" },
	{
		pattern: "tailscale",
		reason: "restarts Tailscale; the tunnel drops for a moment",
	},
];

/** Why upgrading `name` can disturb running workloads, or null when it cannot. */
export function workloadReason(name: string): string | null {
	for (const rule of WORKLOAD_PACKAGE_RULES) {
		const wild = rule.pattern.endsWith("*");
		if (
			wild ? name.startsWith(rule.pattern.slice(0, -1)) : name === rule.pattern
		)
			return rule.reason;
	}
	return null;
}

/**
 * Packages whose upgrade needs a reboot to take effect (auto-update: they wait unless the owner allows a reboot). The same
 * pattern rules as `WORKLOAD_PACKAGE_RULES`. `restarts` tells whether the package also restarts services when it is
 * installed (systemd does; a kernel and libc6 only wait for the reboot), so that one needs the restart permission too.
 */
export const REBOOT_PACKAGE_RULES: readonly {
	pattern: string;
	reason: string;
	restarts: boolean;
}[] = [
	{
		pattern: "linux-image*",
		reason: "A new kernel runs after a reboot",
		restarts: false,
	},
	{
		pattern: "systemd",
		reason: "systemd takes effect after a reboot",
		restarts: true,
	},
	{
		pattern: "systemd-*",
		reason: "systemd takes effect after a reboot",
		restarts: true,
	},
	{
		pattern: "libc6",
		reason:
			"The C library is used by every program; a reboot loads the new one",
		restarts: false,
	},
	// Packages of one source package depend on each other with (= version): when systemd (or libc6) waits for a permission,
	// the ones that need its exact new version wait with it, or the install of the rest would have to take it along.
	{
		pattern: "libc6-*",
		reason:
			"Belongs to the C library, which takes effect after a reboot (it needs the same version)",
		restarts: false,
	},
	...[
		"libsystemd*",
		"libpam-systemd",
		"libnss-systemd",
		"libnss-myhostname",
		"libnss-mymachines",
		"libnss-resolve",
		"udev",
		"libudev*",
	].map((pattern) => ({
		pattern,
		reason:
			"Belongs to systemd, which takes effect after a reboot (it needs the same version)",
		restarts: true,
	})),
];

/** The architecture qualifier (`libc6:i386`) is not part of the name the rules speak of. */
const bareName = (name: string): string => name.split(":")[0] ?? name;

function matchRule<T extends { pattern: string }>(
	rules: readonly T[],
	name: string,
): T | null {
	const bare = bareName(name);
	for (const rule of rules) {
		const wild = rule.pattern.endsWith("*");
		if (
			wild ? bare.startsWith(rule.pattern.slice(0, -1)) : bare === rule.pattern
		)
			return rule;
	}
	return null;
}

/**
 * The kernel image, headers and module packages. Kernels stay a manual update (owner decision 2026-11-24): auto-update
 * holds them whatever the settings. The one exception is a Debian security kernel (owner decision 2026-12-18, `kernels` of
 * the check), when auto-update may reboot. `linux-libc-dev` (userspace headers) is not one.
 */
export function isKernelPackage(name: string): boolean {
	return /^linux-(image|headers|modules)(-|$)/.test(bareName(name));
}

/** Why `name` needs a reboot to take effect, or null when it does not. */
export function rebootReason(name: string): string | null {
	return matchRule(REBOOT_PACKAGE_RULES, name)?.reason ?? null;
}

/** Whether installing a reboot-class `name` also restarts services (so it needs the restart permission too). */
export function rebootAlsoRestarts(name: string): boolean {
	return matchRule(REBOOT_PACKAGE_RULES, name)?.restarts ?? false;
}

/** A package name as the helper takes it: apt's own character set, an optional architecture, nothing a shell or apt reads as an option. */
export const APT_PACKAGE_NAME =
	/^[a-z0-9][a-z0-9+.-]{0,119}(:[a-z0-9]{1,16})?$/;

/** A check older than this is not a basis for an upgrade (host and helper agree on it). */
export const APT_CHECK_MAX_AGE_MS = 3_600_000;

// ---- Debian security kernels ----

/** A kernel from Debian-Security that waits: the installed meta package, its new version and the image package it brings. */
export const AptKernelUpdate = z.object({
	meta: z.string().max(120),
	from: z.string().max(120),
	to: z.string().max(120),
	image: z.string().max(120),
	/** Why it cannot be installed now, in one sentence from the root script, or null. */
	held: z.string().max(400).nullable(),
});
export type AptKernelUpdate = z.infer<typeof AptKernelUpdate>;

/**
 * A newer kernel of Debian's main archive (a point release) than the installed meta package's. neod names it and never
 * installs it, and it is no security update. `security`: the security archive has a newer one than the installed one,
 * underneath, so the installed kernel lacks security fixes.
 */
export const AptManualKernel = z.object({
	meta: z.string().max(120),
	from: z.string().max(120),
	to: z.string().max(120),
	security: z.boolean().optional(),
});
export type AptManualKernel = z.infer<typeof AptManualKernel>;

const KERNEL_PKG = "([a-z0-9][a-z0-9+.-]{0,119})";
const KERNEL_VERSION = "([A-Za-z0-9][A-Za-z0-9.+~:-]{0,99})";
const KERNEL_WAITING = new RegExp(
	`^neo-kernel-waiting: ${KERNEL_PKG} ${KERNEL_VERSION} ${KERNEL_VERSION} ${KERNEL_PKG}$`,
);
const KERNEL_INSTALLED = new RegExp(
	`^neo-kernel-installed: ${KERNEL_PKG} ${KERNEL_VERSION} ${KERNEL_PKG}$`,
);
const KERNEL_HELD = new RegExp(
	`^neo-kernel-held: ${KERNEL_PKG} ([A-Za-z0-9 ,.;:()/+~_'-]{1,400})$`,
);
const KERNEL_MANUAL = new RegExp(
	`^neo-kernel-manual: ${KERNEL_PKG} ${KERNEL_VERSION} ${KERNEL_VERSION}( security)?$`,
);

export interface KernelLines {
	waiting: AptKernelUpdate[];
	installed: { meta: string; to: string; image: string }[];
	held: { meta: string; reason: string }[];
	manual: AptManualKernel[];
}

/**
 * Reads what `neo-apt-security-kernel.sh` printed. The text is a root script's log: only lines of exactly these shapes
 * count, the first one per meta package.
 */
export function parseKernelLines(text: string): KernelLines {
	const out: KernelLines = {
		waiting: [],
		installed: [],
		held: [],
		manual: [],
	};
	for (const raw of text.split("\n", 20_000)) {
		const line = raw.trimEnd();
		const waiting = KERNEL_WAITING.exec(line);
		if (waiting) {
			const [, meta = "", from = "", to = "", image = ""] = waiting;
			if (out.waiting.length < 8 && !out.waiting.some((k) => k.meta === meta))
				out.waiting.push({ meta, from, to, image, held: null });
			continue;
		}
		const installed = KERNEL_INSTALLED.exec(line);
		if (installed) {
			const [, meta = "", to = "", image = ""] = installed;
			if (
				out.installed.length < 8 &&
				!out.installed.some((k) => k.meta === meta)
			)
				out.installed.push({ meta, to, image });
			continue;
		}
		const held = KERNEL_HELD.exec(line);
		if (held) {
			const [, meta = "", reason = ""] = held;
			if (out.held.length < 8 && !out.held.some((k) => k.meta === meta))
				out.held.push({ meta, reason });
			continue;
		}
		const manual = KERNEL_MANUAL.exec(line);
		if (manual) {
			const [, meta = "", from = "", to = "", fixes] = manual;
			if (out.manual.length < 8 && !out.manual.some((k) => k.meta === meta))
				out.manual.push({
					meta,
					from,
					to,
					...(fixes ? { security: true } : {}),
				});
		}
	}
	for (const kernel of out.waiting)
		kernel.held = out.held.find((h) => h.meta === kernel.meta)?.reason ?? null;
	return out;
}

/** `linux-image-6.12.48+deb13-amd64` runs as `6.12.48+deb13-amd64` (`uname -r`). */
export const kernelReleaseOf = (image: string): string =>
	image.replace(/^linux-image-/, "");

const KERNEL_RELEASE =
	/^(\d[0-9a-z.+~-]*?)-((?:cloud-|rt-)?(?:amd64|arm64)(?:-16k)?)$/;

/** The flavour of a Debian kernel release (`amd64`, `cloud-amd64`, ...), or null for one of another shape. */
export function kernelFlavour(release: string): string | null {
	return KERNEL_RELEASE.exec(release)?.[2] ?? null;
}

/**
 * Whether the boot menu puts Debian kernel release `a` before `b` (false when either is of another shape): the higher version,
 * whatever the flavour; of two equal versions the later flavour name (cloud and rt before the plain one, as `sort -V` has it).
 */
export function isNewerKernel(a: string, b: string): boolean {
	const [ma, mb] = [KERNEL_RELEASE.exec(a), KERNEL_RELEASE.exec(b)];
	if (!ma || !mb) return false;
	const numbers = (v: string) => (v.match(/\d+/g) ?? []).map(Number);
	const [x, y] = [numbers(ma[1] ?? ""), numbers(mb[1] ?? "")];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const diff = (x[i] ?? -1) - (y[i] ?? -1);
		if (diff !== 0) return diff > 0;
	}
	return (ma[2] ?? "") > (mb[2] ?? "");
}

// ---- a kernel that holds automatic reboots ----

export const KernelHold = z.object({
	/**
	 * Why the host must not reboot by itself. `not-used`: a newer kernel was there before the last start and does not run;
	 * `incomplete`: the newer kernel has no initramfs; `unreadable`: `/boot` cannot be listed.
	 */
	why: z.enum(["not-used", "incomplete", "unreadable"]),
	running: z.string().max(120),
	/** The newer kernel (null when `/boot` cannot be listed). */
	newest: z.string().max(120).nullable(),
});
export type KernelHold = z.infer<typeof KernelHold>;

/** What the owner reads wherever the hold shows. None of it asks for a reboot. */
export function kernelHoldText(hold: KernelHold): {
	title: string;
	detail: string;
} {
	const { why, running, newest } = hold;
	if (why === "unreadable")
		return {
			title: "Automatic reboots are off: /boot cannot be read",
			detail: `neod cannot list /boot, so it cannot tell which kernel the next start would use, and auto-update does not reboot this host. A stock Debian allows it: sudo chmod 755 /boot. Where /boot is a FAT partition, that changes nothing: set umask=0022 for it in /etc/fstab and mount it again.`,
		};
	if (why === "incomplete")
		return {
			title: `Do not reboot: kernel ${newest} has no initramfs`,
			detail: `This computer would not start with kernel ${newest}; it runs ${running} now. Do not reboot. First run sudo dpkg --configure -a, then, if the initramfs is still missing, sudo dpkg-reconfigure linux-image-${newest}.`,
		};
	return {
		title: "The old kernel is still running",
		detail: `This computer runs kernel ${running}. The newer ${newest} is installed, but the last start did not use it, so auto-update does not reboot this host. Stay on this kernel until a newer one arrives, or try the newer one only when you can reach the boot menu.`,
	};
}

// ---- the check ----

export const AptPackage = z.object({
	name: z.string().max(120),
	/** The installed version (null: not installed yet, which `upgrade` never does). */
	from: z.string().max(120).nullable(),
	to: z.string().max(120),
	/** `Origin:Suite/Archive` as apt writes it, e.g. `Debian-Security:13/stable-security`. */
	origin: z.string().max(160),
	security: z.boolean(),
	sizeBytes: z.number().int().nonnegative().nullable(),
	/** Why this one can disturb running workloads (see `WORKLOAD_PACKAGE_RULES`), or null. */
	restarts: z.string().max(200).nullable(),
});
export type AptPackage = z.infer<typeof AptPackage>;

export const APT_MAX_PACKAGES = 2000;

export const AptCheckResult = z.object({
	checkedAt: z.number().int().nonnegative(),
	packages: z.array(AptPackage).max(APT_MAX_PACKAGES),
	/** Packages `upgrade` would not touch because they need new dependencies or removals. */
	keptBack: z.array(z.string().max(120)).max(500),
	downloadBytes: z.number().int().nonnegative().nullable(),
	/** Debian security kernels that wait (they need a new package, so `upgrade` only keeps them back). */
	kernels: z.array(AptKernelUpdate).max(8).optional(),
	/** Newer kernels of Debian's main archive that neod leaves to the owner. */
	manualKernels: z.array(AptManualKernel).max(8).optional(),
});
export type AptCheckResult = z.infer<typeof AptCheckResult>;

/** The plain words for them, wherever the updates are counted. */
export const SECURITY_KERNEL_WAITS = "a security kernel waits";
export const SECURITY_KERNEL_HELD = "a security kernel is held";
/** How one that is not held gets in. It states the conditions: whether they are met here is auto-update's setting. */
export const SECURITY_KERNEL_HOW =
	"Auto-update installs a security kernel only when the host is set to update by itself and may reboot; otherwise sudo apt upgrade installs it, and it runs after the next reboot.";

/**
 * The kernels that wait beside the listed packages. One that Debian ships under the same name (an image updated in place) is
 * among the packages, which `upgrade` installs, and counts there.
 */
export function kernelsBeside(
	packages: readonly { name: string }[],
	kernels: readonly AptKernelUpdate[] = [],
): AptKernelUpdate[] {
	const names = new Set(packages.map((p) => p.name));
	return kernels.filter((k) => !names.has(k.meta));
}

/**
 * What to say of the security kernel in one line, or null. A held one is told with the root script's own sentence, and
 * nothing is promised for it.
 */
export function securityKernelNote(
	packages: readonly { name: string }[],
	kernels: readonly AptKernelUpdate[] = [],
): string | null {
	const held = kernels.find((k) => k.held !== null)?.held;
	if (held) return `${SECURITY_KERNEL_HELD}: ${held}`;
	return kernelsBeside(packages, kernels).length > 0
		? SECURITY_KERNEL_WAITS
		: null;
}

/** What to say of newer kernels of the main archive, or null. */
export function newerKernelNote(
	manual: readonly AptManualKernel[] = [],
): string | null {
	if (manual.length === 0) return null;
	return `a newer kernel${manual.some((k) => k.security) ? " with security fixes" : ""} waits: sudo apt upgrade`;
}

// ---- runs (history) ----

export const AptRunKind = z.enum([
	"check",
	"upgrade",
	"security-on",
	"security-off",
	"upgrade-list",
	"needrestart",
	"restart-services",
]);
export type AptRunKind = z.infer<typeof AptRunKind>;
export const AptRunState = z.enum([
	"running",
	"succeeded",
	"failed",
	"interrupted",
]);
export type AptRunState = z.infer<typeof AptRunState>;

export const AptRun = z.object({
	id: z.string().max(40),
	kind: AptRunKind,
	state: AptRunState,
	startedAt: z.number().int().nonnegative(),
	endedAt: z.number().int().nonnegative().nullable(),
	exitStatus: z.number().int().nullable(),
	/** The owner id of the session that started it, null for a run neo started itself. */
	actor: z.string().max(64).nullable(),
	/** One line: "3 updates found (1 security)", "12 packages upgraded". */
	summary: z.string().max(200),
});
export type AptRun = z.infer<typeof AptRun>;

export const AptRunDetail = AptRun.extend({
	log: z.string().max(APT_LOG_MAX_BYTES * 4),
});
export type AptRunDetail = z.infer<typeof AptRunDetail>;

export const AptStatusView = z.object({
	/** False when neo-helper does not answer (a host without it, the unit missing): nothing here can run. */
	available: z.boolean(),
	running: z
		.object({
			id: z.string().max(40),
			kind: AptRunKind,
			startedAt: z.number().int(),
		})
		.nullable(),
	lastCheck: AptCheckResult.nullable(),
	/** The last check failed (its summary), newer than `lastCheck`. */
	lastCheckError: z.string().max(200).nullable(),
	reboot: z.object({
		required: z.boolean(),
		packages: z.array(z.string().max(120)).max(100),
	}),
	/** Set while a reboot would be wrong or cannot be judged: then nothing asks for one. */
	kernelHold: KernelHold.nullable().optional(),
	securityUpdates: z.object({
		/** Automatic upgrades are on in the effective apt configuration (whoever turned them on). */
		enabled: z.boolean(),
		/** neo's file is the one that decides; false and `enabled` true means the package turned them on itself. */
		byNeo: z.boolean(),
		/** `unattended-upgrades` is installed. */
		installed: z.boolean(),
		/** The tail of the last unattended run in the package's own log, null when there is none. */
		lastRun: z
			.object({
				at: z.number().int().nonnegative().nullable(),
				lines: z.array(z.string().max(300)).max(20),
			})
			.nullable(),
	}),
});
export type AptStatusView = z.infer<typeof AptStatusView>;

export const AptUpgradeInput = z.strictObject({
	/** The owner saw the packages that restart workloads and wants them upgraded anyway. */
	acknowledgeWorkloads: z.boolean().default(false),
});
export type AptUpgradeInput = z.input<typeof AptUpgradeInput>;
export const AptRebootInput = z.strictObject({ confirm: z.literal("reboot") });
export const AptRunInput = z.strictObject({ id: z.string().min(1).max(40) });

/** What a reboot stops, for the confirmation dialog. */
export const RebootImpact = z.object({
	machines: z.array(z.string().max(100)).max(200),
	containers: z.number().int().nonnegative(),
	/** Lines the dialog adds (a preboot host: "After the reboot the system waits for the password ..."). Absent: none. */
	notes: z.array(z.string().max(300)).max(5).optional(),
});
export type RebootImpact = z.infer<typeof RebootImpact>;

// ---- Legacy: the Docker image update policy ----
// The policy and its card are gone (auto-update replaced them); only what the one-time migration reads stays
// (`autoupdate/legacy.ts`).

/** off: nothing; notify: only the list and a badge; auto: pull and redeploy inside the window. */
export const ImageUpdateMode = z.enum(["off", "notify", "auto"]);
export type ImageUpdateMode = z.infer<typeof ImageUpdateMode>;

export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const ImagePolicyWindow = z.strictObject({
	/** Local time of the host, `HH:MM`. */
	start: TimeOfDay,
	/** How long the window stays open (a window may cross midnight). */
	minutes: z.number().int().min(30).max(720),
});
export type ImagePolicyWindow = z.infer<typeof ImagePolicyWindow>;

export const ImagePolicy = z.strictObject({
	mode: ImageUpdateMode,
	window: ImagePolicyWindow,
});
export type ImagePolicy = z.infer<typeof ImagePolicy>;
export const DEFAULT_IMAGE_POLICY: ImagePolicy = {
	mode: "notify",
	window: { start: "03:00", minutes: 120 },
};
