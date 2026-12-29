import { readFileSync } from "node:fs";
import { DATA_SLOTS, poolOfPlace, vmPoolDir } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HostExec, VmCapabilities } from "../ports.js";
import { createDomains } from "./domains.js";
import {
	createFreedMemory,
	planFreedMemory,
	withFreedMemory,
} from "./freed-memory.js";
import { parseDomainXml } from "./parse.js";
import { createVirsh } from "./virsh.js";
import { buildDomainXml } from "./xml/build.js";
import { GOLDEN_SPECS } from "./xml/golden-specs.js";

const golden = (name: string) =>
	readFileSync(new URL(`./xml/__golden__/${name}`, import.meta.url), "utf8");

/** A machine neod made: with the attribute (as it is made now) and without it (as it was made before). */
const ON = golden("linux-x86_64-kvm.xml");
const OLD = ON.replace(" freePageReporting='on'", "");
const NAME = parseDomainXml(ON).name;
const CAPS = {
	libvirtVersion: "11.3.0",
	qemuVersion: "10.0.2",
	bridges: ["br0"],
} as VmCapabilities;

const stateOf = (xml: string) => parseDomainXml(xml).freedMemory;
const memballoon = (xml: string) => /<memballoon[^>]*>/.exec(xml)?.[0];

describe("what a definition says about freed memory", () => {
	test("on, off, not said, and no virtio balloon", () => {
		expect(stateOf(ON)).toBe("on");
		expect(stateOf(OLD)).toBe("unset");
		expect(stateOf(ON.replace("Reporting='on'", "Reporting='off'"))).toBe(
			"off",
		);
		expect(
			stateOf(
				OLD.replace("memballoon model='virtio'", "memballoon model='none'"),
			),
		).toBe("none");
		expect(stateOf(OLD.replace(/<memballoon[\s\S]*<\/memballoon>/, ""))).toBe(
			"none",
		);
	});

	test.each([
		["huge pages", "<memoryBacking><hugepages/></memoryBacking>", ""],
		["locked memory", "<memoryBacking><locked/></memoryBacking>", ""],
		[
			"a device of the host",
			"",
			"<hostdev mode='subsystem' type='pci' managed='yes'/>",
		],
		[
			"a network card of the host",
			"",
			"<interface type='hostdev'><mac address='02:00:00:00:00:09'/></interface>",
		],
	])(
		"%s keeps the memory with the machine, whatever the balloon says",
		(_what, top, device) => {
			for (const xml of [ON, OLD])
				expect(
					stateOf(
						xml
							.replace("  <features>", `  ${top}\n  <features>`)
							.replace("  </devices>", `${device}\n  </devices>`),
					),
				).toBe("fixed");
		},
	);
});

describe("new machines", () => {
	test.each(Object.entries(GOLDEN_SPECS))(
		"%s is made with it",
		(_name, spec) => {
			expect(stateOf(buildDomainXml(spec))).toBe("on");
		},
	);

	test("a definition from elsewhere gets it, and an owner's off stays", () => {
		expect(memballoon(withFreedMemory(OLD, CAPS))).toBe(
			"<memballoon model='virtio' freePageReporting='on'>",
		);
		const off = ON.replace("Reporting='on'", "Reporting='off'");
		expect(withFreedMemory(off, CAPS)).toBe(off);
		expect(withFreedMemory(ON, CAPS)).toBe(ON);
	});

	test("a box that is too old gets the definition as it was", () => {
		expect(withFreedMemory(OLD, { ...CAPS, qemuVersion: "5.0.0" })).toBe(OLD);
	});
});

