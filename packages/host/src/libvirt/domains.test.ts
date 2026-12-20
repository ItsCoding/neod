import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createDomains, parseDomainList } from "./domains.js";
import { createVirsh } from "./virsh.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

type Reply = { code?: number; stdout?: string; stderr?: string };

/** A scripted virsh: the key is the command and its arguments after the connection options. */
function scripted(table: Record<string, Reply | (() => Reply)>) {
	const calls: string[][] = [];
	const exec: HostExec = async (_file, args) => {
		const command = args.slice(2);
		calls.push(command);
		const key = command.join(" ");
		const hit = table[key];
		if (hit === undefined)
			return {
				code: 1,
				stdout: "",
				stderr: `error: unscripted command: ${key}`,
			};
		const reply = typeof hit === "function" ? hit() : hit;
		return {
			code: reply.code ?? 0,
			stdout: reply.stdout ?? "",
			stderr: reply.stderr ?? "",
		};
	};
	return { exec, calls };
}

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const INFO_ENABLED = "Autostart:      enable\n";

describe("parseDomainList", () => {
	test("reads the uuid and a name with spaces", () => {
		expect(parseDomainList(fixture("list.txt"))).toEqual([
			{ uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a63", name: "Foreign VM_1" },
			{ uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61", name: "fx-linux" },
			{ uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a62", name: "fx-win11" },
		]);
	});
});

describe("power", () => {
	function domains(state: string) {
		const s = scripted({
			"domstate --domain dev-01 --reason": { stdout: `${state}\n` },
			"dumpxml --domain dev-01": { stdout: fixture("dumpxml-linux-uefi.xml") },
			"start --domain dev-01": { stdout: "started" },
			"shutdown --domain dev-01 --mode acpi": {},
			"destroy --domain dev-01": {},
			"reboot --domain dev-01 --mode acpi": {},
			"suspend --domain dev-01": {},
			"resume --domain dev-01": {},
		});
		return { ...s, d: createDomains(createVirsh(s.exec)) };
	}

	test.each([
		["shut off (unknown)", "start", ["start", "--domain", "dev-01"]],
		[
			"running (booted)",
			"shutdown",
			["shutdown", "--domain", "dev-01", "--mode", "acpi"],
		],
		["running (booted)", "forceOff", ["destroy", "--domain", "dev-01"]],
		["paused (user)", "forceOff", ["destroy", "--domain", "dev-01"]],
		[
			"running (booted)",
			"reboot",
			["reboot", "--domain", "dev-01", "--mode", "acpi"],
		],
		["running (booted)", "pause", ["suspend", "--domain", "dev-01"]],
		["paused (user)", "resume", ["resume", "--domain", "dev-01"]],
	] as const)(
		"%s + %s runs the matching command",
		async (state, action, command) => {
			const { d, calls } = domains(state);
			await d.power("dev-01", action);
			expect(calls.at(-1)).toEqual([...command]);
		},
	);

	test.each([
		["running (booted)", "start", "dev-01 is already running"],
		["paused (user)", "start", "dev-01 is already running"],
		["shut off (unknown)", "shutdown", "dev-01 is not running"],
		["shut off (unknown)", "reboot", "dev-01 is not running"],
		["shut off (unknown)", "forceOff", "dev-01 is not running"],
		["shut off (unknown)", "pause", "dev-01 is not running"],
		["running (booted)", "resume", "dev-01 is not paused"],
	] as const)(
		"%s + %s is CONFLICT and nothing runs",
		async (state, action, message) => {
			const { d, calls } = domains(state);
			await expect(d.power("dev-01", action)).rejects.toMatchObject({
				code: "CONFLICT",
				message,
			});
			expect(calls).toHaveLength(1);
		},
	);

	test("an unknown machine is NOT_FOUND", async () => {
		const { exec } = scripted({
			"domstate --domain nope --reason": {
				code: 1,
				stderr: "error: failed to get domain 'nope'\n",
			},
		});
		await expect(
			createDomains(createVirsh(exec)).power("nope", "start"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a hostile name is INVALID before any command", async () => {
		const { exec, calls } = scripted({});
		await expect(
			createDomains(createVirsh(exec)).power("-rf", "start"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toHaveLength(0);
	});

	test("a number-like name is looked up by uuid so it cannot hit another domain's id", async () => {
		const s = scripted({
			"list --all --uuid --name": { stdout: `${UUID} 12\n` },
			[`domstate --domain ${UUID} --reason`]: {
				stdout: "shut off (unknown)\n",
			},
			[`dumpxml --domain ${UUID}`]: {
				stdout: fixture("dumpxml-linux-uefi.xml"),
			},
			[`start --domain ${UUID}`]: {},
		});
		await createDomains(createVirsh(s.exec)).power("12", "start");
		expect(s.calls.at(-1)).toEqual(["start", "--domain", UUID]);
	});

	test("a start after a Secure Boot switch resets the NVRAM once and clears the flag", async () => {
		const flagged = fixture("dumpxml-linux-uefi.xml").replace(
			"</neo:machine>",
			"<neo:resetNvram>1</neo:resetNvram></neo:machine>",
		);
		const defined: string[] = [];
		const s = scripted({
			"domstate --domain dev-01 --reason": { stdout: "shut off (unknown)\n" },
			"dumpxml --domain dev-01": { stdout: flagged },
			"dumpxml --domain dev-01 --inactive": { stdout: flagged },
			"start --domain dev-01 --reset-nvram": {},
		});
		const exec: HostExec = async (file, args, opts) => {
			if (args[2] === "define") defined.push(opts?.input ?? "");
			return args[2] === "define"
				? { code: 0, stdout: "", stderr: "" }
				: s.exec(file, args, opts);
		};
		await createDomains(createVirsh(exec)).power("dev-01", "start");
		expect(s.calls.map((c) => c[0])).toContain("start");
		expect(s.calls.find((c) => c[0] === "start")).toEqual([
			"start",
			"--domain",
			"dev-01",
			"--reset-nvram",
		]);
		expect(defined).toHaveLength(1);
		expect(defined[0]).not.toContain("resetNvram");
		// the mark is gone before the machine starts, never after (M-20)
		const order = s.calls.map((c) => c[0]);
		expect(order.indexOf("start")).toBeGreaterThan(
			order.lastIndexOf("dumpxml"),
		);
	});

	describe("the reset flag never stays behind (M-20)", () => {
		const flagged = fixture("dumpxml-linux-uefi.xml").replace(
			"</neo:machine>",
			"<neo:resetNvram>1</neo:resetNvram></neo:machine>",
		);
		function rig(over: { define?: () => boolean; start?: () => boolean }) {
			const defined: string[] = [];
			const s = scripted({
				"domstate --domain dev-01 --reason": { stdout: "shut off (unknown)\n" },
				"dumpxml --domain dev-01": { stdout: flagged },
				"dumpxml --domain dev-01 --inactive": { stdout: flagged },
			});
			const exec: HostExec = async (file, args, opts) => {
				if (args[2] === "define") {
					defined.push(opts?.input ?? "");
					return over.define?.()
						? { code: 1, stdout: "", stderr: "error: internal error\n" }
						: { code: 0, stdout: "", stderr: "" };
				}
				if (args[2] === "start") {
					s.calls.push(args.slice(2));
					return over.start?.()
						? { code: 1, stdout: "", stderr: "error: internal error\n" }
						: { code: 0, stdout: "", stderr: "" };
				}
				return s.exec(file, args, opts);
			};
			return { ...s, defined, d: createDomains(createVirsh(exec)) };
		}

		test("when the mark cannot be cleared the machine is not started", async () => {
			const r = rig({ define: () => true });
			await expect(r.d.power("dev-01", "start")).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: expect.stringContaining("was not started"),
			});
			expect(r.calls.some((c) => c[0] === "start")).toBe(false);
			// it tried twice
			expect(r.defined).toHaveLength(2);
		});

		test("when the start fails the mark is put back, so the reset is not lost", async () => {
			const r = rig({ start: () => true });
			await expect(r.d.power("dev-01", "start")).rejects.toMatchObject({
				code: "INTERNAL",
			});
			expect(r.defined).toHaveLength(2);
			expect(r.defined[0]).not.toContain("resetNvram");
			expect(r.defined[1]).toContain("<neo:resetNvram>1</neo:resetNvram>");
		});
	});
});

describe("listDomains and getDomain", () => {
	const linuxXml = fixture("dumpxml-linux-uefi.xml");
	function stoppedLinux() {
		return scripted({
			"list --all --uuid --name": { stdout: `${UUID} fx-linux\n` },
			[`domstate --domain ${UUID} --reason`]: {
				stdout: "shut off (unknown)\n",
			},
			[`dumpxml --domain ${UUID}`]: { stdout: linuxXml },
			[`dominfo --domain ${UUID}`]: { stdout: INFO_ENABLED },
			"vol-info --pool neo-vms --vol fx-linux-disk0.qcow2 --bytes": {
				stdout:
					"Name: x\nCapacity:       67108864 bytes\nAllocation:     200704 bytes\n",
			},
			"domstate --domain fx-linux --reason": { stdout: "shut off (unknown)\n" },
			"dumpxml --domain fx-linux": { stdout: linuxXml },
			"dominfo --domain fx-linux": { stdout: INFO_ENABLED },
		});
	}

	test("list reads a stopped machine, sizes its disk from the volume", async () => {
		const { exec } = stoppedLinux();
		const [m] = await createDomains(createVirsh(exec)).listDomains();
		expect(m).toMatchObject({
			id: UUID,
			name: "fx-linux",
			title: "Dev box",
			managed: true,
			preset: "linux",
			os: { family: "linux", label: "Linux" },
			state: "stopped",
			vcpus: 2,
			memoryMiB: 512,
			maxMemoryMiB: 1024,
			diskCapacityBytes: 67108864,
			diskAllocationBytes: 200704,
			autostart: true,
			firmware: "uefi",
			tpm: false,
			busy: null,
			ip: null,
			cpuPercent: null,
		});
	});

	test("a running machine is measured with domblkinfo", async () => {
		const s = scripted({
			"list --all --uuid --name": { stdout: `${UUID} fx-linux\n` },
			[`domstate --domain ${UUID} --reason`]: { stdout: "running (booted)\n" },
			[`dumpxml --domain ${UUID}`]: { stdout: linuxXml },
			[`dominfo --domain ${UUID}`]: { stdout: INFO_ENABLED },
			[`domblkinfo --domain ${UUID} --device vda`]: {
				stdout:
					"Capacity:       134217728\nAllocation:     4096\nPhysical:       4096\n",
			},
		});
		const [m] = await createDomains(createVirsh(s.exec)).listDomains();
		expect(m).toMatchObject({ state: "running", diskCapacityBytes: 134217728 });
	});

	test("the definition is cached between lists and dropped by invalidate", async () => {
		const s = stoppedLinux();
		const d = createDomains(createVirsh(s.exec));
		await d.listDomains();
		await d.listDomains();
		const dumps = () => s.calls.filter((c) => c[0] === "dumpxml").length;
		expect(dumps()).toBe(1);
		d.invalidate("fx-linux");
		await d.listDomains();
		expect(dumps()).toBe(2);
		d.invalidate();
		await d.listDomains();
		expect(dumps()).toBe(3);
	});

	test("the cache expires after a minute", async () => {
		const s = stoppedLinux();
		let now = 0;
		const d = createDomains(createVirsh(s.exec), { clock: () => now });
		await d.listDomains();
		now = 61_000;
		await d.listDomains();
		expect(s.calls.filter((c) => c[0] === "dumpxml")).toHaveLength(2);
	});

	test("a domain that vanishes between the list and the read is left out", async () => {
		const s = scripted({
			"list --all --uuid --name": { stdout: `${UUID} fx-linux\n` },
			[`domstate --domain ${UUID} --reason`]: {
				code: 1,
				stderr: "error: failed to get domain\n",
			},
			[`dumpxml --domain ${UUID}`]: { stdout: linuxXml },
			[`dominfo --domain ${UUID}`]: { stdout: INFO_ENABLED },
		});
		expect(await createDomains(createVirsh(s.exec)).listDomains()).toEqual([]);
	});

	test("get is null for an unknown machine and detailed for a known one", async () => {
		const unknown = scripted({
			"domstate --domain nope --reason": {
				code: 1,
				stderr: "error: failed to get domain 'nope'\n",
			},
			"dumpxml --domain nope": {
				code: 1,
				stderr: "error: failed to get domain 'nope'\n",
			},
			"dominfo --domain nope": {
				code: 1,
				stderr: "error: failed to get domain 'nope'\n",
			},
		});
		expect(
			await createDomains(createVirsh(unknown.exec)).getDomain("nope"),
		).toBeNull();
		const { exec } = stoppedLinux();
		const data = await createDomains(createVirsh(exec)).getDomain("fx-linux");
		expect(data?.disks[0]).toMatchObject({
			target: "vda",
			pool: "neo-vms",
			capacityBytes: 67108864,
		});
	});

	test("a foreign disk that cannot be measured counts as 0, other errors still show", async () => {
		const xml = fixture("dumpxml-foreign-bios.xml");
		const base = {
			"list --all --uuid --name": { stdout: `${UUID} Foreign VM_1\n` },
			[`domstate --domain ${UUID} --reason`]: {
				stdout: "shut off (unknown)\n",
			},
			[`dumpxml --domain ${UUID}`]: { stdout: xml },
			[`dominfo --domain ${UUID}`]: { stdout: "Autostart:      disable\n" },
			"vol-info --pool neo-vms --vol fx-foreign.img --bytes": {
				code: 1,
				stderr:
					"error: failed to get vol 'fx-foreign.img'\nerror: Storage volume not found\n",
			},
		};
		const [m] = await createDomains(
			createVirsh(scripted(base).exec),
		).listDomains();
		expect(m).toMatchObject({
			managed: false,
			preset: null,
			diskCapacityBytes: 0,
			autostart: false,
		});
		expect(m?.os).toEqual({ family: "linux", label: "Debian 12" });
	});
});
