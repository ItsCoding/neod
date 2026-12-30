import {
	type BootDevice,
	type Keymap,
	NeoError,
	type VideoModel,
} from "@neo/shared";
import { XMLParser } from "fast-xml-parser";
import { escapeXml } from "./escape.js";
import { firmwarePaths } from "./firmware.js";

/** A small mutable XML tree: enough to edit libvirt's `dumpxml` output and write it back. */
export interface El {
	name: string;
	attrs: Record<string, string>;
	children: (El | string)[];
}

const parser = new XMLParser({
	preserveOrder: true,
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	parseAttributeValue: false,
	parseTagValue: false,
	trimValues: true,
});

function toTree(nodes: unknown[]): (El | string)[] {
	const out: (El | string)[] = [];
	for (const node of nodes) {
		const record = node as Record<string, unknown>;
		const name = Object.keys(record).find((k) => k !== ":@");
		if (name === undefined) continue;
		if (name === "#text") {
			out.push(String(record["#text"]));
			continue;
		}
		const attrs: Record<string, string> = {};
		for (const [k, v] of Object.entries(
			(record[":@"] ?? {}) as Record<string, unknown>,
		))
			attrs[k.replace(/^@_/, "")] = String(v);
		out.push({
			name,
			attrs,
			children: toTree((record[name] as unknown[]) ?? []),
		});
	}
	return out;
}

/** The `rootName` element of a libvirt document (a definition: `domain`; a snapshot: `domainsnapshot`). */
export function parseXml(xml: string, rootName = "domain"): El {
	let tree: (El | string)[];
	try {
		tree = toTree(parser.parse(xml) as unknown[]);
	} catch {
		throw new NeoError("INTERNAL", "libvirt returned XML that cannot be read");
	}
	const root = tree.find(
		(n): n is El => typeof n !== "string" && n.name === rootName,
	);
	if (!root)
		throw new NeoError(
			"INTERNAL",
			`libvirt returned XML without a ${rootName}`,
		);
	return root;
}

function write(el: El, depth: number): string {
	const pad = "  ".repeat(depth);
	const attrs = Object.entries(el.attrs)
		.map(([k, v]) => ` ${k}='${escapeXml(v)}'`)
		.join("");
	if (el.children.length === 0) return `${pad}<${el.name}${attrs}/>`;
	if (el.children.every((c) => typeof c === "string"))
		return `${pad}<${el.name}${attrs}>${escapeXml(el.children.join(""))}</${el.name}>`;
	const inner = el.children
		.map((c) =>
			typeof c === "string" ? `${pad}  ${escapeXml(c)}` : write(c, depth + 1),
		)
		.join("\n");
	return `${pad}<${el.name}${attrs}>\n${inner}\n${pad}</${el.name}>`;
}

const kids = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);
const kid = (el: El, name: string): El | undefined => kids(el, name)[0];
function ensure(el: El, name: string): El {
	let found = kid(el, name);
	if (!found) {
		found = { name, attrs: {}, children: [] };
		el.children.push(found);
	}
	return found;
}
const drop = (el: El, name: string) => {
	el.children = el.children.filter(
		(c) => typeof c === "string" || c.name !== name,
	);
};
const setText = (el: El, text: string) => {
	el.children = [text];
};

