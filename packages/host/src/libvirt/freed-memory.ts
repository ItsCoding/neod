import { NeoError, VM_DISK_POOLS } from "@neo/shared";
import type { FreedMemoryResult, VmCapabilities } from "../ports.js";
import { type Domains, domainRef } from "./domains.js";
import { type FreedMemoryState, parseDomainXml, poolDir } from "./parse.js";
import type { Virsh } from "./virsh.js";
import { auditAgentDomain } from "./xml/audit.js";
import { editDomain, stripBackingChains } from "./xml/edit.js";

// Memory a guest frees goes back to the host: `freePageReporting='on'` on the virtio memory balloon. The guest's kernel names free
// pages, and QEMU gives them back to the host (`MADV_DONTNEED`); the guest gets new, empty pages when it uses them again.
//
// Sources, read for libvirt 11.3 and QEMU 10.0 (Debian 13):
//   - The setting is there since libvirt 6.9.0, for QEMU only: https://libvirt.org/formatdomain.html#memory-balloon-device . QEMU has the
//     property since 5.1 (`free-page-reporting` in `hw/virtio/virtio-balloon.c`: in v5.1.0, not in v5.0.0); libvirt refuses to start a
//     machine that asks an older one for it (`src/qemu/qemu_validate.c`).
//   - VFIO: QEMU discards nothing while a device of the host is passed through (`vfio_ram_block_discard_disable` in
//     `hw/vfio/container.c`, asked by `virtio_balloon_inhibited`), so the setting would do nothing.
//   - Locked memory: `MADV_DONTNEED` cannot be applied to locked pages (madvise(2)).
//   - Huge pages: QEMU skips a report that is not whole pages of the backing (`virtio_balloon_handle_report`), and a huge page that is
//     freed goes to the host's pool of huge pages, not to its free memory.
//     For these three the definition is left as it is (`fixed`).
//   - Postcopy and background snapshots: QEMU itself pauses the reports (`virtio_balloon_inhibited`: "Postcopy cannot deal with
//     concurrent discards"). neod uses neither, and nothing has to be switched off for a snapshot with memory.
//   - libvirt compares the attribute where it loads saved memory (`virDomainDefCheckABIStability` in `src/qemu/qemu_snapshot.c`): the
//     definition in the memory file with the running one the same snapshot kept. Both are from the moment of the snapshot, so a later
//     change of the saved definition is not part of it.

const MIN_LIBVIRT = [6, 9] as const;
const MIN_QEMU = [5, 1] as const;

function atLeast(
	version: string,
	[major, minor]: readonly [number, number],
): boolean {
	const found = /^(\d+)\.(\d+)/.exec(version);
	if (!found) return false;
	const [a, b] = [Number(found[1]), Number(found[2])];
	return a > major || (a === major && b >= minor);
}

type Versions = Pick<VmCapabilities, "libvirtVersion" | "qemuVersion">;

/** Whether libvirt and QEMU of a box know the setting; a version that cannot be read counts as too old. */
const knowsFreedMemory = (caps: Versions): boolean =>
	atLeast(caps.libvirtVersion, MIN_LIBVIRT) &&
	atLeast(caps.qemuVersion, MIN_QEMU);

/** A definition that is about to be made on a box (a restore, a move), with the setting where nothing speaks against it. */
export const withFreedMemory = (xml: string, caps: Versions): string =>
	knowsFreedMemory(caps) && parseDomainXml(xml).freedMemory === "unset"
		? editDomain(xml, (doc) => doc.setFreePageReporting())
		: xml;

const POOL_FOLDERS: Record<string, string> = Object.fromEntries(
	[...VM_DISK_POOLS, "neo-iso" as const].map((pool) => [pool, poolDir(pool)]),
);

const LAYER = /\.neo-(?:au|bk)-/;

export type FreedMemoryPlan =
	| { outcome: "add"; xml: string }
	| { outcome: "unchanged" }
	/** Not now: the machine is on the working layer of a backup or an update. */
	| { outcome: "busy" }
	/** neod does not change this definition. The reason holds nothing of the definition itself. */
	| { outcome: "left"; reason: string };

const left = (reason: string): FreedMemoryPlan => ({ outcome: "left", reason });