describe("planFreedMemory", () => {
	const plan = (xml: string, caps = CAPS, live: string | null = null) =>
		planFreedMemory(xml, live, caps);

	test("adds the attribute and changes nothing else", () => {
		const made = plan(OLD);
		if (made.outcome !== "add") throw new Error(made.outcome);
		expect(parseDomainXml(made.xml)).toEqual({
			...parseDomainXml(OLD),
			freedMemory: "on",
		});
		expect(
			made.xml
				.replace(" freePageReporting='on'", "")
				.split("\n")
				.map((l) => l.trim()),
		).toEqual(OLD.split("\n").map((l) => l.trim()));
		expect(plan(made.xml).outcome).toBe("unchanged");
	});

	test.each(["dumpxml-linux-uefi.xml", "dumpxml-win11-tpm.xml"])(
		"%s, as libvirt itself writes it, is accepted",
		(name) => {
			const dump = readFileSync(
				new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
				"utf8",
			);
			const made = plan(dump);
			if (made.outcome !== "add") throw new Error(made.outcome);
			// the disks are written back as they were named
			expect(parseDomainXml(made.xml)).toEqual({
				...parseDomainXml(dump),
				freedMemory: "on",
			});
			expect(made.xml.match(/type='volume'/g)).toEqual(
				dump.match(/type='volume'/g),
			);
		},
	);

	test("a disk on a data disk is neod's own too", () => {
		const moved = OLD.replaceAll(
			`${vmPoolDir("neo-vms")}/`,
			`${vmPoolDir(poolOfPlace(DATA_SLOTS[0]))}/`,
		);
		expect(moved).not.toBe(OLD);
		expect(plan(moved).outcome).toBe("add");
	});

	test("the chain libvirt wrote after a snapshot goes, the word that there is none stays", () => {
		const withBacking = (el: string) =>
			OLD.replace(/(<source file='[^']*vms[^>]*\/>)/, `$1${el}`);
		const chain = plan(
			withBacking(
				"<backingStore type='file'><format type='qcow2'/><source file='/x/base.qcow2'/></backingStore>",
			),
		);
		const none = plan(withBacking("<backingStore/>"));
		if (chain.outcome !== "add" || none.outcome !== "add")
			throw new Error("not added");
		expect(chain.xml).not.toContain("backingStore");
		expect(none.xml).toContain("<backingStore/>");
	});

	test.each([
		[
			"an explicit off",
			OLD.replace("model='virtio'", "model='virtio' freePageReporting='off'"),
			CAPS,
		],
		[
			"no balloon",
			OLD.replace("memballoon model='virtio'", "memballoon model='none'"),
			CAPS,
		],
		[
			"huge pages",
			OLD.replace(
				"  <features>",
				"  <memoryBacking><hugepages/></memoryBacking>\n  <features>",
			),
			CAPS,
		],
		[
			"a part neod does not write",
			OLD.replace(
				"  </devices>",
				"    <filesystem type='mount'><source dir='/srv'/><target dir='x'/></filesystem>\n  </devices>",
			),
			CAPS,
		],
		["an older libvirt", OLD, { ...CAPS, libvirtVersion: "6.8.0" }],
		["an older QEMU", OLD, { ...CAPS, qemuVersion: "5.0.1" }],
		["a version nobody knows", OLD, { ...CAPS, qemuVersion: "" }],
	])("%s is left alone, with a reason", (_what, xml, caps) => {
		expect(plan(xml, caps)).toEqual({
			outcome: "left",
			reason: expect.any(String),
		});
	});

	test("the reason never repeats a value of the definition", () => {
		const made = plan(
			OLD.replace(
				"<graphics type='vnc'",
				"<graphics type='vnc' passwd='hush-hush'",
			),
		);
		expect(made.outcome).toBe("left");
		expect(JSON.stringify(made)).not.toContain("hush");
	});

	test.each(["neo-au-run-1234", "neo-bk-abcdefabcdef"])(
		"a machine on the working layer %s is not touched now, whichever definition names it",
		(layer) => {
			const on = OLD.replace(/(neo-vms\/[^']*)\.qcow2/, `$1.${layer}.qcow2`);
			expect(plan(on).outcome).toBe("busy");
			expect(plan(OLD, CAPS, on).outcome).toBe("busy");
		},
	);
});

describe("returnFreedMemory", () => {
	function rig(
		saved: string,
		opts: {
			live?: string;
			persistent?: string;
			caps?: VmCapabilities;
			/** Somebody else's `virsh`, right after neod's call. */
			after?: (call: string, state: { saved: string }) => void;
		} = {},
	) {
		const state = { saved, defines: [] as string[], calls: [] as string[][] };
		const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
		const exec: HostExec = async (file, args, o) => {
			const answer = await reply(file, args, o);
			opts.after?.(args.slice(2).join(" "), state);
			return answer;
		};
		const reply: HostExec = async (_file, args, o) => {
			const argv = args.slice(2);
			state.calls.push(argv);
			switch (argv[0]) {
				case "dominfo":
					return ok(`Persistent:     ${opts.persistent ?? "yes"}\n`);
				case "domstate":
					return ok(opts.live ? "running (booted)\n" : "shut off (unknown)\n");
				case "dumpxml":
					return ok(
						argv.includes("--inactive") ? state.saved : (opts.live ?? saved),
					);
				case "define":
					state.saved = o?.input ?? "";
					state.defines.push(state.saved);
					return ok();
				default:
					return { code: 1, stdout: "", stderr: `unscripted: ${argv}` };
			}
		};
		const virsh = createVirsh(exec);
		return {
			state,
			run: createFreedMemory({
				virsh,
				domains: createDomains(virsh),
				capabilities: async () => opts.caps ?? CAPS,
			}),
		};
	}

	test("writes the saved definition once; a running machine is not touched", async () => {
		const r = rig(OLD, { live: OLD });
		expect(await r.run(NAME)).toEqual({ outcome: "added", reason: null });
		expect(r.state.defines).toHaveLength(1);
		expect(stateOf(r.state.saved)).toBe("on");
		expect(await r.run(NAME)).toEqual({ outcome: "unchanged", reason: null });
		expect(r.state.defines).toHaveLength(1);
		const changing = r.state.calls.map((c) => c[0]);
		expect(new Set(changing)).toEqual(
			new Set(["dominfo", "dumpxml", "define"]),
		);
	});

	test("the definition is read with its secrets, so that a define cannot drop one", async () => {
		const r = rig(OLD);
		await r.run(NAME);
		expect(r.state.calls).toContainEqual([
			"dumpxml",
			"--domain",
			NAME,
			"--inactive",
			"--security-info",
		]);
	});

	test("the saved definition is read last, right before the define", async () => {
		const r = rig(OLD, { live: OLD });
		await r.run(NAME);
		const calls = r.state.calls.map((c) => c.join(" "));
		const saved = `dumpxml --domain ${NAME} --inactive --security-info`;
		expect(calls.slice(-2)).toEqual([saved, "define --file /dev/stdin"]);
		// what the change is made from is read after the live one
		expect(calls.indexOf(`dumpxml --domain ${NAME}`)).toBeLessThan(
			calls.indexOf(saved),
		);
	});

	test("a definition somebody else saved meanwhile is not overwritten: the next look takes it as it is", async () => {
		let done = false;
		const r = rig(OLD, {
			after: (call, state) => {
				if (done || !call.endsWith("--security-info")) return;
				done = true;
				state.saved = OLD.replace(
					"<vcpu placement='static'>2",
					"<vcpu placement='static'>3",
				);
			},
		});
		await expect(r.run(NAME)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.state.defines).toEqual([]);
		expect(await r.run(NAME)).toEqual({ outcome: "added", reason: null });
		expect(parseDomainXml(r.state.saved).vcpus).toBe(3);
	});

	test("a machine without a saved definition is left alone: a define would make one", async () => {
		const r = rig(OLD, { live: OLD, persistent: "no" });
		expect((await r.run(NAME)).outcome).toBe("left");
		expect(r.state.defines).toEqual([]);
	});

	test("on a backup's layer it is refused as busy", async () => {
		const live = OLD.replace(
			/(neo-vms\/[^']*)\.qcow2/,
			"$1.neo-bk-abcdefabcdef.qcow2",
		);
		const r = rig(OLD, { live });
		await expect(r.run(NAME)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.state.defines).toEqual([]);
	});
});
