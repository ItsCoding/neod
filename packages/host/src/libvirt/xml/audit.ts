import {
	DiskTarget,
	DomainName,
	IsoName,
	isNasPool,
	MacAddress,
	NeoError,
	vmFileAt,
} from "@neo/shared";
import { NEO_XMLNS, POOL_DIRS } from "../parse.js";
import { type El, parseXml } from "./edit.js";
import { FIRMWARE, NVRAM_DIR } from "./firmware.js";

// The domain XML of a backup comes from a share that other machines and accounts may be able to write, and libvirt
// defines whatever it is given with neo's (root) connection. A restore as a new machine therefore accepts only a
// definition that is made of the things neo itself writes (and libvirt adds on its own), nothing more: every element
// and attribute below is on a list, and the disks, the firmware files and the network are checked against what the
// restore is going to create.

type Attrs = Record<string, RegExp> | "any";
interface Rule {
	attrs?: Attrs;
	kids?: Record<string, Rule> | "any";
	/**
	 * A subtree of simple, libvirt-written settings (a CPU model, a timer, a Hyper-V flag): element and attribute names
	 * are plain words and every value is a short word, number or list of them. No namespace, no `xmlns`, no path, no
	 * markup can be in it; the same rule applies to every element below.
	 */
	plain?: true;
	/** The element's text (none allowed when left out). */
	text?: RegExp | "any";
	/** Checks only this element cannot do through the lists. */
	extra?: (el: El, report: (message: string) => void) => void;
}

export interface RestoreExpectation {
	name: string;
	uuid: string;
	/** Each disk the restore creates: its guest device name and the file it will be. */
	disks: Record<string, string>;
	/** The NVRAM file of the machine, or null for a BIOS machine (which has no loader and no NVRAM). */
	nvram: string | null;
	/** The bridges a network adapter may be on; `br0` when left out (restores). The agent passes the bridges its own box has. */
	bridges?: readonly string[];
}

const PLAIN: Rule = { plain: true };
const PLAIN_NAME = /^[A-Za-z][\w-]*$/;
const PLAIN_VALUE = /^[\w.,:+ -]{0,128}$/;
const LEAF: Rule = PLAIN;
const ADDRESS: Rule = LEAF;
const ALIAS: Rule = LEAF;
/** Only for the neo metadata, which has its own check. */
const FREE: Rule = { attrs: "any", kids: "any", text: "any" };
/** Attributes of the given names, each with a plain value. */
const plainAttrs = (...names: string[]): Record<string, RegExp> =>
	Object.fromEntries(names.map((n) => [n, PLAIN_VALUE]));
/** The children libvirt and neo write in `<features>`, each a plain subtree. */
const FEATURES = [
	"acpi",
	"apic",
	"gic",
	"hyperv",
	"smm",
	"pae",
	"vmport",
	"kvm",
	"pmu",
	"ioapic",
	"hap",
	"privnet",
	"viridian",
	"vmcoreinfo",
	"ps2",
	"msrs",
];
const plainKids = (...names: string[]): Record<string, Rule> =>
	Object.fromEntries(names.map((n) => [n, PLAIN]));
const NUMBER = /^\d+$/;
const YES_NO = /^(yes|no)$/;

const LOADERS: string[] = [
	FIRMWARE.x86_64.code,
	FIRMWARE.x86_64.codeSecure,
	FIRMWARE.aarch64.code,
];
const EMULATOR = /^\/usr\/(?:bin|libexec)\/qemu(?:-system-[a-z0-9_]+|-kvm)?$/;
const DRIVE = /^(?:vd|sd|hd|nvme)[a-z0-9]{1,4}$/;
const OWN_BRIDGE = "br0";
/** What a bridge may be called (the pattern of the hardware spec); which ones are allowed is the expectation's list. */
const BRIDGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/;

const mib: Record<string, number> = {
	b: 1 / 1048576,
	bytes: 1 / 1048576,
	KB: 1000 / 1048576,
	k: 1 / 1024,
	KiB: 1 / 1024,
	MB: 1_000_000 / 1048576,
	M: 1,
	MiB: 1,
	GB: 1_000_000_000 / 1048576,
	G: 1024,
	GiB: 1024,
	TB: 1_000_000_000_000 / 1048576,
	T: 1024 * 1024,
	TiB: 1024 * 1024,
};