/**
 * Why a definition stays as it is, from what it says itself (a part of a sentence for the owner, "it stays with the machine: ..."); null
 * when it has the setting, or says nothing and can get it.
 */
export function freedMemoryReason(state: FreedMemoryState): string | null {
	switch (state) {
		case "off":
			return "this is switched off in the machine's definition";
		case "none":
			return "the machine has no memory balloon of the kind this needs (virtio)";
		case "fixed":
			return "its memory is locked, made of huge pages or used by a device of the host";
		default:
			return null;
	}
}

/** What to do about a machine that exists, from its saved definition and (when it runs) its live one. */
export function planFreedMemory(
	savedXml: string,
	liveXml: string | null,
	caps: Versions & Pick<VmCapabilities, "bridges">,
): FreedMemoryPlan {
	const saved = parseDomainXml(savedXml);
	if (saved.freedMemory === "on") return { outcome: "unchanged" };
	const reason = freedMemoryReason(saved.freedMemory);
	if (reason) return left(reason);
	if (!knowsFreedMemory(caps))
		return left("libvirt or QEMU on its computer is too old for it");
	const disks = [
		...saved.disks,
		...(liveXml === null ? [] : parseDomainXml(liveXml).disks),
	];
	if (disks.some((d) => [d.path, ...d.backing].some((f) => LAYER.test(f))))
		return { outcome: "busy" };
	const xml = stripBackingChains(
		editDomain(savedXml, (doc) => doc.setFreePageReporting()),
	);
	// What was written by hand and is not neod's to write back stays as it is. An older neod named the volumes of its pools where the
	// audit knows their files: the same thing, so it is looked at as files (and written back as it was).
	const asFiles = editDomain(xml, (doc) =>
		doc.setDiskFiles(POOL_FOLDERS, { cdroms: true }),
	);
	if (
		auditAgentDomain(
			asFiles,
			caps.bridges.length > 0 ? caps.bridges : undefined,
			"any",
		).length > 0
	)
		return left(
			"its definition has parts that neod did not write, so neod does not change it",
		);
	return { outcome: "add", xml };
}

/** `planFreedMemory`'s answer as the drivers give it. */
export function freedMemoryAnswer(
	name: string,
	plan: Exclude<FreedMemoryPlan, { outcome: "add" }>,
): FreedMemoryResult {
	if (plan.outcome === "busy")
		throw new NeoError(
			"CONFLICT",
			`${name} is on the working layer of a backup or an update`,
		);
	return plan.outcome === "left"
		? plan
		: { outcome: "unchanged", reason: null };
}

/** `VmDriver.returnFreedMemory` for libvirt. */
export function createFreedMemory(deps: {
	virsh: Virsh;
	domains: Pick<Domains, "invalidate">;
	capabilities: () => Promise<VmCapabilities>;
}): (name: string) => Promise<FreedMemoryResult> {
	const { virsh } = deps;
	return async (name) => {
		const ref = await domainRef(virsh, name);
		const caps = await deps.capabilities();
		// With the secrets: a VNC password that a plain dump leaves out would be gone after the define. (The audit refuses a definition that
		// has one, and nothing of this text leaves this function.)
		const readSaved = () =>
			virsh.run(["dumpxml", "--domain", ref, "--inactive", "--security-info"]);
		const live = await virsh.run(["dumpxml", "--domain", ref]);
		const saved = await readSaved();
		const plan = planFreedMemory(saved, live, caps);
		if (plan.outcome !== "add") return freedMemoryAnswer(name, plan);
		const info = await virsh.run(["dominfo", "--domain", ref]);
		if (!/^Persistent:\s+yes/m.test(info))
			return {
				outcome: "left",
				reason: "the machine has no saved definition",
			};
		// Somebody may have saved another definition meanwhile (`virsh edit`): that one is not written over.
		if ((await readSaved()) !== saved)
			throw new NeoError(
				"CONFLICT",
				`The definition of ${name} was changed at the same moment`,
			);
		await virsh.run(["define", "--file", "/dev/stdin"], { input: plan.xml });
		deps.domains.invalidate(name);
		return { outcome: "added", reason: null };
	};
}