export interface EditableDomain {
	/** Rewrites the boot order: `<boot order>` on the first disk, CD drive and network adapter, nothing else. */
	setBootOrder(order: BootDevice[]): void;
	setKeymap(keymap: Keymap): void;
	setVideo(video: VideoModel): void;
	/** Switches the UEFI code and NVRAM template between the non-secure and the Secure Boot (x86_64) files (L3). */
	setLoader(arch: "x86_64" | "aarch64", secureBoot: boolean): void;
	/**
	 * Sets or clears the one-shot flag `<neo:resetNvram>` in the neo metadata: the next start passes `--reset-nvram`
	 * (after a Secure Boot switch the old variables do not fit the new firmware).
	 */
	setResetNvram(on: boolean): void;
	/**
	 * Writes the disks that name a pool volume (`type='volume'`) as plain files in the pool's directory. libvirt
	 * refuses to revert an external snapshot of a disk that is not a file (spike gotcha, found by the 2b.3 real test).
	 * `cdroms`: the CD drives too.
	 */
	setDiskFiles(dirs: Record<string, string>, opts?: { cdroms?: boolean }): void;
	/**
	 * Adds or removes the `qemu-vdagent` channel with `<clipboard copypaste='yes'/>`: the clipboard the console shares
	 * with the guest (spice-vdagent there). Removing it also removes the address libvirt gave it.
	 */
	setClipboard(on: boolean): void;
	/** Memory the guest frees goes back to the host (`freePageReporting`); whether it may is `freed-memory.ts`' to say. */
	setFreePageReporting(): void;
	/** Points the adapter with this MAC at a bridge or at libvirt's NAT network. */
	setNic(
		mac: string,
		source: { kind: "bridge"; bridge: string } | { kind: "nat" },
	): void;
	/** Restore (4.3c): the machine's name and UUID. */
	setIdentity(identity: { name: string; uuid: string }): void;
	/** Restore as a new machine: every adapter gets the next address from `next` (a clone must not share MACs). */
	renewMacs(next: () => string): void;
	/**
	 * Restore: the disk with this guest device name is a plain file at this path (the old chain, if any, is dropped).
	 * `format` is the format of the restored file (a running backup is always qcow2, whatever the disk was declared as).
	 */
	setDiskFile(target: string, file: string, format?: "qcow2" | "raw"): void;
	/** Restore as a new machine: disks the backup left out are not part of it. */
	dropDisks(targets: string[]): void;
	/**
	 * Moving a machine to another box: the CD drives stay, with nothing in them (the image library of the other box is not this one's).
	 * `which` takes only the files out whose names it says yes to.
	 */
	ejectCdroms(which?: (file: string) => boolean): void;
	/** Restore: the NVRAM file of the machine (the template attributes stay). */
	setNvramPath(path: string): void;
	/**
	 * Restore as a new machine: the NVRAM template becomes the stock one for the firmware (the machine's own NVRAM file
	 * comes from the backup, and a template path out of an old definition may be anywhere).
	 */
	useStandardNvramTemplate(): void;
}

