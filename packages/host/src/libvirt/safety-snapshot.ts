import { basename, dirname } from "node:path";
import {
	IsoName,
	isVmDiskPool,
	NeoError,
	type VmPoolName,
	vmFileAt,
	vmPoolDir,
} from "@neo/shared";
import type { VmDriver } from "../ports.js";
import { LOST_ANSWER } from "./backup-snapshot.js";
import type { Domains } from "./domains.js";
import { domainRef } from "./domains.js";
import { virshError } from "./errors.js";
import { isNeoOverlay, overlayName as overlayNameOf } from "./overlay-name.js";
import {
	type ParsedDisk,
	type ParsedDomain,
	parseDomainXml,
	parseDomstate,
} from "./parse.js";
import { parseVolumeNames } from "./storage.js";
import { assertDomainName, type Virsh } from "./virsh.js";

// The safety snapshot of auto-update (spec 3.4), by the method the AU0 spike verified on the NUC
// (docs/superpowers/specs/auto-update-au0-spike.md, "Method A"): a disk-only external snapshot with `--no-metadata`, so
// libvirt keeps nothing about it. The caller saves the definition before (this module hands it back), and the UEFI and
// TPM state is the server's business (the helper reads and writes it). Revert re-defines the SAVED definition (never an
// edited one: after the snapshot the persistent definition names the overlay, and a patched copy keeps a stale
// `<backingStore>`), then deletes the overlay. Release is `blockcommit --active --pivot`, then the overlay goes.

type Methods = Pick<
	VmDriver,
	| "safetySupport"
	| "safetySnapshot"
	| "revertSafetySnapshot"
	| "releaseSafetySnapshot"
>;

const MARKER = ".neo-au-";
const SAFE_ID = /^[a-z0-9][a-z0-9-]{3,63}$/;
/** A volume that is exactly neo's overlay of a run: `<disk>.neo-au-<id>.qcow2` (a file on top of one has more after the id). */
const OVERLAY_ID = /\.neo-au-([a-z0-9][a-z0-9-]{3,63})\.qcow2$/;
const LONG_MS = 10 * 60_000;
/** A drive target as libvirt names it (`vda`, `sda`, `hdb`). */
const TARGET = /^[a-z]{2,4}[a-z0-9]*$/;
/** Where the root helper reads and writes the UEFI variables of a machine (`<dir>/<name>_VARS.qcow2`). */
const NVRAM_DIR = "/var/lib/libvirt/qemu/nvram";

/** The overlay of the run `id` for a disk volume: next to the disk, in the machine pool. */
export function overlayName(volume: string, id: string): string {
	return overlayNameOf(volume, id, MARKER);
}

const conflict = (message: string): never => {
	throw new NeoError("CONFLICT", message);
};

function runId(id: string): string {
	if (!SAFE_ID.test(id))
		throw new NeoError("INVALID", "The safety snapshot id is not valid");
	return id;
}

const isAuOverlay = (volume: string | null): boolean =>
	volume !== null && volume.includes(MARKER);
const isBkOverlay = (volume: string | null): boolean =>
	volume !== null && volume.includes(".neo-bk-");

interface Looked {
	ref: string;
	parsed: ParsedDomain;
	/** The persistent definition as libvirt writes it: what a revert defines again. */
	inactiveXml: string;
	disk: ParsedDisk;
	/** The pool of the disk: the overlay lies next to it. */
	pool: VmPoolName;
}

