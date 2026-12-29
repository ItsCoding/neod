import { EventEmitter } from "node:events";
import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type ImageFiles,
	type ImagePlaces,
	imageFiles,
} from "../libvirt/plain-image.js";
import { buildDomainXml } from "../libvirt/xml/build.js";
import { BASE_SPEC } from "../libvirt/xml/golden-specs.js";
import type { HostExec, SpawnStream, VmEvent } from "../ports.js";
import { createRealVm, guestHasKvm } from "./libvirt.js";

type Reply = { code?: number; stdout?: string; stderr?: string };

function scripted(table: Record<string, Reply>) {
	const calls: { file: string; args: string[] }[] = [];
	const exec: HostExec = async (file, args) => {
		calls.push({ file, args });
		const key =
			file === "virsh" ? args.slice(2).join(" ") : `${file} ${args.join(" ")}`;
		const hit = table[key];
		if (!hit)
			return { code: 1, stdout: "", stderr: `error: unscripted: ${key}` };
		return {
			code: hit.code ?? 0,
			stdout: hit.stdout ?? "",
			stderr: hit.stderr ?? "",
		};
	};
	return { exec, calls };
}

const VERSION =
	"Compiled against library: libvirt 11.3.0\nUsing library: libvirt 11.3.0\nUsing API: QEMU 11.3.0\nRunning hypervisor: QEMU 10.0.13\n";
const NODEINFO =
	"CPU model:           x86_64\nCPU(s):              16\nMemory size:         33554432 KiB\n";
const CAPS = (arch: string, kvm: boolean) =>
	`<capabilities><host><cpu><arch>${arch}</arch></cpu></host><guest><os_type>hvm</os_type><arch name='${arch}'><wordsize>64</wordsize><domain type='qemu'/>${kvm ? "<domain type='kvm'/>" : ""}</arch></guest></capabilities>`;
const NET = "Name: default\nActive:         yes\n";

const cleanup: string[] = [];
afterEach(async () => {
	for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true });
});

/** A sysfs tree with one network device per name; those in `bridges` have the `bridge` directory the kernel gives a bridge. */
async function sysfs(devices: string[], bridges: string[]): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "neo-sysfs-"));
	cleanup.push(root);
	for (const name of devices)
		await mkdir(join(root, "sys/class/net", name), { recursive: true });
	for (const name of bridges)
		await mkdir(join(root, "sys/class/net", name, "bridge"));
	return root;
}

function hostTable(arch: string, kvm: boolean): Record<string, Reply> {
	return {
		version: { stdout: VERSION },
		nodeinfo: { stdout: NODEINFO },
		capabilities: { stdout: CAPS(arch, kvm) },
		"net-info --network default": { stdout: NET },
	};
}

