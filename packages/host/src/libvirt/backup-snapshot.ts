import { basename } from "node:path";
import { IsoName, NeoError } from "@neo/shared";
import type { BackupSnapshot, VmDriver } from "../ports.js";
import type { Domains } from "./domains.js";
import { domainRef } from "./domains.js";
import { isNeoOverlay, overlayIdOf, overlayName } from "./overlay-name.js";
import {
	type ParsedDisk,
	type ParsedDomain,
	POOL_DIRS,
	parseDomainXml,
	parseDomstate,
} from "./parse.js";
import { parseVolumeNames } from "./storage.js";
import { assertDomainName, type Virsh } from "./virsh.js";

// The point-in-time view of a running machine's disks for a backup: a disk-only external snapshot of exactly the
// disks that are read (`--atomic`, `--no-metadata`: libvirt keeps nothing about it, the overlay's name is the whole
// record). The base files then stay frozen while the machine writes into the overlays; the caller streams the bases
// and ends the snapshot, which merges the overlays back with `blockcommit --active --pivot`. It is the method of the
// safety snapshot of auto-update (safety-snapshot.ts) for any number of disks, and with no guest freeze (Open decision
// 2: crash-consistent, like pulling the plug).

type Methods = Pick<
	VmDriver,
	| "backupSnapshotSupport"
	| "beginBackupSnapshot"
	| "endBackupSnapshot"
	| "backupOverlayBytes"
	| "backupOverlays"
>;

const MARKER = ".neo-bk-";
/** The id is a job id. It names a file and goes into a snapshot name, so nothing else gets through. */
const JOB_ID = /^[a-z0-9]{12}$/;
/** A drive target as libvirt names it (`vda`, `sda`, `hdb`). */
const TARGET = /^[a-z]{2,4}[a-z0-9]*$/;
const SNAPSHOT_MS = 10 * 60_000;
/** The merge of a big overlay can take hours. */
const MERGE_MS = 6 * 3_600_000;

const conflict = (message: string): never => {
	throw new NeoError("CONFLICT", message);
};

function runId(id: string): string {
	if (!JOB_ID.test(id))
		throw new NeoError("INVALID", "The backup id is not valid");
	return id;
}

function checkTargets(targets: string[]): void {
	if (targets.length === 0)
		throw new NeoError("INVALID", "A backup snapshot needs at least one disk");
	for (const target of targets)
		if (!TARGET.test(target))
			throw new NeoError(
				"INVALID",
				`Invalid disk name: ${target.slice(0, 40)}`,
			);
	if (new Set(targets).size !== targets.length)
		throw new NeoError("INVALID", "A disk is listed twice");
}

const isBkOverlay = (volume: string | null): boolean =>
	volume !== null && volume.includes(MARKER);
const isAuOverlay = (volume: string | null): boolean =>
	volume !== null && volume.includes(".neo-au-");

type Looked =
	| { ok: false; reason: string; leftoverId?: string }
	| {
			ok: true;
			ref: string;
			parsed: ParsedDomain;
			disks: ParsedDisk[];
	  };

