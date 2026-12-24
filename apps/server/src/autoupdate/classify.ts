import {
	type AptPackage,
	type HeldPart,
	type HostScope,
	isKernelPackage,
	rebootAlsoRestarts,
	rebootReason,
} from "@neo/shared";

// Which of the waiting packages of the host an auto-update run may install (spec 3.2), and what needrestart said after the
// install. Pure: no I/O.

export interface Classified {
	/** What the run installs: in scope, and every opt-in the package needs is on. */
	allowed: AptPackage[];
	/** What waits, with the reason. One part per held package, except the scope, which is one part. */
	held: HeldPart[];
	/** The packages in scope that restart services or the engine (whether or not it is allowed). */
	restart: AptPackage[];
	/** The packages in scope that need a reboot to take effect (whether or not it is allowed). */
	reboot: AptPackage[];
}

export interface ClassifySettings {
	scope: HostScope;
	allowRestart: boolean;
	allowReboot: boolean;
}

const cut = (text: string, max: number): string =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

const KERNEL_HELD_DETAIL =
	"Kernel updates stay manual, except Debian's security kernels: install this one on the computer with sudo apt upgrade.";

const SCOPE_REASON = "Not a security update; the scope is security only";

export function classifyHost(
	packages: AptPackage[],
	s: ClassifySettings,
): Classified {
	const out: Classified = { allowed: [], held: [], restart: [], reboot: [] };
	const outOfScope: string[] = [];
	for (const p of packages) {
		if (s.scope === "security" && !p.security) {
			outOfScope.push(p.name);
			continue;
		}
		// Kernels stay a manual update, whatever the settings (owner decision 2026-11-24). A Debian security kernel never
		// reaches this: the host run takes it out first (`kernels` of the check) and the root script decides about it.
		if (isKernelPackage(p.name)) {
			out.held.push({
				what: cut(p.name, 300),
				reason: "approval",
				detail: KERNEL_HELD_DETAIL,
			});
			continue;
		}
		const rebootClass = rebootReason(p.name) !== null;
		// A kernel only waits for the reboot; systemd also restarts services when it is installed, and so do the packages that
		// need its exact version (they are held under the same conditions, whatever the workload rules say about their name).
		const restartClass = rebootClass
			? rebootAlsoRestarts(p.name)
			: p.restarts !== null;
		if (restartClass) out.restart.push(p);
		if (rebootClass) out.reboot.push(p);
		if (rebootClass && !s.allowReboot) {
			out.held.push({
				what: cut(p.name, 300),
				reason: "reboot",
				detail: cut(
					`${rebootReason(p.name)}. Auto-update may not reboot this host.`,
					500,
				),
			});
		} else if (restartClass && !s.allowRestart) {
			out.held.push({
				what: cut(p.name, 300),
				reason: "restart",
				detail: cut(
					`${p.restarts}. Auto-update may not restart services on this host.`,
					500,
				),
			});
		} else out.allowed.push(p);
	}
	if (outOfScope.length > 0)
		out.held.unshift({
			what: cut(
				`${outOfScope.length} package${outOfScope.length === 1 ? "" : "s"}`,
				300,
			),
			reason: "scope",
			detail: cut(`${SCOPE_REASON}: ${outOfScope.join(", ")}`, 500),
		});
	return out;
}

export interface HeldBackPart {
	name: string;
	/** The packages outside the list (or dropped ones) it needs; empty when `because` says why. */
	needs: string[];
	because: string | null;
}

const HELD_BACK =
	/^neo-held-back: ([a-z0-9][a-z0-9+.-]{0,119}(?::[a-z0-9]{1,16})?) (?:needs ([a-z0-9+.:,-]{1,1000})|because ([A-Za-z0-9 ,.'-]{1,200}))$/;

/**
 * Reads what `neo-apt-upgrade-list.sh` printed about packages it did not install because they need one outside the list.
 * The text is a root script's log: only lines of exactly this shape count.
 */
export function parseHeldBack(log: string): {
	parts: HeldBackPart[];
	nothingInstalled: boolean;
} {
	const parts: HeldBackPart[] = [];
	let nothingInstalled = false;
	for (const raw of log.split("\n", 20_000)) {
		const line = raw.trimEnd();
		if (line === "neo-nothing-installed") nothingInstalled = true;
		const m = HELD_BACK.exec(line);
		if (m && !parts.some((p) => p.name === m[1]))
			parts.push({
				name: m[1] as string,
				needs: m[2] ? m[2].split(",") : [],
				because: m[3] ?? null,
			});
	}
	return { parts, nothingInstalled };
}

export interface NeedrestartResult {
	/** needrestart is not installed: only the package rules apply. */
	missing: boolean;
	services: string[];
	/** A newer kernel is waiting (ABI-compatible or a new version). */
	kernel: boolean;
}

const SERVICE = /^[A-Za-z0-9][A-Za-z0-9@:._\\-]{0,150}\.service$/;
const MAX_SERVICES = 100;

/** Reads the batch output of `needrestart -b`. The text is another program's: only lines of a known shape count. */
export function parseNeedrestart(log: string): NeedrestartResult {
	const services: string[] = [];
	let missing = false;
	let kernel = false;
	for (const raw of log.split("\n", 5000)) {
		const line = raw.trimEnd();
		if (line === "NEEDRESTART-MISSING") missing = true;
		else if (line.startsWith("NEEDRESTART-SVC: ")) {
			const name = line.slice("NEEDRESTART-SVC: ".length);
			if (
				SERVICE.test(name) &&
				!services.includes(name) &&
				services.length < MAX_SERVICES
			)
				services.push(name);
		} else if (line === "NEEDRESTART-KSTA: 2" || line === "NEEDRESTART-KSTA: 3")
			kernel = true;
	}
	return { missing, services, kernel };
}
