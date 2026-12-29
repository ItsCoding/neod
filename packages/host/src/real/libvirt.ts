import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	DisplayName,
	type ImageRef,
	isVmDiskPool,
	type MachineDetail,
	NeoError,
	type Preset,
	vmPoolDir,
} from "@neo/shared";
import { XMLParser } from "fast-xml-parser";
import { execFileResult, spawnStream } from "../exec.js";
import { createBackup } from "../libvirt/backup.js";
import {
	LAYER_HEAD_BYTES,
	onBackupLayer,
	retireOnLayer,
} from "../libvirt/backup-layer.js";
import { createBackupSnapshot } from "../libvirt/backup-snapshot.js";
import { createConsole } from "../libvirt/console.js";
import { type DiscLookHooks, refuseLinkedDiscs } from "../libvirt/disc-look.js";
import { diskFactsOf } from "../libvirt/disk-facts.js";
import { createDomains, domainRef, toDetail } from "../libvirt/domains.js";
import { createEventStream, type EventStream } from "../libvirt/events.js";
import { flushFileSystem } from "../libvirt/flush.js";
import { createFreedMemory } from "../libvirt/freed-memory.js";
import { createGuest } from "../libvirt/guest.js";
import { createHardware } from "../libvirt/hardware.js";
import {
	firmwareHoldersOf,
	holdersIn,
	holdingsOf,
	readKeptDefinitions,
} from "../libvirt/holdings.js";
import {
	parseDomCapabilities,
	parseHostCpu,
	parseProcArp,
	parseProcRoute,
} from "../libvirt/host-facts.js";
import { headOf } from "../libvirt/image-guard.js";
import { type ParsedDomain, parseDomainXml } from "../libvirt/parse.js";
import { createSafetySnapshot } from "../libvirt/safety-snapshot.js";
import { snapshotSupport } from "../libvirt/snapshot-support.js";
import { createSnapshots } from "../libvirt/snapshots.js";
import { createStats } from "../libvirt/stats.js";
import { createStorage } from "../libvirt/storage.js";
import { assertDomainName, createVirsh } from "../libvirt/virsh.js";
import { buildDomainXml } from "../libvirt/xml/build.js";
import type {
	RealVmOptions,
	VmCapabilities,
	VmDriver,
	VmEvent,
	VmKeptDefinitions,
	VmLayerFacts,
} from "../ports.js";
import { createConvertImage } from "./qemu-img.js";

const CAPABILITIES_MS = 30_000;