function editable(domain: El): EditableDomain {
	const devices = (): El => ensure(domain, "devices");
	return {
		setBootOrder(order) {
			const dev = devices();
			const disks = kids(dev, "disk");
			const targets: Record<BootDevice, El | undefined> = {
				disk: disks.find((d) => (d.attrs.device ?? "disk") === "disk"),
				cdrom: disks.find((d) => d.attrs.device === "cdrom"),
				network: kid(dev, "interface"),
			};
			for (const el of [...disks, ...kids(dev, "interface")]) drop(el, "boot");
			const os = kid(domain, "os");
			if (os) drop(os, "boot");
			order.forEach((device, i) => {
				targets[device]?.children.push({
					name: "boot",
					attrs: { order: String(i + 1) },
					children: [],
				});
			});
		},

		setKeymap(keymap) {
			const graphics = kids(devices(), "graphics").find(
				(g) => g.attrs.type === "vnc",
			);
			if (!graphics)
				throw new NeoError("INVALID", "This machine has no VNC display");
			graphics.attrs.keymap = keymap;
		},

		setVideo(video) {
			const model = ensure(ensure(devices(), "video"), "model");
			model.attrs.type = video;
		},

		setLoader(arch, secureBoot) {
			const paths = firmwarePaths(arch, secureBoot);
			const os = ensure(domain, "os");
			const loader = ensure(os, "loader");
			setText(loader, paths.loader);
			loader.attrs.readonly = "yes";
			loader.attrs.type = "pflash";
			loader.attrs.format = "raw";
			if (paths.secure) loader.attrs.secure = "yes";
			else delete loader.attrs.secure;
			const nvram = kid(os, "nvram");
			if (nvram) {
				nvram.attrs.template = paths.vars;
				nvram.attrs.templateFormat = "qcow2";
				nvram.attrs.format = "qcow2";
			}
			const features = ensure(domain, "features");
			if (paths.secure) {
				const smm = ensure(features, "smm");
				smm.attrs.state = "on";
			} else {
				drop(features, "smm");
			}
		},

		setResetNvram(on) {
			const metadata = kid(domain, "metadata");
			const machine = metadata ? kid(metadata, "neo:machine") : undefined;
			if (!machine)
				throw new NeoError(
					"INVALID",
					"This machine was not made by neod and cannot be changed this way",
				);
			drop(machine, "neo:resetNvram");
			if (on)
				machine.children.push({
					name: "neo:resetNvram",
					attrs: {},
					children: ["1"],
				});
		},

		setDiskFiles(dirs, opts) {
			for (const disk of kids(devices(), "disk")) {
				if (
					disk.attrs.type !== "volume" ||
					((disk.attrs.device ?? "disk") !== "disk" && !opts?.cdroms)
				)
					continue;
				const source = kid(disk, "source");
				const dir = dirs[source?.attrs.pool ?? ""];
				const volume = source?.attrs.volume;
				if (!source || dir === undefined || !volume || volume.includes("/"))
					continue;
				disk.attrs.type = "file";
				source.attrs = { file: `${dir}/${volume}` };
			}
		},

		setClipboard(on) {
			const dev = devices();
			const has = kids(dev, "channel").some(
				(c) => c.attrs.type === "qemu-vdagent",
			);
			if (!on) {
				dev.children = dev.children.filter(
					(c) =>
						typeof c === "string" ||
						c.name !== "channel" ||
						c.attrs.type !== "qemu-vdagent",
				);
				return;
			}
			if (has) return;
			const channel: El = {
				name: "channel",
				attrs: { type: "qemu-vdagent" },
				children: [
					{
						name: "source",
						attrs: {},
						children: [
							{ name: "clipboard", attrs: { copypaste: "yes" }, children: [] },
						],
					},
					{
						name: "target",
						attrs: { type: "virtio", name: "com.redhat.spice.0" },
						children: [],
					},
				],
			};
			// Before the display, as the builder writes it; at the end when there is none.
			const graphics = kid(dev, "graphics");
			if (graphics)
				dev.children.splice(dev.children.indexOf(graphics), 0, channel);
			else dev.children.push(channel);
		},

		setFreePageReporting() {
			for (const balloon of kids(devices(), "memballoon"))
				balloon.attrs.freePageReporting = "on";
		},

		setNic(mac, source) {
			const nic = kids(devices(), "interface").find(
				(i) =>
					kid(i, "mac")?.attrs.address?.toLowerCase() === mac.toLowerCase(),
			);
			if (!nic)
				throw new NeoError(
					"NOT_FOUND",
					"This machine has no such network adapter",
				);
			drop(nic, "source");
			// The tap device name belongs to the running instance only.
			drop(nic, "target");
			nic.attrs.type = source.kind === "bridge" ? "bridge" : "network";
			const el: El = {
				name: "source",
				attrs:
					source.kind === "bridge"
						? { bridge: source.bridge }
						: { network: "default" },
				children: [],
			};
			const macEl = kid(nic, "mac");
			const at = macEl ? nic.children.indexOf(macEl) + 1 : 0;
			nic.children.splice(at, 0, el);
		},

		setIdentity({ name, uuid }) {
			setText(ensure(domain, "name"), name);
			setText(ensure(domain, "uuid"), uuid);
		},

		renewMacs(next) {
			for (const nic of kids(devices(), "interface")) {
				const mac = kid(nic, "mac");
				if (mac) mac.attrs.address = next();
			}
		},

		setDiskFile(target, file, format) {
			const disk = kids(devices(), "disk").find(
				(d) => kid(d, "target")?.attrs.dev === target,
			);
			if (!disk)
				throw new NeoError("NOT_FOUND", `The definition has no disk ${target}`);
			disk.attrs.type = "file";
			if (format) ensure(disk, "driver").attrs.type = format;
			const source = ensure(disk, "source");
			source.attrs = { file };
			source.children = [];
			// An explicit empty `<backingStore/>` tells libvirt the image has no backing chain; without the element it probes
			// the image header and follows a backing file or data file the header names (a restored image is not trusted).
			drop(disk, "backingStore");
			disk.children.splice(disk.children.indexOf(source) + 1, 0, {
				name: "backingStore",
				attrs: {},
				children: [],
			});
		},

		ejectCdroms(which = () => true) {
			const inside = (disk: El): string => {
				const { file, volume } = kid(disk, "source")?.attrs ?? {};
				return volume ?? file?.split("/").pop() ?? "";
			};
			for (const disk of kids(devices(), "disk"))
				if (disk.attrs.device === "cdrom" && which(inside(disk))) {
					drop(disk, "source");
					drop(disk, "backingStore");
				}
		},

		dropDisks(targets) {
			const dev = devices();
			dev.children = dev.children.filter(
				(c) =>
					typeof c === "string" ||
					c.name !== "disk" ||
					!targets.includes(kid(c, "target")?.attrs.dev ?? ""),
			);
		},

		setNvramPath(path) {
			const nvram = kid(ensure(domain, "os"), "nvram");
			if (!nvram)
				throw new NeoError("INVALID", "This definition has no NVRAM file");
			setText(nvram, path);
		},

		useStandardNvramTemplate() {
			const os = kid(domain, "os");
			const nvram = os ? kid(os, "nvram") : undefined;
			if (!os || !nvram) return;
			const arch = kid(os, "type")?.attrs.arch;
			if (arch !== "x86_64" && arch !== "aarch64") return;
			const loader = kid(os, "loader");
			const secure = loader?.attrs.secure === "yes";
			// Not firmwarePaths(): it refuses a Secure Boot aarch64 definition, and that is the audit's job.
			nvram.attrs.template = firmwarePaths(
				arch,
				secure && arch === "x86_64",
			).vars;
			// the stock templates are qcow2, whatever the one before was
			if (nvram.attrs.templateFormat !== undefined)
				nvram.attrs.templateFormat = "qcow2";
		},
	};
}