export function createSafetySnapshot(virsh: Virsh, domains: Domains): Methods {
	async function stateOf(ref: string) {
		return parseDomstate(
			await virsh.run(["domstate", "--domain", ref, "--reason"]),
		).state;
	}

	/** Why the machine cannot have a safety snapshot, or the facts the snapshot needs. */
	async function look(
		name: string,
	): Promise<
		| { ok: false; reason: string; leftover?: boolean; leftoverId?: string }
		| ({ ok: true } & Looked)
	> {
		const ref = await domainRef(virsh, name);
		const no = (reason: string) => ({ ok: false as const, reason });
		const [liveXml, inactiveXml, info, snapshots] = await Promise.all([
			virsh.run(["dumpxml", "--domain", ref]),
			virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
			virsh.run(["dominfo", "--domain", ref]),
			virsh.run(["snapshot-list", "--domain", ref, "--name"]),
		]);
		const parsed = parseDomainXml(liveXml);
		// a backup is reading the disks right now (or left its layer): not a safety snapshot's leftover, the backup's
		// own recovery merges it
		if (parsed.disks.some((d) => !d.readonly && isBkOverlay(d.volume)))
			return no(`a backup is reading ${name}'s disks`);
		// first of all: a machine that runs on a safety overlay (an earlier run left it, snapshots of the owner or not) is a
		// state to clean up, and which run it belongs to is what the caller needs
		const onOverlay = parsed.disks.find(
			(d) => !d.readonly && isAuOverlay(d.volume),
		);
		if (onOverlay) {
			const id = OVERLAY_ID.exec(onOverlay.volume as string)?.[1];
			return {
				...no(`${name} already has a safety snapshot`),
				leftover: true,
				...(id ? { leftoverId: id } : {}),
			};
		}
		if (!/^Persistent:\s+yes/m.test(info))
			return no(`${name} is not a persistent machine`);
		if (/^Managed save:\s+yes/m.test(info))
			return no(
				`${name} has a saved state (managed save); start it normally once first`,
			);
		if (snapshots.split("\n").some((l) => l.trim() !== ""))
			return no(`${name} has snapshots; the safety snapshot needs none`);
		if (/<disk type='volume' device='disk'/.test(inactiveXml))
			return no(
				`${name} was defined by an older version of neod; shut it down and start it once`,
			);
		if (parsed.cdroms.some((c) => c.volumeSource))
			return no(
				`A CD of ${name} is a library volume; eject it first, or use a backup`,
			);
		const writable = parsed.disks.filter((d) => !d.readonly);
		if (writable.length === 0) return no(`${name} has no disk to protect`);
		if (writable.length > 1)
			return no(
				`${name} has several writable disks; the safety snapshot handles one`,
			);
		const disk = writable[0] as ParsedDisk;
		// these names go into `--diskspec <target>,snapshot=...,file=<dir>/<overlay>`, which libvirt runs as root: a comma would
		// add options of its own
		const odd = [
			...parsed.disks.map((d) => d.target),
			...parsed.cdroms.map((c) => c.target),
		].some((t) => !TARGET.test(t));
		if (
			odd ||
			(disk.volume !== null && !IsoName.safeParse(disk.volume).success)
		)
			return no(
				`A disk or drive of ${name} has a name the safety snapshot does not accept (a comma, or an unusual character)`,
			);
		// a disk another machine may write to: the overlay would be merged into a base that changed under it
		if (parsed.disks.some((d) => !d.readonly && d.shareable))
			return no(
				`A disk of ${name} is shareable (another machine may write to it); the safety snapshot cannot protect it`,
			);
		// only a TPM that swtpm emulates has state the helper can copy
		if (parsed.tpm && parsed.tpmBackend !== "emulator")
			return no(
				`The TPM of ${name} is not an emulated one (${parsed.tpmBackend ?? "unknown"} backend); its state cannot be copied`,
			);
		if (disk.format !== "qcow2")
			return no(`The disk of ${name} is not a qcow2 image`);
		if (!isVmDiskPool(disk.pool) || disk.volume === null)
			return no(
				`The disk of ${name} is not in neod's machine storage (a NAS share or another place)`,
			);
		if (parsed.firmware !== "bios" && parsed.nvramFormat !== "qcow2")
			return no(`The UEFI variables of ${name} are stored raw`);
		// the helper reads the NVRAM from its fixed place, whatever the definition says
		if (
			parsed.firmware !== "bios" &&
			parsed.nvramPath !== `${NVRAM_DIR}/${name}_VARS.qcow2`
		)
			return no(
				`The UEFI variables of ${name} are not at ${NVRAM_DIR}/${name}_VARS.qcow2, where neod copies them from`,
			);
		return { ok: true, ref, parsed, inactiveXml, disk, pool: disk.pool };
	}

	/** The overlays of one run that are volumes of a pool now. */
	async function overlaysOf(pool: VmPoolName, id: string): Promise<string[]> {
		await virsh.raw(["pool-refresh", "--pool", pool]);
		const suffix = `${MARKER}${id}.qcow2`;
		return parseVolumeNames(
			await virsh.run(["vol-list", "--pool", pool]),
		).filter((n) => n.endsWith(suffix));
	}

	/** Deletes the overlays of a run in the pools the disks of the machine are in. */
	async function deleteOverlays(
		disks: readonly ParsedDisk[],
		id: string,
	): Promise<void> {
		for (const pool of new Set(disks.map((d) => d.pool))) {
			if (!isVmDiskPool(pool)) continue;
			for (const volume of await overlaysOf(pool, id))
				await virsh.run(["vol-delete", "--pool", pool, "--vol", volume]);
		}
	}

	return {
		async safetySupport(name) {
			assertDomainName(name);
			const found = await look(name);
			return found.ok
				? { ok: true }
				: {
						ok: false,
						reason: found.reason,
						...(found.leftover ? { leftover: true } : {}),
						...(found.leftoverId ? { leftoverId: found.leftoverId } : {}),
					};
		},

		async safetySnapshot(name, idIn, opts) {
			const id = runId(idIn);
			assertDomainName(name);
			const found = await look(name);
			if (!found.ok) return conflict(found.reason);
			const overlay = overlayName(found.disk.volume as string, id);
			await opts?.claim?.([overlay]);
			const specs = [
				"--diskspec",
				`${found.disk.target},snapshot=external,file=${vmPoolDir(found.pool)}/${overlay}`,
			];
			// every other drive (CDs, read-only disks) is left out, or libvirt tries to snapshot it too
			for (const d of found.parsed.disks)
				if (d.target !== found.disk.target)
					specs.push("--diskspec", `${d.target},snapshot=no`);
			for (const cd of found.parsed.cdroms)
				specs.push("--diskspec", `${cd.target},snapshot=no`);
			// nothing is deleted when this fails: libvirt removes what it made itself, and after a killed virsh libvirtd may
			// still switch the disk to the overlay
			let answer: { code: number; stderr: string } | null = null;
			try {
				answer = await virsh.raw(
					[
						"snapshot-create-as",
						"--domain",
						found.ref,
						"--name",
						`neo-au-${id}`,
						"--disk-only",
						"--atomic",
						"--no-metadata",
						...specs,
					],
					{ timeoutMs: LONG_MS },
				);
			} catch {
				// killed or timed out: no answer
			} finally {
				domains.invalidate(name);
			}
			if (!answer || (answer.code !== 0 && LOST_ANSWER.test(answer.stderr)))
				// the run's failure on Home: short enough to be shown whole
				throw new NeoError(
					"UNAVAILABLE",
					"libvirt gave no answer; the VM may still move to a safety layer. Run it again to check",
				);
			if (answer.code !== 0) throw virshError(answer.stderr);
			// the overlay is a new file in the pool
			await virsh.raw(["pool-refresh", "--pool", found.pool]);
			return { id, overlays: [overlay], savedXml: found.inactiveXml };
		},

		async revertSafetySnapshot(name, idIn, savedXml) {
			const id = runId(idIn);
			assertDomainName(name);
			const ref = await domainRef(virsh, name);
			if ((await stateOf(ref)) !== "stopped")
				return conflict(
					`${name} must be shut off before its safety snapshot is reverted`,
				);
			// what is defined again must be this machine's own definition, on its base disk
			const live = parseDomainXml(
				await virsh.run(["dumpxml", "--domain", ref]),
			);
			let saved: ParsedDomain;
			try {
				saved = parseDomainXml(savedXml);
			} catch {
				throw new NeoError("INVALID", "The saved definition cannot be read");
			}
			if (saved.name !== name || saved.uuid !== live.uuid)
				return conflict(`The saved definition is not the one of ${name}`);
			// a machine on the overlay of another run is not the machine this run took a snapshot of
			const suffix = `${MARKER}${id}.qcow2`;
			if (
				live.disks.some(
					(d) =>
						!d.readonly &&
						isNeoOverlay(d.volume) &&
						!d.volume?.endsWith(suffix),
				)
			)
				return conflict(
					`${name} runs on a safety snapshot that is not the one of this run; nothing was reverted`,
				);
			if (
				saved.disks.some(
					(d) =>
						isNeoOverlay(d.volume) ||
						d.path.includes(MARKER) ||
						d.path.includes(".neo-bk-"),
				)
			)
				throw new NeoError(
					"INVALID",
					"The saved definition still points at an overlay",
				);
			await virsh.run(["define", "--file", "/dev/stdin"], { input: savedXml });
			domains.invalidate(name);
			// the persistent definition pointed at the overlay until the define above: only now may the file go, and only while the
			// machine is still off (the owner may have started it meanwhile: a running machine has the overlay open)
			if ((await stateOf(ref)) !== "stopped")
				return conflict(
					`${name} was started while its safety snapshot was reverted; the overlay was kept`,
				);
			await deleteOverlays(saved.disks, id);
		},

		async releaseSafetySnapshot(name, idIn) {
			const id = runId(idIn);
			assertDomainName(name);
			const ref = await domainRef(virsh, name);
			const state = await stateOf(ref);
			const disks = async () =>
				parseDomainXml(await virsh.run(["dumpxml", "--domain", ref])).disks;
			const onOverlay = (await disks()).find(
				(d) => !d.readonly && isNeoOverlay(d.volume),
			);
			if (onOverlay) {
				// first: a machine that is off cannot be merged live, and its persistent definition may carry no backing chain, which
				// the check below would then report as a layer that is not neo's
				if (state === "stopped")
					return conflict(
						`${name} must be running to merge its safety snapshot; start it and try again`,
					);
				// only neo's own layer is merged: the active file is exactly this run's overlay of the file behind it, and the
				// owner has no snapshot (an internal one lives in the overlay file, an external one sits on top of it)
				const base = onOverlay.backing[0];
				const expected =
					base && vmFileAt(base) && !isNeoOverlay(basename(base))
						? `${dirname(base)}/${overlayName(basename(base), id)}`
						: null;
				if (expected === null || onOverlay.path !== expected)
					return conflict(
						`The disk of ${name} is not exactly the safety snapshot of this run; nothing was merged`,
					);
				if (
					(await virsh.run(["snapshot-list", "--domain", ref, "--name"]))
						.split("\n")
						.some((l) => l.trim() !== "")
				)
					return conflict(
						`${name} has snapshots of its own on top of the safety snapshot; nothing was merged`,
					);
				await virsh.run(
					[
						"blockcommit",
						"--domain",
						ref,
						onOverlay.target,
						"--active",
						"--pivot",
						"--wait",
					],
					{ timeoutMs: LONG_MS },
				);
				domains.invalidate(name);
				if ((await disks()).some((d) => !d.readonly && isNeoOverlay(d.volume)))
					throw new NeoError(
						"UNAVAILABLE",
						`${name} did not return to its base disk after the merge`,
					);
			}
			await deleteOverlays(await disks(), id);
			domains.invalidate(name);
		},
	};
}