const kidsOf = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);
const textOf = (el: El): string =>
	el.children.filter((c): c is string => typeof c === "string").join("");

const ownSeclabel: Rule = {
	attrs: {
		model: /^(?:dac|apparmor|selinux)$/,
		relabel: /^no$/,
	},
};

function diskRule(expect: RestoreExpectation, seen: Set<string>): Rule {
	return {
		attrs: {
			type: /^(?:file|volume)$/,
			device: /^(?:disk|cdrom)$/,
			snapshot: /^(?:no|external|internal)$/,
		},
		kids: {
			driver: LEAF,
			source: {
				attrs: {
					file: /^\/.+/,
					pool: /^.+$/,
					volume: /^.+$/,
					startupPolicy: /^(?:mandatory|requisite|optional)$/,
				},
				// Only "do not relabel": a seclabel here may not widen anything.
				kids: { seclabel: ownSeclabel },
			},
			target: {
				attrs: {
					dev: DRIVE,
					bus: /^(?:virtio|sata|scsi|usb|ide)$/,
				},
			},
			// Only the empty one: it tells libvirt the image has no backing chain (nothing it names is opened).
			backingStore: {},
			boot: { attrs: { order: NUMBER } },
			readonly: {},
			address: ADDRESS,
			alias: ALIAS,
			serial: { text: "any" },
			iotune: PLAIN,
		},
		extra(disk, report) {
			const target = kidsOf(disk, "target")[0]?.attrs.dev ?? "";
			const source = kidsOf(disk, "source")[0];
			const device = disk.attrs.device ?? "disk";
			if (seen.has(target)) report(`the drive ${target} is defined twice`);
			seen.add(target);
			if (device === "disk") {
				const file = expect.disks[target];
				if (file === undefined || !DiskTarget.safeParse(target).success) {
					report(`the disk ${target} is not one of the backup's disks`);
					return;
				}
				// Only the two formats whose files name no other file by themselves (a qcow2 header is looked at by the agent): a
				// declared `vmdk` makes libvirt and QEMU open the extents the descriptor file names.
				const drivers = kidsOf(disk, "driver");
				if (
					drivers.length !== 1 ||
					!/^(?:qcow2|raw)$/.test(drivers[0]?.attrs.type ?? "")
				)
					report(`the disk ${target} is not a qcow2 or raw image`);
				if (
					disk.attrs.type !== "file" ||
					!source ||
					source.attrs.file !== file ||
					Object.keys(source.attrs).length !== 1 ||
					source.children.length > 0
				)
					report(`the disk ${target} is not the file the restore creates`);
				return;
			}
			// A CD drive: empty, or an image of the ISO library or of a NAS folder. It is read as `raw` (neo writes that):
			// a declared `qcow2` or `vmdk` makes libvirt and QEMU follow the backing file or extents the image's header
			// names, and the file is the share's to choose. The restore does not rewrite CD drives, so the audit holds.
			// An empty drive too: a later insert of a library image (`change-media --update`) keeps the drive's driver.
			// (A missing type would let libvirt probe the header, so every CD drive must say `raw`.)
			if (kidsOf(disk, "driver").some((d) => d.attrs.type !== "raw"))
				report(`the CD drive ${target} is not read as a raw image`);
			if (!kidsOf(disk, "driver").length)
				report(`the CD drive ${target} does not say it is a raw image`);
			if (!source) return;
			if (disk.attrs.type === "file") {
				const file = source.attrs.file ?? "";
				const dir = `${POOL_DIRS["neo-iso"]}/`;
				if (
					!file.startsWith(dir) ||
					!IsoName.safeParse(file.slice(dir.length)).success ||
					Object.keys(source.attrs).length !== 1
				)
					report(`the CD drive ${target} names a file outside the ISO library`);
			} else if (
				!isNasPool(source.attrs.pool ?? "") ||
				!IsoName.safeParse(source.attrs.volume ?? "").success ||
				source.attrs.file !== undefined
			) {
				report(`the CD drive ${target} names an image outside the libraries`);
			}
		},
	};
}