export function createBackupSnapshot(virsh: Virsh, domains: Domains): Methods {
	async function stateOf(ref: string) {
		return parseDomstate(
			await virsh.run(["domstate", "--domain", ref, "--reason"]),
		).state;
	}

	/** Why the machine cannot be snapshotted for a backup, or the facts the snapshot needs. */
	async function look(name: string, targets: string[]): Promise<Looked> {
		const ref = await domainRef(virsh, name);
		const no = (reason: string, leftoverId?: string) => ({
			ok: false as const,
			reason,
			...(leftoverId ? { leftoverId } : {}),
		});
		const [liveXml, inactiveXml, info, snapshots, state] = await Promise.all([
			virsh.run(["dumpxml", "--domain", ref]),
			virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
			virsh.run(["dominfo", "--domain", ref]),
			virsh.run(["snapshot-list", "--domain", ref, "--name"]),
			stateOf(ref),
		]);
		const parsed = parseDomainXml(liveXml);
		// an unknown target is a mistake of the caller, not a property of the machine
		const picked: ParsedDisk[] = [];
		for (const target of targets) {
			const disk = parsed.disks.find((d) => d.target === target);
			if (!disk)
				throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
			picked.push(disk);
		}
		// first of all: a machine that runs on a neod layer is a state to clean up, and which run it belongs to is what the
		// caller needs
		const leftover = parsed.disks.find(
			(d) => !d.readonly && isBkOverlay(d.volume),
		);
		if (leftover) {
			return no(
				"a backup's working layer of an earlier run is still in place; neod merges it",
				overlayIdOf(leftover.volume as string)?.id,
			);
		}
		if (parsed.disks.some((d) => !d.readonly && isAuOverlay(d.volume)))
			return no("an auto-update safety snapshot is in place");
		if (state === "paused") return no(`${name} is paused`);
		if (state !== "running") return no(`${name} is not running`);
		if (!/^Persistent:\s+yes/m.test(info))
			return no(`${name} is not a persistent machine`);
		if (/^Managed save:\s+yes/m.test(info))
			return no(
				`${name} has a saved state (managed save); start it normally once first`,
			);
		if (snapshots.split("\n").some((l) => l.trim() !== ""))
			return no(
				`${name} has snapshots of its own; this backup copies the whole disk the old way`,
			);
		if (/<disk type='volume' device='disk'/.test(inactiveXml))
			return no(
				`${name} was defined by an older version of neod; shut it down and start it once`,
			);
		// these names go into `--diskspec <target>,snapshot=...,file=<dir>/<overlay>`, which libvirt runs as root: a comma
		// would add options of its own
		const odd = [
			...parsed.disks.map((d) => d.target),
			...parsed.cdroms.map((c) => c.target),
		].some((t) => !TARGET.test(t));
		if (
			odd ||
			picked.some(
				(d) => d.volume !== null && !IsoName.safeParse(d.volume).success,
			)
		)
			return no(
				`A disk or drive of ${name} has a name the backup does not accept (a comma, or an unusual character)`,
			);
		// a disk another machine may write to: the overlay would be merged into a base that changed under it
		if (parsed.disks.some((d) => !d.readonly && d.shareable))
			return no(
				`A disk of ${name} is shareable (another machine may write to it); a backup cannot freeze it`,
			);
		// only a TPM that swtpm emulates has state the helper can copy
		if (parsed.tpm && parsed.tpmBackend !== "emulator")
			return no(
				`The TPM of ${name} is not an emulated one (${parsed.tpmBackend ?? "unknown"} backend); its state cannot be copied`,
			);
		// The layer goes into both definitions only where they name the same file. A disk that the next start would take from
		// somewhere else would boot without what is written into the layer meanwhile: nothing is snapshotted then.
		const next = parseDomainXml(inactiveXml);
		for (const disk of picked) {
			if (next.disks.find((d) => d.target === disk.target)?.path !== disk.path)
				return no(
					`The disk ${disk.target} of ${name} is defined differently for its next start; shut it down and start it once`,
				);
			if (disk.readonly)
				return no(`The disk ${disk.target} of ${name} is read-only`);
			if (disk.format !== "qcow2")
				return no(`The disk ${disk.target} of ${name} is not a qcow2 image`);
			if (disk.pool !== "neo-vms" || disk.volume === null)
				return no(
					`The disk ${disk.target} of ${name} is not in neod's machine storage (a NAS share or another place)`,
				);
		}
		return { ok: true, ref, parsed, disks: picked };
	}

	/** The layers of one run that are volumes of the machine pool now. */
	async function overlaysOf(id: string): Promise<string[]> {
		await virsh.raw(["pool-refresh", "--pool", "neo-vms"]);
		const suffix = `${MARKER}${id}.qcow2`;
		return parseVolumeNames(
			await virsh.run(["vol-list", "--pool", "neo-vms"]),
		).filter((n) => n.endsWith(suffix));
	}

	async function deleteOverlays(id: string): Promise<void> {
		for (const volume of await overlaysOf(id))
			await virsh.run(["vol-delete", "--pool", "neo-vms", "--vol", volume]);
	}

	/** Every volume of the machine pool that is exactly a backup layer, with its run id. */
	async function overlaysOfAll(): Promise<{ id: string; volume: string }[]> {
		await virsh.raw(["pool-refresh", "--pool", "neo-vms"]);
		const out: { id: string; volume: string }[] = [];
		for (const volume of parseVolumeNames(
			await virsh.run(["vol-list", "--pool", "neo-vms"]),
		)) {
			const found = overlayIdOf(volume);
			if (found?.marker === MARKER && JOB_ID.test(found.id))
				out.push({ id: found.id, volume });
		}
		return out;
	}

	const dir = POOL_DIRS["neo-vms"];

	/** The disks of the run `id` that sit on a layer now: the live definition, with the base behind each. */
	async function layered(
		ref: string,
		id: string,
		state: "stopped" | "live",
	): Promise<{ disk: ParsedDisk; base: string }[]> {
		const parsed = parseDomainXml(
			await virsh.run(["dumpxml", "--domain", ref]),
		);
		const suffix = `${MARKER}${id}.qcow2`;
		const found: { disk: ParsedDisk; base: string }[] = [];
		for (const disk of parsed.disks) {
			if (disk.readonly) continue;
			const mine =
				disk.volume?.endsWith(suffix) ||
				disk.backing.some((b) => basename(b).endsWith(suffix));
			// a layer of another run is not ours to merge, and ours must not be merged around it
			if (!mine && isBkOverlay(disk.volume))
				return conflict(
					"The disk is not exactly this backup's layer; nothing was merged",
				);
			if (!mine) continue;
			// the active file must be exactly the layer neod made of the file behind it, and nothing sits on top
			let base = disk.backing[0];
			if (!base && state === "stopped" && disk.volume) {
				// a stopped machine's definition carries no backing chain: the layer's own file names its base
				const dump = await virsh
					.run(["vol-dumpxml", "--pool", "neo-vms", "--vol", disk.volume])
					.catch(() => "");
				base = /<backingStore>\s*<path>([^<]+)<\/path>/.exec(dump)?.[1];
			}
			const expected =
				base && !isNeoOverlay(basename(base))
					? `${dir}/${overlayName(basename(base), id, MARKER)}`
					: null;
			if (expected === null || disk.path !== expected)
				return conflict(
					"The disk is not exactly this backup's layer; nothing was merged",
				);
			found.push({ disk, base: base as string });
		}
		return found;
	}

	async function mergeAll(
		name: string,
		ref: string,
		id: string,
		layers: { disk: ParsedDisk; base: string }[],
		signal: AbortSignal | undefined,
	): Promise<void> {
		for (const { disk, base } of layers) {
			// a merge whose virsh was killed (the job or neod died in the middle) stays with QEMU as a job, and a second one is
			// refused: it is aborted, which is safe before the pivot (the layer still holds everything written since the snapshot)
			const job = await virsh.run([
				"blockjob",
				"--domain",
				ref,
				disk.target,
				"--raw",
			]);
			if (job.includes("type="))
				await virsh.run(["blockjob", "--domain", ref, disk.target, "--abort"], {
					timeoutMs: SNAPSHOT_MS,
				});
			await virsh.run(
				[
					"blockcommit",
					"--domain",
					ref,
					disk.target,
					"--active",
					"--pivot",
					"--wait",
					// the base is named, not guessed: libvirt would take the next file of the chain, which is this one, but a
					// named base is what the checks above verified
					"--base",
					base,
				],
				{ timeoutMs: MERGE_MS, ...(signal ? { signal } : {}) },
			);
		}
		domains.invalidate(name);
		const after = parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]));
		const suffix = `${MARKER}${id}.qcow2`;
		if (after.disks.some((d) => d.volume?.endsWith(suffix)))
			throw new NeoError(
				"UNAVAILABLE",
				`${name} did not return to its base disks after the merge`,
			);
	}

	/** The definition of the next start must not name a layer any more before its file is deleted. */
	async function assertDefinitionLetGo(
		name: string,
		ref: string,
		id: string,
	): Promise<void> {
		const inactive = parseDomainXml(
			await virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
		);
		if (inactive.disks.some((d) => d.volume?.endsWith(`${MARKER}${id}.qcow2`)))
			throw new NeoError(
				"UNAVAILABLE",
				`The definition of ${name} still names the backup's layer after the merge`,
			);
	}

	return {
		async backupSnapshotSupport(name, targets) {
			assertDomainName(name);
			checkTargets(targets);
			const found = await look(name, targets);
			return found.ok
				? { ok: true }
				: {
						ok: false,
						reason: found.reason,
						...(found.leftoverId ? { leftoverId: found.leftoverId } : {}),
					};
		},

		async beginBackupSnapshot(name, idIn, targets): Promise<BackupSnapshot> {
			const id = runId(idIn);
			assertDomainName(name);
			checkTargets(targets);
			const found = await look(name, targets);
			if (!found.ok) return conflict(found.reason);
			const disks = found.disks.map((disk) => ({
				target: disk.target,
				base: disk.volume as string,
				basePath: disk.path,
				overlay: overlayName(disk.volume as string, id, MARKER),
			}));
			const specs: string[] = [];
			for (const disk of disks)
				specs.push(
					"--diskspec",
					`${disk.target},snapshot=external,file=${dir}/${disk.overlay}`,
				);
			// every other drive (CDs, disks that are not read) is left out, or libvirt tries to snapshot it too
			for (const d of found.parsed.disks)
				if (!targets.includes(d.target))
					specs.push("--diskspec", `${d.target},snapshot=no`);
			for (const cd of found.parsed.cdroms)
				specs.push("--diskspec", `${cd.target},snapshot=no`);
			try {
				await virsh.run(
					[
						"snapshot-create-as",
						"--domain",
						found.ref,
						"--name",
						`neo-bk-${id}`,
						"--disk-only",
						"--atomic",
						"--no-metadata",
						...specs,
					],
					{ timeoutMs: SNAPSHOT_MS },
				);
			} catch (error) {
				// libvirt removes what it made when the snapshot fails; a stray layer would only be in the way. But a virsh that
				// was killed says nothing about what libvirtd did: a layer a disk is on holds what the guest writes and stays
				const now = await virsh
					.run(["dumpxml", "--domain", found.ref])
					.catch(() => null);
				if (now !== null && !now.includes(`${MARKER}${id}.qcow2`))
					await deleteOverlays(id).catch(() => undefined);
				throw error;
			} finally {
				domains.invalidate(name);
			}
			// the overlays are new files in the pool
			await virsh.raw(["pool-refresh", "--pool", "neo-vms"]);
			return { id, disks };
		},

		async endBackupSnapshot(name, idIn, opts) {
			const id = runId(idIn);
			assertDomainName(name);
			const ref = await domainRef(virsh, name);
			const state = await stateOf(ref);
			const stopped = state === "stopped";
			let layers = await layered(ref, id, stopped ? "stopped" : "live");
			if (layers.length === 0) {
				// nothing in use: stray volumes of the run (the machine was removed, or the merge was done earlier) still go
				await assertDefinitionLetGo(name, ref, id);
				await deleteOverlays(id);
				domains.invalidate(name);
				return "nothing";
			}
			if (stopped) {
				// a machine that is off cannot be merged: it starts paused (no guest code runs), merges and is destroyed again
				await virsh.run(["start", "--domain", ref, "--paused"], {
					timeoutMs: SNAPSHOT_MS,
				});
				domains.invalidate(name);
				let failure: unknown;
				try {
					layers = await layered(ref, id, "live");
					await mergeAll(name, ref, id, layers, opts?.signal);
				} catch (error) {
					failure = error;
				}
				try {
					await virsh.run(["destroy", "--domain", ref]);
				} catch (error) {
					failure ??= error;
				}
				domains.invalidate(name);
				if (failure) throw failure;
				if ((await stateOf(ref)) !== "stopped")
					throw new NeoError(
						"UNAVAILABLE",
						`${name} did not stop again after its disks were merged`,
					);
			} else {
				await mergeAll(name, ref, id, layers, opts?.signal);
			}
			await assertDefinitionLetGo(name, ref, id);
			await deleteOverlays(id);
			domains.invalidate(name);
			return "merged";
		},

		async backupOverlayBytes(name, idIn) {
			const id = runId(idIn);
			assertDomainName(name);
			const ref = await domainRef(virsh, name);
			const parsed = parseDomainXml(
				await virsh.run(["dumpxml", "--domain", ref]),
			);
			const suffix = `${MARKER}${id}.qcow2`;
			let total = 0;
			for (const disk of parsed.disks) {
				if (!disk.volume?.endsWith(suffix)) continue;
				const out = await virsh.run([
					"domblkinfo",
					"--domain",
					ref,
					disk.target,
				]);
				const match = /^Allocation:\s+(\d+)/m.exec(out);
				if (!match?.[1])
					throw new NeoError(
						"INTERNAL",
						"libvirt did not report the size of the backup layer",
					);
				total += Number(match[1]);
			}
			return total;
		},

		async backupOverlays() {
			const names = await overlaysOfAll();
			if (names.length === 0) return [];
			// which machine runs on each: every definition, running ones as they are now
			const users = new Map<string, string>();
			const list = await virsh.run(["list", "--all", "--uuid", "--name"]);
			for (const line of list.split("\n")) {
				const m = /^([0-9a-f-]{36}) (.+)$/i.exec(line.trimEnd());
				if (!m?.[1] || !m[2]) continue;
				// Both definitions count, and a definition that cannot be read fails the whole answer: a layer that looks unused is
				// deleted, so "unused" must never mean "could not be asked".
				for (const extra of [[], ["--inactive"]]) {
					const raw = await virsh.raw(["dumpxml", "--domain", m[1], ...extra]);
					if (raw.code !== 0) {
						// gone since the list was taken: it uses nothing
						if (raw.stderr.includes("failed to get domain")) continue;
						throw new NeoError(
							"UNAVAILABLE",
							`libvirt cannot say what ${m[2]} uses; no layer was touched`,
						);
					}
					for (const d of parseDomainXml(raw.stdout).disks) {
						if (d.path.startsWith(`${dir}/`)) users.set(basename(d.path), m[2]);
						for (const b of d.backing)
							if (b.startsWith(`${dir}/`)) users.set(basename(b), m[2]);
					}
				}
			}
			return names.map(({ id, volume }) => ({
				id,
				volume,
				machine: users.get(volume) ?? null,
			}));
		},
	};
}