/** Parses libvirt's XML, lets `edit` change it, and writes it back. Everything `edit` does not touch is kept. */
export function editDomain(
	xml: string,
	edit: (doc: EditableDomain) => void,
): string {
	const domain = parseXml(xml);
	edit(editable(domain));
	return `${write(domain, 0)}\n`;
}

/**
 * `stripBackingStore` for a definition nobody asked to change: an empty `<backingStore/>` stays. It says that the image has no backing
 * chain (a restore writes it), and without it libvirt would follow whatever file the image's header names.
 */
export function stripBackingChains(xml: string): string {
	const domain = parseXml(xml);
	for (const devices of kids(domain, "devices"))
		for (const disk of kids(devices, "disk"))
			if (kids(disk, "backingStore").some((b) => b.children.length > 0))
				drop(disk, "backingStore");
	return `${write(domain, 0)}\n`;
}

/**
 * Removes every `<backingStore>` from the disks. An overlay made on a running domain leaves chains in the persistent
 * XML; defining them again fails at start with a write-lock error (spike section 3).
 */
export function stripBackingStore(xml: string): string {
	const domain = parseXml(xml);
	for (const devices of kids(domain, "devices"))
		for (const disk of kids(devices, "disk")) drop(disk, "backingStore");
	return `${write(domain, 0)}\n`;
}