/** Whether `virsh capabilities` offers the `kvm` domain type for the guests of this architecture. */
export function guestHasKvm(capabilitiesXml: string, arch: string): boolean {
	const guests = capabilitiesXml.match(/<guest>[\s\S]*?<\/guest>/g) ?? [];
	return guests.some(
		(guest) =>
			new RegExp(`<arch name=['"]${arch}['"]`).test(guest) &&
			/<domain type=['"]kvm['"]/.test(guest),
	);
}

const parseOne = (output: string, pattern: RegExp): string | undefined =>
	pattern.exec(output)?.[1]?.trim();

/**
 * The default gateway and its hardware address, read from /proc (nothing is spawned: neo's sandbox blocks `ip`). The hardware address is
 * known only while the gateway is in the neighbour table. Whatever cannot be read gives null; this never throws.
 */
async function defaultGateway(
	sysRoot: string,
): Promise<{ address: string; mac: string | null } | null> {
	try {
		const address = parseProcRoute(
			await readFile(join(sysRoot, "proc/net/route"), "utf8"),
		);
		if (!address) return null;
		const mac = await readFile(join(sysRoot, "proc/net/arp"), "utf8").then(
			(text) => parseProcArp(text, address),
			() => null,
		);
		return { address, mac };
	} catch {
		return null;
	}
}

/**
 * The LAN bridges, read from sysfs: a network device with a `bridge` directory is a bridge. Nothing is spawned,
 * because neo's own sandbox blocks `ip`. A missing or unreadable sysfs gives none; this never throws.
 */
async function lanBridges(sysRoot: string): Promise<string[]> {
	const base = join(sysRoot, "sys/class/net");
	const names = await readdir(base).catch((): string[] => []);
	const isBridge = await Promise.all(
		names.map((name) =>
			stat(join(base, name, "bridge")).then(
				(entry) => entry.isDirectory(),
				() => false,
			),
		),
	);
	return (
		names
			.filter((_, index) => isBridge[index])
			// libvirt's own NAT bridge and container bridges are not LAN bridges.
			.filter((name) => !/^(virbr|docker|br-)/.test(name))
			.sort()
	);
}

/**
 * The libvirt adapter (`virsh -c qemu:///system`, rules L1 to L15). The groups after the core fill in with the
 * tasks that own them; until then those methods check the machine name and answer UNAVAILABLE.
 */
export function createRealVm(
	options: RealVmOptions,
): VmDriver & VmKeptDefinitions & VmLayerFacts {
	const exec = options.exec ?? execFileResult;
	const spawn = options.spawn ?? spawnStream;
	const sysRoot = options.sysRoot ?? "/";
	const virsh = createVirsh(exec);
	const domains = createDomains(virsh);

	// ---- events: one stream for all listeners ----
	const listeners = new Set<(e: VmEvent) => void>();
	let stream: EventStream | null = null;
	const dispatch = (event: VmEvent): void => {
		if (event.type === "domain") domains.invalidate(event.name);
		else domains.invalidate();
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// A broken listener must not stop the others.
			}
		}
	};

	// ---- capabilities ----
	let cached: { at: number; caps: VmCapabilities } | null = null;
	async function probeCapabilities(): Promise<VmCapabilities> {
		const [
			version,
			nodeinfo,
			capabilitiesXml,
			network,
			bridges,
			domcaps,
			gateway,
		] = await Promise.all([
			virsh.run(["version"]),
			virsh.run(["nodeinfo"]),
			virsh.run(["capabilities"]),
			virsh.raw(["net-info", "--network", "default"]),
			lanBridges(sysRoot),
			virsh.raw(["domcapabilities"]),
			defaultGateway(sysRoot),
		]);
		const domCaps =
			domcaps.code === 0
				? parseDomCapabilities(domcaps.stdout)
				: { uefi: false, tpm: false, models: [] as string[] };
		const xml = new XMLParser({ ignoreAttributes: false }).parse(
			capabilitiesXml,
		) as {
			capabilities?: { host?: { cpu?: { arch?: string } } };
		};
		const arch = xml.capabilities?.host?.cpu?.arch;
		if (arch !== "x86_64" && arch !== "aarch64")
			throw new NeoError(
				"UNAVAILABLE",
				`Virtual machines are not supported on ${arch ?? "this"} hosts`,
			);
		const presets: Preset[] =
			arch === "x86_64" ? ["linux", "windows11", "other"] : ["linux", "other"];
		return {
			arch,
			// libvirtd lists a kvm domain type only when it can use /dev/kvm. neo's own sandbox (PrivateDevices) hides the
			// device, so a `test -c /dev/kvm` here would say tcg on a host that has KVM.
			accel: guestHasKvm(capabilitiesXml, arch) ? "kvm" : "tcg",
			libvirtVersion:
				parseOne(version, /^Using library:\s+libvirt\s+(\S+)/m) ?? "",
			qemuVersion:
				parseOne(version, /^Running hypervisor:\s+QEMU\s+(\S+)/m) ?? "",
			hostThreads: Number(parseOne(nodeinfo, /^CPU\(s\):\s+(\d+)/m) ?? 0),
			hostMemoryMiB: Math.floor(
				Number(parseOne(nodeinfo, /^Memory size:\s+(\d+)/m) ?? 0) / 1024,
			),
			bridges,
			natAvailable:
				network.code === 0 && /^Active:\s+yes/m.test(network.stdout),
			presets,
			secureBoot: arch === "x86_64",
			tpmLiveSnapshots: options.tpmLiveSnapshots ?? false,
			host: {
				cpu: {
					...parseHostCpu(capabilitiesXml),
					models: domCaps.models,
				},
				uefi: domCaps.uefi,
				tpm: domCaps.tpm,
				gateway,
			},
		};
	}

	async function capabilities(): Promise<VmCapabilities> {
		if (cached && Date.now() - cached.at < CAPABILITIES_MS) return cached.caps;
		const caps = await probeCapabilities();
		cached = { at: Date.now(), caps };
		return caps;
	}

	const consoleMethods = createConsole(virsh);
	const guestMethods = createGuest(
		virsh,
		domains,
		consoleMethods.consoleSocket,
		{
			connect: options.connectConsole,
			inputDelayMs: options.inputDelayMs,
		},
	);
	const storage = createStorage(virsh, domains, spawn, options.images);
	const hardware = createHardware({ virsh, domains, storage, capabilities });
	const returnFreedMemory = createFreedMemory({ virsh, domains, capabilities });
	const statsMethods = createStats(virsh, domains);
	const tpmLiveSnapshots = options.tpmLiveSnapshots ?? false;
	const {
		kinds: snapshotKinds,
		count: snapshotCount,
		...snapshotMethods
	} = createSnapshots(
		virsh,
		domains,
		{ tpmLiveSnapshots },
		undefined,
		{ setCdrom: hardware.setCdrom, volumes: storage.volumes },
		// A notice is not a change of any machine: it reaches the listeners without dropping the cached domains.
		(notice) => {
			for (const listener of [...listeners]) {
				try {
					listener(notice);
				} catch {
					// A broken listener must not stop the others.
				}
			}
		},
	);

	// One call at a time for a machine's power, its retirement and its deletion: a start must not land between the check that a
	// machine is stopped and the undefine that takes it out of libvirt.
	const busy = new Map<string, Promise<unknown>>();
	async function exclusive<T>(
		name: string,
		work: () => Promise<T>,
	): Promise<T> {
		const run = (busy.get(name) ?? Promise.resolve())
			.catch(() => undefined)
			.then(work);
		busy.set(name, run);
		try {
			return await run;
		} finally {
			if (busy.get(name) === run) busy.delete(name);
		}
	}

	/** A machine whose memory is saved goes on with the definition it was saved with; one that cannot be read promises nothing. */
	async function freedAfterSave(
		name: string,
		saved: ParsedDomain,
	): Promise<NonNullable<MachineDetail["freedMemory"]>> {
		const now = await virsh
			.run(["managedsave-dumpxml", "--domain", await domainRef(virsh, name)])
			.then((xml) => parseDomainXml(xml).freedMemory === "on")
			.catch(() => false);
		return { now, next: saved.freedMemory === "on", resumes: true };
	}

	let discHooks: DiscLookHooks = {};

	/** No new machine gets a disc that is a link (`lookAtImage`). */
	const lookAtDiscs = async (
		images: readonly (ImageRef | null)[],
	): Promise<void> => {
		for (const image of images) if (image) await storage.lookAtImage(image);
	};

	const api: VmDriver & VmKeptDefinitions & VmLayerFacts = {
		capabilities,

		list: () => domains.listDomains(),

		async get(name) {
			const data = await domains.getDomain(name);
			if (!data) return null;
			// Whether and how the machine can be snapshotted: the kinds of its snapshots decide the strategy (L9).
			const kinds = await snapshotKinds(data.parsed.uuid);
			const snapshotTotal = await snapshotCount(data.parsed.uuid);
			const snapshots = snapshotSupport(
				data.parsed,
				data.state,
				{ tpmLiveSnapshots },
				kinds,
			);
			// A running machine may wait for a restart to apply some changes; its memory is what was asked of it.
			if (data.state === "stopped")
				return toDetail(data, {
					snapshots,
					snapshotCount: snapshotTotal,
					...(data.managedSave
						? { freedMemory: await freedAfterSave(name, data.parsed) }
						: {}),
				});
			try {
				const { pendingRestart, memoryMiB, clipboard, freedMemory } =
					await hardware.runtimeDiff(name);
				return {
					...toDetail(data, {
						pendingRestart,
						snapshots,
						clipboard,
						freedMemory,
						snapshotCount: snapshotTotal,
					}),
					memoryMiB,
				};
			} catch (error) {
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return null;
				throw error;
			}
		},

		power: (name, action) =>
			exclusive(name, async () => {
				// A disc that was a file when it was inserted may be a link by now: whoever writes to the share decides that.
				if (action === "start")
					await refuseLinkedDiscs({
						machine: name,
						discs: async () =>
							(await domains.getDomain(name))?.parsed.cdroms.map(
								(c) => c.image,
							) ?? [],
						look: storage.seeImage,
						hooks: discHooks,
					});
				return domains.power(name, action);
			}),

		onDiscLook(hooks) {
			discHooks = hooks;
		},

		watch(listener) {
			listeners.add(listener);
			if (!stream) stream = createEventStream({ spawn, onEvent: dispatch });
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0) {
					stream?.stop();
					stream = null;
				}
			};
		},

		async define(spec) {
			// Refuses an invalid spec (INVALID) before libvirt is asked anything.
			const xml = buildDomainXml(spec);
			await lookAtDiscs(spec.cdroms.map((c) => c.image));
			const existing = await virsh.raw(["domstate", "--domain", spec.name]);
			if (existing.code === 0)
				throw new NeoError(
					"CONFLICT",
					`A machine named ${spec.name} already exists`,
				);
			await virsh.run(["define", "--file", "/dev/stdin"], { input: xml });
			domains.invalidate(spec.name);
		},

		async dumpXml(name) {
			const ref = await domainRef(virsh, name);
			return virsh.run(["dumpxml", "--domain", ref, "--inactive"]);
		},

		async defineXml(xml, mode) {
			const parsed = parseDomainXml(xml);
			assertDomainName(parsed.name);
			const existing = await virsh.raw(["domuuid", "--domain", parsed.name]);
			const present = existing.code === 0;
			if (mode === "create" && present)
				throw new NeoError(
					"CONFLICT",
					`A machine named ${parsed.name} already exists`,
				);
			if (mode === "replace" && existing.stdout.trim() !== parsed.uuid)
				throw new NeoError(
					"CONFLICT",
					`${parsed.name} is not the machine this definition belongs to`,
				);
			await virsh.run(["define", "--file", "/dev/stdin"], { input: xml });
			domains.invalidate(parsed.name);
			return { name: parsed.name, uuid: parsed.uuid };
		},

		// neither a start nor a deletion lands between the look at the definition and the define
		returnFreedMemory: (name) => exclusive(name, () => returnFreedMemory(name)),

		...storage,
		...createBackup({ virsh, domains, storage }),

		// a start between the look and the undefine would leave the machine running on disks that are then deleted
		deleteMachine: (name, opts) =>
			exclusive(name, () => storage.deleteMachine(name, opts)),

		retire: (name) =>
			exclusive(name, async () => {
				assertDomainName(name);
				const ref = await domainRef(virsh, name);
				const data = await domains.getDomain(name);
				if (!data) throw new NeoError("NOT_FOUND", `No machine named ${name}`);
				if (data.state !== "stopped")
					throw new NeoError(
						"CONFLICT",
						`${name} must be shut down before it is taken over`,
					);
				if ((await snapshotCount(data.parsed.uuid)) > 0)
					throw new NeoError(
						"CONFLICT",
						`${name} has snapshots; delete them first`,
					);
				const xml = await virsh.run(["dumpxml", "--domain", ref, "--inactive"]);
				// A layer is named by this definition alone: without it the machine would be put back on its disks as they were
				// before the backup, and nobody would merge what was written since.
				if (onBackupLayer(parseDomainXml(xml).disks))
					throw new NeoError("CONFLICT", retireOnLayer(name));
				// What libvirt keeps with the definition stays: the UEFI variables and the TPM state (and the disks, which undefine never
				// touches). Defining the XML again finds them where the definition says.
				await virsh.run([
					"undefine",
					"--domain",
					ref,
					"--keep-nvram",
					"--keep-tpm",
				]);
				domains.invalidate(name);
				// The check above and the undefine are two calls, and libvirt has no lock against a start by someone else (virsh, autostart
				// after a restart of libvirtd). A machine that was started in between is now transient: it runs with no definition, and
				// the caller would believe it is stopped. Ask libvirt again; one that is still there is defined again as it was, and the
				// caller is told it was not taken over. (Starts through this driver wait: `power` and `retire` share one lock per name.)
				const left = await virsh.raw(["domstate", "--domain", ref]);
				if (left.code === 0 && !/^shut off/m.test(left.stdout)) {
					await virsh.run(["define", "--file", "/dev/stdin"], { input: xml });
					domains.invalidate(name);
					throw new NeoError(
						"CONFLICT",
						`${name} was started while it was being taken over; it was defined again and runs as before`,
					);
				}
				return { xml };
			}),

		async setTitle(name, title) {
			assertDomainName(name);
			const value = title ?? "";
			if (value !== "" && !DisplayName.safeParse(value).success)
				throw new NeoError(
					"INVALID",
					"The title must be 1 to 60 characters without control characters",
				);
			const ref = await domainRef(virsh, name);
			const { state } = await domains.state(name);
			// An empty description clears the title.
			await virsh.run([
				"desc",
				"--domain",
				ref,
				"--title",
				"--config",
				...(state === "stopped" ? [] : ["--live"]),
				"--new-desc",
				value,
			]);
			domains.invalidate(name);
		},

		updateHardware: hardware.updateHardware,
		expandDisk: hardware.expandDisk,
		addDisk: hardware.addDisk,
		setCdrom: hardware.setCdrom,
		materializeNvram: hardware.materializeNvram,
		...snapshotMethods,
		...createSafetySnapshot(virsh, domains),
		...createBackupSnapshot(virsh, domains, {
			readHead: (pool, volume) =>
				headOf(
					{ readVolume: storage.readVolume },
					pool,
					volume,
					LAYER_HEAD_BYTES,
				),
		}),
		...statsMethods,
		...consoleMethods,
		...guestMethods,
		convertImage: createConvertImage(),

		definitions: (name) => readKeptDefinitions(virsh, name),

		async volumeHolders(pool, volume) {
			return holdersIn(await holdingsOf(api), pool, volume);
		},

		firmwareHolders: (who) => firmwareHoldersOf(api, who),

		async flushPool(pool, opts) {
			if (!isVmDiskPool(pool))
				throw new NeoError("INVALID", "Only the machine storage is flushed");
			await flushFileSystem(vmPoolDir(pool), opts.waitMs, { exec });
		},

		diskFacts: (name, target) => diskFactsOf(virsh, name, target),
	};
	return api;
}