function interfaceRule(expect: RestoreExpectation): Rule {
	return {
		attrs: { type: /^(?:bridge|network)$/ },
		kids: {
			mac: { attrs: { address: /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i } },
			source: { attrs: { bridge: BRIDGE_NAME, network: /^default$/ } },
			model: { attrs: { type: /^[a-z0-9]+$/ } },
			boot: { attrs: { order: NUMBER } },
			address: ADDRESS,
			alias: ALIAS,
			driver: LEAF,
			link: LEAF,
		},
		extra(nic, report) {
			const source = kidsOf(nic, "source")[0];
			const bridges = expect.bridges ?? [OWN_BRIDGE];
			if (
				nic.attrs.type === "bridge" &&
				!bridges.includes(source?.attrs.bridge ?? "")
			)
				report("a network adapter is not on a bridge of this box");
			if (nic.attrs.type === "network" && source?.attrs.network !== "default")
				report("a network adapter is not on the default network");
			const mac = kidsOf(nic, "mac")[0]?.attrs.address ?? "";
			if (!MacAddress.safeParse(mac).success)
				report("a network adapter has no valid MAC address");
		},
	};
}

const channelRule: Rule = {
	attrs: { type: /^(?:unix|qemu-vdagent)$/ },
	kids: {
		target: {
			attrs: { type: /^virtio$/, name: /^[A-Za-z0-9._-]+$/, state: /^\w+$/ },
		},
		// The host side of the clipboard channel; a `path` or another kind of source is not on the list.
		source: {
			kids: { clipboard: LEAF, mouse: LEAF },
		},
		address: ADDRESS,
		alias: ALIAS,
	},
	extra(channel, report) {
		if (channel.attrs.type === "unix" && kidsOf(channel, "source").length > 0)
			report("a channel names a host socket");
	},
};

const consoleRule: Rule = {
	attrs: { type: /^pty$/ },
	kids: {
		target: LEAF,
		address: ADDRESS,
		alias: ALIAS,
	},
};

function devicesRule(expect: RestoreExpectation, seen: Set<string>): Rule {
	return {
		kids: {
			emulator: { text: EMULATOR },
			disk: diskRule(expect, seen),
			controller: {
				attrs: {
					type: /^(?:pci|sata|usb|virtio-serial|scsi|ide|fdc)$/,
					index: NUMBER,
					model: /^[A-Za-z0-9._-]+$/,
					ports: NUMBER,
					vectors: NUMBER,
				},
				kids: {
					address: ADDRESS,
					alias: ALIAS,
					model: LEAF,
					target: LEAF,
					driver: LEAF,
					master: LEAF,
				},
			},
			interface: interfaceRule(expect),
			channel: channelRule,
			graphics: {
				attrs: {
					type: /^vnc$/,
					keymap: /^[a-z-]+$/,
					autoport: YES_NO,
					port: /^-?\d+$/,
				},
				// A socket (libvirt's own) or none; an address or a socket path is not on the list.
				kids: { listen: { attrs: { type: /^(?:socket|none)$/ } } },
			},
			video: {
				kids: {
					model: PLAIN,
					address: ADDRESS,
					alias: ALIAS,
				},
			},
			memballoon: {
				attrs: {
					model: /^(?:virtio|none)$/,
					autodeflate: /^(?:on|off)$/,
					freePageReporting: /^(?:on|off)$/,
				},
				kids: { stats: LEAF, address: ADDRESS, alias: ALIAS },
			},
			rng: {
				attrs: { model: /^virtio/ },
				kids: {
					backend: {
						attrs: { model: /^random$/ },
						text: /^\/dev\/u?random$/,
					},
					rate: LEAF,
					address: ADDRESS,
					alias: ALIAS,
				},
			},
			input: {
				attrs: {
					type: /^(?:tablet|mouse|keyboard)$/,
					bus: /^(?:usb|ps2|virtio)$/,
				},
				kids: { address: ADDRESS, alias: ALIAS },
			},
			tpm: {
				attrs: { model: /^tpm-(?:crb|tis)$/ },
				kids: {
					backend: {
						attrs: {
							type: /^emulator$/,
							version: /^2\.0$/,
							persistent_state: YES_NO,
						},
						kids: { active_pcr_banks: PLAIN },
					},
					address: ADDRESS,
					alias: ALIAS,
				},
			},
			serial: consoleRule,
			console: consoleRule,
			audio: { attrs: { id: NUMBER, type: /^none$/ } },
			watchdog: {
				attrs: {
					model: /^[a-z0-9]+$/,
					action: /^(?:reset|shutdown|poweroff|pause|none|inject-nmi)$/,
				},
				kids: { address: ADDRESS, alias: ALIAS },
			},
		},
	};
}

