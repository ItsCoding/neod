import { DiskTarget, isVmDiskPool, NeoError } from "@neo/shared";
import type { DiskFacts, KeptDefinition } from "../ports.js";
import { listDomainRows } from "./domains.js";
import { readKeptDefinitions } from "./holdings.js";
import { poolDir } from "./parse.js";
import type { Virsh } from "./virsh.js";
import { type El, parseXml } from "./xml/edit.js";

// What a move of one disk is decided by (`VmDriver.diskFacts`): the disk as the definition for the next start has it, and every other
// machine whose definitions name the same file. The path is libvirt's word; nothing a caller sends becomes one.

const kids = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);

/** The path a `<source>` names; a volume of a pool of machine disks by the pool's folder. "" for anything that is no path. */
function pathOf(source: El | undefined): string {
	const { file, dev, dir, pool, volume } = source?.attrs ?? {};
	if (file ?? dev ?? dir) return file ?? dev ?? dir ?? "";
	return pool && volume && (pool === "neo-iso" || isVmDiskPool(pool))
		? `${poolDir(pool)}/${volume}`
		: "";
}

/** Every `<source>` below: disks, their backing files, the overlays and memory files of snapshots. */
function sourcesIn(el: El): El[] {
	return el.children.flatMap((child) =>
		typeof child === "string"
			? []
			: [...(child.name === "source" ? [child] : []), ...sourcesIn(child)],
	);
}

/** Folders of the pools somebody else made, asked once each; "" for a pool that is not there or has none. */
function foreignPools(virsh: Virsh): (pool: string) => Promise<string> {
	const known = new Map<string, Promise<string>>();
	const ask = async (pool: string): Promise<string> => {
		try {
			const dump = parseXml(
				await virsh.run(["pool-dumpxml", "--pool", pool]),
				"pool",
			);
			const [path] = kids(dump, "target").flatMap((t) => kids(t, "path"));
			const text = path?.children[0];
			return typeof text === "string" ? text.trim().replace(/\/+$/, "") : "";
		} catch (error) {
			if (notFound(error)) return "";
			throw error;
		}
	};
	return (pool) => {
		const asked = known.get(pool) ?? ask(pool);
		known.set(pool, asked);
		return asked;
	};
}

const diskOf = (domain: El, target: string): El | undefined =>
	kids(domain, "devices")
		.flatMap((devices) => kids(devices, "disk"))
		.find(
			(d) =>
				(d.attrs.device ?? "disk") === "disk" &&
				kids(d, "target")[0]?.attrs.dev === target,
		);

const rootOf = (def: KeptDefinition): El =>
	parseXml(def.xml, def.kind === "snapshot" ? "domainsnapshot" : "domain");

const NO_DISK: El = { name: "disk", attrs: {}, children: [] };

const notFound = (error: unknown): boolean =>
	error instanceof NeoError && error.code === "NOT_FOUND";

export async function diskFactsOf(
	virsh: Virsh,
	name: string,
	target: string,
): Promise<DiskFacts> {
	if (!DiskTarget.safeParse(target).success)
		throw new NeoError("INVALID", "Invalid disk name");
	const defs = await readKeptDefinitions(virsh, name);
	const domain = parseXml(defs.find((d) => d.kind === "persistent")?.xml ?? "");
	const uuid = kids(domain, "uuid")[0]?.children[0];
	const disk = diskOf(domain, target);
	if (!disk) throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
	const [source] = kids(disk, "source");
	const path = pathOf(source);
	const live = defs.find((d) => d.kind === "live");
	const others: string[] = [];
	const folderOf = foreignPools(virsh);
	const names = async (source: El): Promise<boolean> => {
		const { pool, volume } = source.attrs;
		if (pathOf(source) || !pool || !volume) return pathOf(source) === path;
		const folder = await folderOf(pool);
		return folder !== "" && `${folder}/${volume}` === path;
	};
	// a machine that cannot be read stops the answer: it may be the one that has the file
	if (path)
		for (const row of await listDomainRows(virsh)) {
			if (row.uuid === uuid) continue;
			const theirs = await readKeptDefinitions(virsh, row.name).catch(
				(error: unknown) => {
					if (notFound(error)) return [];
					throw error;
				},
			);
			for (const source of theirs.flatMap((def) => sourcesIn(rootOf(def))))
				if (await names(source)) {
					others.push(row.name);
					break;
				}
		}
	return {
		uuid: typeof uuid === "string" ? uuid.trim() : "",
		running: defs.some((d) => d.kind === "live"),
		path,
		livePath: live
			? pathOf(kids(diskOf(rootOf(live), target) ?? NO_DISK, "source")[0])
			: null,
		// libvirt takes `<encryption>` beside the source too
		sourceParts: [
			...(source?.children ?? []),
			...kids(disk, "encryption"),
		].flatMap((c) => (typeof c === "string" ? [] : [c.name])),
		type: disk.attrs.type ?? "file",
		format: kids(disk, "driver")[0]?.attrs.type ?? "",
		readonly: kids(disk, "readonly").length > 0,
		shareable: kids(disk, "shareable").length > 0,
		savedState: defs.some((d) => d.kind === "managed-save"),
		snapshots: defs.filter((d) => d.kind === "snapshot").length,
		others,
	};
}