describe("capabilities", () => {
	test("an amd64 host with KVM offers Windows 11 and secure boot", async () => {
		const { exec } = scripted({
			...hostTable("x86_64", true),
			domcapabilities: {
				stdout:
					"<domainCapabilities><os supported='yes'><loader supported='yes'/></os><devices><tpm supported='yes'/></devices></domainCapabilities>",
			},
		});
		const sysRoot = await sysfs(
			["br0", "virbr0", "docker0", "eth0"],
			["br0", "virbr0", "docker0"],
		);
		await mkdir(join(sysRoot, "proc/net"), { recursive: true });
		await writeFile(
			join(sysRoot, "proc/net/route"),
			"Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n" +
				"br0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n",
		);
		await writeFile(
			join(sysRoot, "proc/net/arp"),
			"IP address HW type Flags HW address Mask Device\n192.168.1.1 0x1 0x2 02:00:00:00:00:01 * br0\n",
		);
		const caps = await createRealVm({
			exec,
			tpmLiveSnapshots: true,
			sysRoot,
		}).capabilities();
		expect(caps).toEqual({
			arch: "x86_64",
			accel: "kvm",
			libvirtVersion: "11.3.0",
			qemuVersion: "10.0.13",
			hostThreads: 16,
			hostMemoryMiB: 32768,
			bridges: ["br0"],
			natAvailable: true,
			presets: ["linux", "windows11", "other"],
			secureBoot: true,
			tpmLiveSnapshots: true,
			host: {
				// hostTable's capabilities XML names no processor
				cpu: { vendor: null, model: null, features: [], models: [] },
				uefi: true,
				tpm: true,
				gateway: { address: "192.168.1.1", mac: "02:00:00:00:00:01" },
			},
		});
	});

	test("an arm64 host without KVM has no Windows 11 and no secure boot", async () => {
		const { exec } = scripted(hostTable("aarch64", false));
		const caps = await createRealVm({
			exec,
			sysRoot: await sysfs([], []),
		}).capabilities();
		expect(caps).toMatchObject({
			arch: "aarch64",
			accel: "tcg",
			presets: ["linux", "other"],
			secureBoot: false,
			tpmLiveSnapshots: false,
		});
	});

	test("NAT is off when the default network is not active, and bridges are optional", async () => {
		const table = hostTable("x86_64", true);
		table["net-info --network default"] = {
			code: 1,
			stderr: "error: Network not found\n",
		};
		const caps = await createRealVm({
			exec: scripted(table).exec,
			sysRoot: await sysfs([], []),
		}).capabilities();
		expect(caps).toMatchObject({ natAvailable: false, bridges: [] });
	});

	test("the LAN bridges come from sysfs, and no ip is run", async () => {
		const { exec, calls } = scripted(hostTable("x86_64", true));
		const sysRoot = await sysfs(
			["br0", "virbr0", "docker0", "br-abc", "eth0"],
			["br0", "virbr0", "docker0", "br-abc"],
		);
		const caps = await createRealVm({ exec, sysRoot }).capabilities();
		expect(caps.bridges).toEqual(["br0"]);
		expect(calls.some((c) => c.file === "ip")).toBe(false);
	});

	test("a missing or unreadable sysfs gives no bridges and does not fail the probe", async () => {
		const { exec } = scripted(hostTable("x86_64", true));
		const missing = await mkdtemp(join(tmpdir(), "neo-sysfs-"));
		cleanup.push(missing);
		const caps = await createRealVm({
			exec,
			sysRoot: join(missing, "absent"),
		}).capabilities();
		expect(caps).toMatchObject({ bridges: [], natAvailable: true });
		// sys/class/net is a file here, so listing it fails
		const broken = await mkdtemp(join(tmpdir(), "neo-sysfs-"));
		cleanup.push(broken);
		await mkdir(join(broken, "sys/class"), { recursive: true });
		await writeFile(join(broken, "sys/class/net"), "not a directory\n");
		const unreadable = await createRealVm({
			exec,
			sysRoot: broken,
		}).capabilities();
		expect(unreadable).toMatchObject({ bridges: [], natAvailable: true });
	});

	test("a bridge named br-lan is a container-style name and is not a LAN bridge", async () => {
		const { exec } = scripted(hostTable("x86_64", true));
		const sysRoot = await sysfs(["br0", "br-lan"], ["br0", "br-lan"]);
		const caps = await createRealVm({ exec, sysRoot }).capabilities();
		expect(caps.bridges).toEqual(["br0"]);
	});

	test("an unsupported architecture is UNAVAILABLE", async () => {
		const { exec } = scripted(hostTable("riscv64", false));
		await expect(createRealVm({ exec }).capabilities()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("the answer is cached for a short while", async () => {
		const { exec, calls } = scripted(hostTable("x86_64", true));
		const vm = createRealVm({ exec });
		await vm.capabilities();
		const first = calls.length;
		await vm.capabilities();
		expect(calls).toHaveLength(first);
	});
});

describe("setTitle", () => {
	const base = (state: string) => ({
		"domstate --domain dev-01 --reason": { stdout: `${state}\n` },
		"desc --domain dev-01 --title --config --new-desc Build box": {},
		"desc --domain dev-01 --title --config --live --new-desc Build box": {},
		"desc --domain dev-01 --title --config --new-desc ": {},
	});

	test("a stopped machine changes the saved definition only", async () => {
		const { exec, calls } = scripted(base("shut off (unknown)"));
		await createRealVm({ exec }).setTitle("dev-01", "Build box");
		expect(calls.at(-1)?.args.slice(2)).toEqual([
			"desc",
			"--domain",
			"dev-01",
			"--title",
			"--config",
			"--new-desc",
			"Build box",
		]);
	});

	test("a running machine changes both", async () => {
		const { exec, calls } = scripted(base("running (booted)"));
		await createRealVm({ exec }).setTitle("dev-01", "Build box");
		expect(calls.at(-1)?.args).toContain("--live");
	});

	test("null clears the title with an empty description", async () => {
		const { exec, calls } = scripted(base("shut off (unknown)"));
		await createRealVm({ exec }).setTitle("dev-01", null);
		expect(calls.at(-1)?.args.slice(-2)).toEqual(["--new-desc", ""]);
	});

	test("a title with a control character is INVALID and nothing runs", async () => {
		const { exec, calls } = scripted(base("shut off (unknown)"));
		await expect(
			createRealVm({ exec }).setTitle("dev-01", "a\nb"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toHaveLength(0);
	});

	test("a hostile title reaches virsh as one argv element", async () => {
		const title = "-x $(touch y) `z` 'q'";
		const table = {
			"domstate --domain dev-01 --reason": { stdout: "shut off (unknown)\n" },
			[`desc --domain dev-01 --title --config --new-desc ${title}`]: {},
		};
		const { exec, calls } = scripted(table);
		await createRealVm({ exec }).setTitle("dev-01", title);
		expect(calls.at(-1)?.args.at(-1)).toBe(title);
	});
});

describe("watch", () => {
	function spawnCounter() {
		const children: { stdout: PassThrough; killed: boolean }[] = [];
		const spawn: SpawnStream = () => {
			const stdout = new PassThrough();
			const emitter = new EventEmitter();
			const child = { stdout, killed: false };
			children.push(child);
			return {
				stdout,
				kill: () => {
					child.killed = true;
					emitter.emit("exit", null);
				},
				onExit: (cb) => {
					emitter.on("exit", cb);
				},
			};
		};
		return { spawn, children };
	}

	test("one stream serves all listeners, starts with the first and stops with the last", async () => {
		const { spawn, children } = spawnCounter();
		const vm = createRealVm({ exec: scripted({}).exec, spawn });
		const a: VmEvent[] = [];
		const b: VmEvent[] = [];
		const offA = vm.watch((e) => a.push(e));
		const offB = vm.watch((e) => b.push(e));
		expect(children).toHaveLength(1);
		children[0]?.stdout.write(
			"2026-10-29 22:36:16.410+0000: event 'lifecycle' for domain 'x': Started Booted\n",
		);
		await new Promise((done) => setTimeout(done, 80));
		expect(a).toHaveLength(1);
		expect(b).toHaveLength(1);
		offA();
		expect(children[0]?.killed).toBe(false);
		offB();
		expect(children[0]?.killed).toBe(true);
	});
});

describe("guestHasKvm (M-8: libvirtd decides, not a probe from neod's own sandbox)", () => {
	const guest = (arch: string, kvm: boolean) =>
		`<guest><os_type>hvm</os_type><arch name='${arch}'><domain type='qemu'/>${kvm ? "<domain type='kvm'/>" : ""}</arch></guest>`;

	test("kvm for the host's architecture, and only that", () => {
		expect(
			guestHasKvm(
				`<capabilities>${guest("x86_64", true)}</capabilities>`,
				"x86_64",
			),
		).toBe(true);
		expect(
			guestHasKvm(
				`<capabilities>${guest("x86_64", false)}</capabilities>`,
				"x86_64",
			),
		).toBe(false);
		// a 32-bit guest with kvm does not make the 64-bit one accelerated
		expect(
			guestHasKvm(
				`<capabilities>${guest("i686", true)}${guest("x86_64", false)}</capabilities>`,
				"x86_64",
			),
		).toBe(false);
		expect(guestHasKvm("<capabilities/>", "x86_64")).toBe(false);
		expect(guestHasKvm("", "aarch64")).toBe(false);
	});

	test("the host's own probe is not used: no test -c /dev/kvm is run", async () => {
		const { exec, calls } = scripted(hostTable("x86_64", true));
		await createRealVm({ exec }).capabilities();
		expect(calls.some((c) => c.file === "test")).toBe(false);
	});
});

describe("dumpXml and defineXml (4.3)", () => {
	const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
	const DOMAIN = `<domain type='kvm'><name>m</name><uuid>${UUID}</uuid><memory unit='KiB'>1048576</memory><vcpu>1</vcpu><os><type arch='x86_64' machine='q35'>hvm</type></os><devices/></domain>`;

	test("dumpXml reads the inactive definition and never asks for security info", async () => {
		const { exec, calls } = scripted({
			"dumpxml --domain m --inactive": { stdout: DOMAIN },
		});
		const vm = createRealVm({ exec });
		expect(await vm.dumpXml("m")).toBe(DOMAIN);
		const args = calls.flatMap((c) => c.args);
		expect(args).not.toContain("--security-info");
	});

	test("create refuses a name that exists; replace needs the same uuid and defines in place", async () => {
		const defines: unknown[] = [];
		const exec: HostExec = async (_file, args, opts) => {
			const key = args.slice(2).join(" ");
			if (key === "domuuid --domain m")
				return { code: 0, stdout: `${UUID}\n`, stderr: "" };
			if (key === "domuuid --domain fresh")
				return { code: 1, stdout: "", stderr: "error: failed to get domain" };
			if (key === "define --file /dev/stdin") {
				defines.push(opts?.input);
				return { code: 0, stdout: "Domain defined\n", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: `unscripted ${key}` };
		};
		const vm = createRealVm({ exec });
		await expect(vm.defineXml(DOMAIN, "create")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(defines).toEqual([]);
		const other = DOMAIN.replace(UUID, "11111111-2222-4333-8444-555555555555");
		await expect(vm.defineXml(other, "replace")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(await vm.defineXml(DOMAIN, "replace")).toEqual({
			name: "m",
			uuid: UUID,
		});
		expect(defines).toEqual([DOMAIN]);
		const made = DOMAIN.replace("<name>m</name>", "<name>fresh</name>");
		expect(await vm.defineXml(made, "create")).toMatchObject({ name: "fresh" });
		expect(defines).toHaveLength(2);
	});
});

describe("retire (M-4: a start between the check and the undefine)", () => {
	const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
	const DOMAIN = `<domain type='kvm'><name>m</name><uuid>${UUID}</uuid><memory unit='KiB'>1048576</memory><vcpu>1</vcpu><os><type arch='x86_64' machine='q35'>hvm</type></os><devices/></domain>`;

	/** A libvirt that knows machine `m`: stopped while defined; `startedAfterUndefine` makes it a running transient machine once undefined. */
	function host(startedAfterUndefine: boolean, domain = DOMAIN) {
		const log: string[] = [];
		const defines: string[] = [];
		let defined = true;
		const exec: HostExec = async (_file, args, opts) => {
			const key = args.slice(2).join(" ");
			log.push(key);
			const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
			if (key === "domuuid --domain m" && defined) return ok(`${UUID}\n`);
			if (key.startsWith("domstate --domain m --reason") && defined)
				return ok("shut off (shutdown)\n");
			if (key === "domstate --domain m")
				return defined
					? ok("shut off\n")
					: startedAfterUndefine
						? ok("running\n")
						: { code: 1, stdout: "", stderr: "error: failed to get domain" };
			if (key.startsWith("dumpxml --domain m")) return ok(domain);
			if (key === "dominfo --domain m") return ok("Autostart:      disable\n");
			if (key.startsWith("snapshot-list")) return ok("");
			if (key === "undefine --domain m --keep-nvram --keep-tpm") {
				defined = false;
				return ok("Domain undefined\n");
			}
			if (key === "define --file /dev/stdin") {
				defines.push(String(opts?.input));
				defined = true;
				return ok("Domain defined\n");
			}
			return { code: 1, stdout: "", stderr: `unscripted ${key}` };
		};
		return { exec, log, defines, isDefined: () => defined };
	}

	test("a machine that stays stopped is undefined and gives its definition back", async () => {
		const h = host(false);
		const vm = createRealVm({ exec: h.exec });
		expect(await vm.retire("m")).toEqual({ xml: DOMAIN });
		expect(h.isDefined()).toBe(false);
		expect(h.defines).toEqual([]);
	});

	test("a machine that was started in between is defined again as it was, and the caller is told it was not taken over", async () => {
		const h = host(true);
		const vm = createRealVm({ exec: h.exec });
		await expect(vm.retire("m")).rejects.toMatchObject({ code: "CONFLICT" });
		// the machine that runs has its definition again: it is not left with none
		expect(h.isDefined()).toBe(true);
		expect(h.defines).toEqual([DOMAIN]);
	});

	test("a start waits for a delete that is under way: it must not land before the machine is undefined", async () => {
		const h = host(false);
		let go: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			go = resolve;
		});
		const vm = createRealVm({
			exec: async (file, args, opts) => {
				const key = args.slice(2).join(" ");
				if (key === "dumpxml --domain m --inactive") await gate;
				if (key.startsWith("undefine") || key.startsWith("start")) {
					h.log.push(key);
					return { code: 0, stdout: "", stderr: "" };
				}
				return h.exec(file, args, opts);
			},
		});
		const deleted = vm.deleteMachine("m", { deleteDisks: false });
		const started = vm.power("m", "start").catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.log.filter((key) => key.startsWith("start"))).toEqual([]);
		go();
		await deleted;
		await started;
		const at = (what: string) => h.log.findIndex((k) => k.startsWith(what));
		expect(at("undefine")).toBeGreaterThan(-1);
		expect(at("start") === -1 || at("start") > at("undefine")).toBe(true);
	});

	test("a machine on the layer of a backup is not taken over: its definition is the only one that names the layer", async () => {
		const layered = DOMAIN.replace(
			"<devices/>",
			"<devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/m-disk0.neo-bk-abc123def456.qcow2'/><target dev='vda' bus='virtio'/></disk></devices>",
		);
		const h = host(false, layered);
		const vm = createRealVm({ exec: h.exec });
		await expect(vm.retire("m")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/working layer of a backup/),
		});
		expect(h.log.some((key) => key.startsWith("undefine"))).toBe(false);
		expect(h.isDefined()).toBe(true);
	});
});

describe("freed memory of a machine that is off", () => {
	const saved = buildDomainXml(BASE_SPEC);
	const older = saved.replace(" freePageReporting='on'", "");
	const get = async (managedSave: string | null, image?: Reply) => {
		const name = BASE_SPEC.name;
		const { exec } = scripted({
			[`domstate --domain ${name} --reason`]: { stdout: "shut off (saved)\n" },
			[`dumpxml --domain ${name}`]: { stdout: saved },
			[`dominfo --domain ${name}`]: {
				stdout: `Persistent: yes\nAutostart: disable\nManaged save: ${managedSave ?? "no"}\n`,
			},
			[`snapshot-list --domain ${BASE_SPEC.uuid} --name --external`]: {},
			[`snapshot-list --domain ${BASE_SPEC.uuid} --name`]: {},
			[`managedsave-dumpxml --domain ${name}`]: image ?? { code: 1 },
		});
		return (await createRealVm({ exec }).get(name))?.freedMemory;
	};

	test("is what the saved definition says: the next start uses it", async () => {
		expect(await get(null)).toEqual({ now: true, next: true });
	});

	test("a saved state goes on as it was: what it was saved with counts first", async () => {
		expect(await get("yes", { stdout: older })).toEqual({
			now: false,
			next: true,
			resumes: true,
		});
		expect(await get("yes", { stdout: saved })).toEqual({
			now: true,
			next: true,
			resumes: true,
		});
		// one that cannot be read promises nothing
		expect(await get("yes")).toEqual({ now: false, next: true, resumes: true });
	});
});

describe("the look at the discs when a machine starts", () => {
	const cd = (pool: string, volume: string, target: string) =>
		`<disk type='volume' device='cdrom'><driver name='qemu' type='raw'/><source pool='${pool}' volume='${volume}'/><target dev='${target}' bus='sata'/><readonly/></disk>`;

	/** A machine that is off, with discs from a real folder that stands for the share, or for the library. */
	async function rig(
		discs: string[] = [cd("neo-nas", "a.iso", "sda")],
		images: ImagePlaces = {},
	) {
		const share = await realpath(await mkdtemp(join(tmpdir(), "neo-share-")));
		cleanup.push(share);
		const { exec, calls } = scripted({
			"domstate --domain dev-01 --reason": { stdout: "shut off (shutdown)\n" },
			"dominfo --domain dev-01": { stdout: "Autostart:      disable\n" },
			"dumpxml --domain dev-01": {
				stdout: `<domain type='kvm'><name>dev-01</name><uuid>0f1e2d3c-4b5a-4968-8777-665544332211</uuid><memory unit='KiB'>1048576</memory><vcpu>1</vcpu><os><type arch='x86_64' machine='q35'>hvm</type></os><devices>${discs.join("")}</devices></domain>`,
			},
			"pool-dumpxml --pool neo-nas": {
				stdout: `<pool type='dir'><name>neo-nas</name><target><path>${join(share, "isos")}</path></target></pool>`,
			},
			"start --domain dev-01": {},
		});
		await mkdir(join(share, "isos"));
		const vm = createRealVm({
			exec,
			images: { libraryDir: join(share, "library"), ...images },
		});
		const log: string[] = [];
		vm.onDiscLook?.({ log: (text) => log.push(text) });
		return {
			share,
			vm,
			log,
			start: () => vm.power("dev-01", "start"),
			started: () => calls.filter((c) => c.args.includes("start")).length,
		};
	}
	const saying = (
		code: "UNAVAILABLE" | "INVALID",
		text: string,
	): ImageFiles => {
		const fail = async (): Promise<never> => {
			throw new NeoError(code, text);
		};
		return { isLink: async () => false, look: fail, open: fail };
	};

	test("a disc that became a link keeps the machine off, until it is a file again", async () => {
		const r = await rig();
		const disc = join(r.share, "isos", "a.iso");
		await symlink("/etc/hostname", disc);
		await expect(r.start()).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("a.iso is a link"),
		});
		expect(r.started()).toBe(0);
		await rm(disc);
		await writeFile(disc, "disc");
		await r.start();
		expect(r.started()).toBe(1);
		expect(r.log).toEqual([]);
	});

	test("a folder that became a link keeps it off too", async () => {
		const r = await rig();
		await rm(join(r.share, "isos"), { recursive: true });
		await mkdir(join(r.share, "elsewhere"));
		await writeFile(join(r.share, "elsewhere", "a.iso"), "disc");
		await symlink("elsewhere", join(r.share, "isos"));
		await expect(r.start()).rejects.toMatchObject({ code: "INVALID" });
		expect(r.started()).toBe(0);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a folder neod may not enter does not keep it off: libvirt has rights of its own",
		async () => {
			const r = await rig();
			const dir = join(r.share, "isos");
			await writeFile(join(dir, "a.iso"), "disc");
			await chmod(dir, 0o000);
			try {
				await r.start();
			} finally {
				await chmod(dir, 0o700);
			}
			expect(r.started()).toBe(1);
			expect(r.log.join()).toContain("not allowed to look into the folder");
		},
	);

	test.each([
		["EIO or ESTALE", saying("UNAVAILABLE", "a.iso could not be opened")],
		[
			"something that is no file",
			saying("INVALID", "a.iso is not an ordinary file"),
		],
	])("%s is written to the log and the machine starts", async (_, files) => {
		const r = await rig(undefined, { files });
		await r.start();
		expect(r.started()).toBe(1);
		expect(r.log).toHaveLength(1);
		expect(r.log[0]).toContain("dev-01");
		expect(r.log[0]).toContain("a.iso");
	});

	test("a look that never answers holds the start up for five seconds, however many drives there are", async () => {
		const never = () => new Promise<never>(() => {});
		const r = await rig(
			[
				cd("neo-nas", "a.iso", "sda"),
				cd("neo-nas", "b.iso", "sdb"),
				cd("neo-nas", "c.iso", "sdc"),
			],
			{ files: { isLink: never, look: never, open: never } },
		);
		vi.useFakeTimers();
		try {
			const done = r.start();
			await vi.advanceTimersByTimeAsync(4900);
			expect(r.started()).toBe(0);
			await vi.advanceTimersByTimeAsync(200);
			await done;
		} finally {
			vi.useRealTimers();
		}
		expect(r.started()).toBe(1);
		expect(r.log.join()).toContain("within 5 seconds");
	});

	test("a link in one drive is found while another drive's share does not answer", async () => {
		const files: ImageFiles = {
			isLink: async () => false,
			look: (dir, name) =>
				name === "a.iso" ? new Promise(() => {}) : imageFiles.look(dir, name),
			open: imageFiles.open,
		};
		const r = await rig(
			[cd("neo-nas", "a.iso", "sda"), cd("neo-nas", "b.iso", "sdb")],
			{ files },
		);
		await symlink("/etc/hostname", join(r.share, "isos", "b.iso"));
		await expect(r.start()).rejects.toMatchObject({ code: "INVALID" });
		expect(r.started()).toBe(0);
	});

	test("a share that is known to be silent is not looked at", async () => {
		const look = vi.fn(async () => "1:1");
		const r = await rig(undefined, {
			files: { isLink: async () => false, look, open: imageFiles.open },
		});
		r.vm.onDiscLook?.({
			log: (text) => r.log.push(text),
			shareSilent: async () => true,
		});
		await r.start();
		expect(r.started()).toBe(1);
		expect(look).not.toHaveBeenCalled();
		expect(r.log.join()).toContain("does not answer");
	});

	test("the library's own folder may be a link; a disc in it that is one is still refused", async () => {
		const r = await rig([cd("neo-iso", "a.iso", "sda")]);
		await mkdir(join(r.share, "big-disk"));
		await symlink("big-disk", join(r.share, "library"));
		const disc = join(r.share, "big-disk", "a.iso");
		await writeFile(disc, "disc");
		await r.start();
		expect(r.started()).toBe(1);
		await rm(disc);
		await symlink("/etc/hostname", disc);
		await expect(r.start()).rejects.toMatchObject({ code: "INVALID" });
		expect(r.started()).toBe(1);
	});
});