function osRule(expect: RestoreExpectation): Rule {
	const vars = [
		FIRMWARE.x86_64.vars,
		FIRMWARE.x86_64.varsSecure,
		FIRMWARE.aarch64.vars,
	];
	return {
		kids: {
			type: {
				attrs: {
					arch: /^(?:x86_64|aarch64)$/,
					machine: /^[A-Za-z0-9._-]+$/,
				},
				text: /^hvm$/,
			},
			loader: {
				attrs: {
					readonly: YES_NO,
					secure: YES_NO,
					type: /^pflash$/,
					format: /^(?:raw|qcow2)$/,
				},
				text: new RegExp(`^(?:${LOADERS.map(escapeRe).join("|")})$`),
			},
			nvram: {
				attrs: {
					template: new RegExp(`^(?:${vars.map(escapeRe).join("|")})$`),
					templateFormat: /^(?:raw|qcow2)$/,
					format: /^(?:raw|qcow2)$/,
				},
				text: "any",
				extra(nvram, report) {
					if (expect.nvram === null || textOf(nvram) !== expect.nvram)
						report("the NVRAM file is not the one the restore creates");
				},
			},
			boot: { attrs: { dev: /^(?:hd|cdrom|network|fd)$/ } },
			bootmenu: { attrs: { enable: YES_NO, timeout: NUMBER } },
		},
		extra(os, report) {
			const uefi = expect.nvram !== null;
			if (uefi !== (kidsOf(os, "nvram").length === 1))
				report("the NVRAM entry does not fit the machine's firmware");
			if (uefi !== (kidsOf(os, "loader").length === 1))
				report("the firmware loader does not fit the machine's firmware");
		},
	};
}

const escapeRe = (s: string): string =>
	s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function domainRule(expect: RestoreExpectation, seen: Set<string>): Rule {
	return {
		attrs: { type: /^(?:kvm|qemu)$/ },
		kids: {
			name: { text: "any" },
			uuid: { text: "any" },
			title: { text: "any" },
			description: { text: "any" },
			metadata: {
				kids: "any",
				extra(metadata, report) {
					for (const c of metadata.children) {
						if (typeof c === "string") continue;
						if (c.name !== "neo:machine") {
							report(`<${c.name}> is not allowed in the metadata`);
							continue;
						}
						const keys = Object.keys(c.attrs);
						if (keys.length !== 1 || c.attrs["xmlns:neo"] !== NEO_XMLNS)
							report("the neod metadata has other attributes");
						const walk = (el: El) => {
							for (const k of el.children) {
								if (typeof k === "string") continue;
								if (!k.name.startsWith("neo:") || Object.keys(k.attrs).length)
									report(`<${k.name}> is not allowed in the neod metadata`);
								else walk(k);
							}
						};
						walk(c);
					}
				},
			},
			memory: memoryRule,
			currentMemory: memoryRule,
			vcpu: {
				attrs: { placement: /^(?:static|auto)$/, current: NUMBER },
				text: NUMBER,
				extra(vcpu, report) {
					const n = Number(textOf(vcpu));
					if (!(n >= 1 && n <= 64)) report("the CPU count is not 1 to 64");
				},
			},
			os: osRule(expect),
			features: { kids: plainKids(...FEATURES) },
			cpu: {
				attrs: plainAttrs("mode", "match", "check", "migratable"),
				kids: plainKids(
					"model",
					"vendor",
					"topology",
					"feature",
					"cache",
					"maxphysaddr",
					"numa",
				),
			},
			clock: {
				attrs: plainAttrs("offset", "basis", "adjustment", "timezone"),
				kids: plainKids("timer"),
			},
			on_poweroff: { text: /^\w+$/ },
			on_reboot: { text: /^\w+$/ },
			on_crash: { text: /^\w+$/ },
			pm: { kids: plainKids("suspend-to-mem", "suspend-to-disk") },
			devices: devicesRule(expect, seen),
			// libvirt's own: a dynamic label, no label of its own choosing.
			seclabel: {
				attrs: {
					type: /^dynamic$/,
					model: /^(?:dac|apparmor|selinux)$/,
					relabel: /^yes$/,
				},
			},
		},
	};
}

const memoryRule: Rule = {
	attrs: { unit: /^\w+$/, dumpCore: YES_NO },
	text: NUMBER,
	extra(el, report) {
		const unit = el.attrs.unit ?? "KiB";
		const factor = mib[unit];
		const value = Number(textOf(el));
		if (
			factor === undefined ||
			!(value * factor >= 64 && value * factor <= 1_048_576)
		)
			report(`<${el.name}> is not between 64 MiB and 1 TiB`);
	},
};

function check(el: El, rule: Rule, path: string, problems: string[]): void {
	const report = (message: string) => problems.push(message);
	// XML namespaces are how arbitrary QEMU arguments get in (`qemu:commandline`).
	const inMetadata = path.startsWith("domain/metadata");
	if (el.name.includes(":") && !inMetadata)
		report(`<${el.name}> is a namespaced element`);
	// A default namespace (`xmlns`, no colon) changes what every element below it means: only the metadata has any.
	for (const k of Object.keys(el.attrs))
		if (/^xmlns(?::|$)/.test(k) && !inMetadata)
			report(`${path} declares a namespace`);
	if (rule.plain) {
		if (!PLAIN_NAME.test(el.name))
			report(`${path} has a name that is not plain`);
		for (const [k, v] of Object.entries(el.attrs))
			if (!PLAIN_NAME.test(k) || !PLAIN_VALUE.test(v))
				report(`${path} has the attribute ${k} (${v.slice(0, 60)})`);
		const text = textOf(el).trim();
		if (text !== "" && !PLAIN_VALUE.test(text))
			report(`${path} has text that is not plain`);
		for (const child of el.children)
			if (typeof child !== "string")
				check(child, PLAIN, `${path}/${child.name}`, problems);
		return;
	}
	if (rule.attrs === undefined) {
		for (const k of Object.keys(el.attrs))
			report(`${path} has the attribute ${k}`);
	} else if (rule.attrs !== "any") {
		for (const [k, v] of Object.entries(el.attrs)) {
			const allowed = rule.attrs[k];
			if (!allowed || !allowed.test(v))
				report(`${path} has the attribute ${k} (${v.slice(0, 60)})`);
		}
	}
	if (rule.attrs === "any")
		for (const k of Object.keys(el.attrs))
			if (k.includes(":") && !path.startsWith("domain/metadata"))
				report(`${path} has the namespaced attribute ${k}`);
	const text = textOf(el).trim();
	if (text !== "" && rule.text !== "any") {
		if (!rule.text || !rule.text.test(text))
			report(`${path} has text that is not allowed`);
	}
	for (const child of el.children) {
		if (typeof child === "string") continue;
		if (rule.kids === "any") {
			check(child, FREE, `${path}/${child.name}`, problems);
			continue;
		}
		const sub = rule.kids?.[child.name];
		if (!sub) {
			report(`${path}/${child.name} is not allowed in a restored machine`);
			continue;
		}
		check(child, sub, `${path}/${child.name}`, problems);
	}
	rule.extra?.(el, report);
}

/** Elements that may appear once only (the repeatable ones are devices and the like). */
const ONCE = [
	"domain/name",
	"domain/uuid",
	"domain/memory",
	"domain/currentMemory",
	"domain/vcpu",
	"domain/os",
	"domain/devices",
	"domain/metadata",
	"domain/seclabel",
	"domain/os/loader",
	"domain/os/nvram",
	"domain/os/type",
	// The extra checks of a disk or adapter look at the first of these; a second one is not for them to ignore.
	"domain/devices/disk/source",
	"domain/devices/disk/target",
	"domain/devices/disk/backingStore",
	"domain/devices/interface/source",
	"domain/devices/interface/mac",
];

function countOnce(root: El, problems: string[]): void {
	const walk = (el: El, path: string) => {
		const counts = new Map<string, number>();
		for (const c of el.children) {
			if (typeof c === "string") continue;
			const p = `${path}/${c.name}`;
			counts.set(p, (counts.get(p) ?? 0) + 1);
			walk(c, p);
		}
		for (const [p, n] of counts)
			if (n > 1 && ONCE.includes(p)) problems.push(`${p} appears ${n} times`);
	};
	walk(root, "domain");
}

/**
 * The raw text of a definition, before anything parses it: no DOCTYPE, entity or processing instruction (the XML
 * declaration is fine). A reason, or null.
 */
export function rawXmlProblem(xml: string): string | null {
	return /<!(?:DOCTYPE|ENTITY)/i.test(xml) || /<\?(?!xml[\s?])/i.test(xml)
		? "the definition has a DOCTYPE or a processing instruction"
		: null;
}

/**
 * The reasons a definition that arrives on a box's agent (`vm.definexml`, `vm.safety.revert`) may not be defined: the same
 * allow-list as a restore (`auditRestoredDomain`), with an expectation built from the definition itself where it can only
 * hold neo's own places: each hard disk is a volume of the `neo-vms` pool, the NVRAM file (UEFI) is the one under libvirt's
 * NVRAM folder that carries the machine's name. Anything else (a disk path outside the pool, a `hostdev`, a `filesystem`,
 * `qemu:commandline`, another loader) is not on the list and is reported. Empty when the definition is made of allowed parts.
 */
export function auditAgentDomain(
	xml: string,
	/** The LAN bridges of this box (its capabilities): an adapter may be on one of these and on no other. */
	bridges: readonly string[] = [OWN_BRIDGE],
	/** The pools the hard disks may lie in: the system disk's, or (a box's own machine, looked at by itself) any of neod's. */
	pools: "system" | "any" = "system",
): string[] {
	const raw = rawXmlProblem(xml);
	if (raw) return [raw];
	let root: El;
	try {
		root = parseXml(xml);
	} catch (error) {
		if (error instanceof NeoError) return [error.message];
		throw error;
	}
	const name = kidsOf(root, "name").map(textOf)[0] ?? "";
	const uuid = kidsOf(root, "uuid").map(textOf)[0] ?? "";
	const disks: Record<string, string> = {};
	for (const devices of kidsOf(root, "devices"))
		for (const disk of kidsOf(devices, "disk")) {
			if ((disk.attrs.device ?? "disk") !== "disk") continue;
			const target = kidsOf(disk, "target")[0]?.attrs.dev ?? "";
			const file = kidsOf(disk, "source")[0]?.attrs.file ?? "";
			// What is not a volume of the pool is left out of the expectation, so the audit reports the disk.
			const at = vmFileAt(file);
			if (
				at &&
				(pools === "any" || at.pool === "neo-vms") &&
				IsoName.safeParse(at.volume).success
			)
				disks[target] = file;
		}
	let nvram: string | null = null;
	for (const el of kidsOf(root, "os"))
		for (const n of kidsOf(el, "nvram")) {
			const text = textOf(n).trim();
			if (
				text === `${NVRAM_DIR}/${name}_VARS.qcow2` ||
				text === `${NVRAM_DIR}/${name}_VARS.fd`
			)
				nvram = text;
		}
	const problems = auditRestoredDomain(xml, {
		name,
		uuid,
		disks,
		nvram,
		bridges,
	});
	if (!DomainName.safeParse(name).success)
		problems.push("the machine name is not allowed");
	return problems;
}

/**
 * The reasons a backup's machine definition may not be defined as it is, once the restore has made its changes to it
 * (name, UUID, disk files, NVRAM file); empty when it is made only of allowed parts.
 */
export function auditRestoredDomain(
	xml: string,
	expect: RestoreExpectation,
): string[] {
	const raw = rawXmlProblem(xml);
	if (raw) return [raw];
	let root: El;
	try {
		root = parseXml(xml);
	} catch (error) {
		if (error instanceof NeoError) return [error.message];
		throw error;
	}
	const problems: string[] = [];
	const seen = new Set<string>();
	check(root, domainRule(expect, seen), "domain", problems);
	countOnce(root, problems);
	if (kidsOf(root, "name").map(textOf)[0] !== expect.name)
		problems.push("the machine name is not the new name");
	if (kidsOf(root, "uuid").map(textOf)[0] !== expect.uuid)
		problems.push("the machine UUID is not the new UUID");
	for (const target of Object.keys(expect.disks))
		if (!seen.has(target))
			problems.push(`the disk ${target} of the backup is missing`);
	return [...new Set(problems)];
}
