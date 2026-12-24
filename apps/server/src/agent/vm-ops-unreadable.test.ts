import { PassThrough, Readable } from "node:stream";
import {
	createMockVm,
	type DomainSpec,
	LineReader,
	qcow2Header,
} from "@neo/host";
import { AGENT_MAX_LINE_BYTES, type AgentHello, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createAgentOps } from "./ops.js";
import type { AgentVm } from "./safe-write.js";
import { runAgentSession } from "./session.js";
import { memoryLocks } from "./volume-locks.js";

// m-L: a machine whose definitions or chain cannot be read must refuse what it can matter for, and nothing else. An operation that
// names another machine opens that machine's own disks; an operation on a volume, or a define, may meet what the unknown machine holds.

const hello: AgentHello = {
	v: 1,
	release: "1.0.0-test",
	machineId: "0123456789abcdef0123456789abcdef",
	role: "worker",
};
const info = async () => ({
	hostName: "box-2",
	os: "Debian",
	kernel: "6",
	uptimeSeconds: 1,
	threads: 1,
	memoryBytes: 1,
	diskFreeBytes: 1,
	mac: null,
	address: null,
	docker: null,
});

/** One request on a control session. */
async function ask(vm: AgentVm, op: string, args: unknown) {
	const input = new PassThrough();
	const output = new PassThrough();
	const reader = new LineReader(output, AGENT_MAX_LINE_BYTES * 8);
	const done = runAgentSession({
		input,
		output,
		hello,
		ops: createAgentOps({
			info,
			now: () => 1,
			vm,
			volumeLocks: memoryLocks(),
		}),
		openTimeoutMs: 2000,
		log: () => {},
	});
	void done.then(() => output.end());
	const next = async (): Promise<Record<string, unknown>> => {
		const line = await reader.readLine();
		if (line === null) throw new Error("the session ended");
		return JSON.parse(line) as Record<string, unknown>;
	};
	await next();
	input.write(`${JSON.stringify({ kind: "control" })}\n`);
	input.write(`${JSON.stringify({ id: 1, op, args })}\n`);
	let line = await next();
	while ("event" in line) line = await next();
	input.end();
	return line;
}

const spec = (name: string, uuid: string, mac: string): DomainSpec => ({
	name,
	uuid,
	title: null,
	arch: "x86_64",
	accel: "kvm",
	preset: "linux",
	vcpus: 2,
	memoryMiB: 2048,
	maxMemoryMiB: 2048,
	firmware: { kind: "bios" },
	tpm: false,
	disks: [
		{
			target: "vda",
			bus: "virtio",
			pool: "neo-vms",
			volume: `${name}-disk0.qcow2`,
			format: "qcow2",
		},
	],
	cdroms: [],
	nics: [{ mac, model: "virtio", source: { kind: "bridge", bridge: "br0" } }],
	keymap: "en-us",
	video: "virtio",
	bootOrder: ["disk"],
	clipboard: true,
	createdAt: 1793000000000,
});

/** Two stopped machines, `fine` and `broken`; `broken` cannot be read when `breakIt` is set. */
async function twoMachines(breakIt: boolean) {
	const base = createMockVm({});
	for (const name of ["fine", "broken"]) {
		const head = qcow2Header({});
		await base.createVolume("neo-vms", `${name}-disk0.qcow2`, 1 << 20, "qcow2");
		await base.writeVolume(
			"neo-vms",
			`${name}-disk0.qcow2`,
			head.length,
			Readable.from([head]),
		);
	}
	await base.define(
		spec("fine", "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a71", "52:54:00:12:34:01"),
	);
	await base.define(
		spec("broken", "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a72", "52:54:00:12:34:02"),
	);
	const vm = {
		...base,
		definitions: async (name: string) => {
			if (breakIt && name === "broken")
				throw new NeoError("UNAVAILABLE", "libvirt is busy");
			return await base.definitions(name);
		},
	} as unknown as AgentVm;
	return { vm, base };
}

const code = (reply: Record<string, unknown>): string | undefined =>
	(reply.error as { code?: string } | undefined)?.code;

describe("a machine that cannot be read refuses only what it can matter for (m-L)", () => {
	test("control: with every machine readable the same calls go through", async () => {
		const { vm } = await twoMachines(false);
		expect(
			(await ask(vm, "vm.power", { name: "fine", action: "start" })).ok,
		).toBe(true);
		expect(
			(
				await ask(vm, "vm.volume.create", {
					pool: "neo-vms",
					name: "fresh.qcow2",
					capacityBytes: 1 << 20,
					format: "qcow2",
				})
			).ok,
		).toBe(true);
	});

	test("an operation on another machine goes through", async () => {
		const { vm, base } = await twoMachines(true);
		const started = await ask(vm, "vm.power", {
			name: "fine",
			action: "start",
		});
		expect(started.ok, JSON.stringify(started)).toBe(true);
		expect((await base.get("fine"))?.state).toBe("running");
		// the unreadable machine itself is refused, not guessed at
		const own = await ask(vm, "vm.power", { name: "broken", action: "start" });
		expect(own.ok).toBe(false);
		expect(code(own)).toBe("UNAVAILABLE");
	});

	test("an operation on a volume, a define and a question who holds a volume are refused, naming the machine", async () => {
		const { vm, base } = await twoMachines(true);
		const refused = [
			await ask(vm, "vm.volume.create", {
				pool: "neo-vms",
				name: "fresh.qcow2",
				capacityBytes: 1 << 20,
				format: "qcow2",
			}),
			await ask(vm, "vm.volume.delete", {
				pool: "neo-vms",
				name: "fine-disk0.qcow2",
			}),
			await ask(vm, "vm.volume.holders", {
				pool: "neo-vms",
				name: "fine-disk0.qcow2",
			}),
		];
		for (const reply of refused) {
			expect(reply.ok, JSON.stringify(reply)).toBe(false);
			expect(code(reply)).toBe("UNAVAILABLE");
			expect(JSON.stringify(reply)).toContain("broken");
		}
		const names = (await base.volumes("neo-vms")).map((v) => v.name);
		expect(names).not.toContain("fresh.qcow2");
		expect(names).toContain("fine-disk0.qcow2");
	});

	test("who owns the UEFI file of a name: answered when every machine can be read, refused when one that may own it cannot", async () => {
		const who = {
			name: "fresh",
			uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a79",
		};
		const { vm } = await twoMachines(false);
		const free = await ask(vm, "vm.firmware.holders", who);
		expect(free.result, JSON.stringify(free)).toEqual({ machines: [] });
		const held = await ask(vm, "vm.firmware.holders", { ...who, name: "fine" });
		expect(held.result).toEqual({ machines: ["fine"] });
		const unsure = await ask(
			(await twoMachines(true)).vm,
			"vm.firmware.holders",
			who,
		);
		expect(code(unsure)).toBe("UNAVAILABLE");
		expect(JSON.stringify(unsure)).toContain("broken");
	});

	test("the scratch copy of a backup can be asked about and removed (a name of exactly its form), another name cannot (review I-2)", async () => {
		const { vm, base } = await twoMachines(true);
		const scratch = "neo-backup-abcdefghijkl-vda.qcow2";
		const lookalike = "neo-backup-abcdefghijkl-vda.qcow2.old";
		for (const name of [scratch, lookalike])
			await base.createVolume("neo-vms", name, 1 << 20, "qcow2");
		const asked = await ask(vm, "vm.volume.holders", {
			pool: "neo-vms",
			name: scratch,
		});
		expect(asked.ok, JSON.stringify(asked)).toBe(true);
		const removed = await ask(vm, "vm.volume.delete", {
			pool: "neo-vms",
			name: scratch,
		});
		expect(removed.ok, JSON.stringify(removed)).toBe(true);
		const other = await ask(vm, "vm.volume.delete", {
			pool: "neo-vms",
			name: lookalike,
		});
		expect(other.ok).toBe(false);
		expect(code(other)).toBe("UNAVAILABLE");
		const names = (await base.volumes("neo-vms")).map((v) => v.name);
		expect(names).not.toContain(scratch);
		expect(names).toContain(lookalike);
	});

	test("a volume named like a scratch copy that a readable machine holds is refused, with a broken machine beside it (review m-1)", async () => {
		const { vm, base } = await twoMachines(true);
		const scratch = "neo-backup-abcdefghijkl-vda.qcow2";
		const head = qcow2Header({});
		await base.createVolume("neo-vms", scratch, 1 << 20, "qcow2");
		await base.writeVolume(
			"neo-vms",
			scratch,
			head.length,
			Readable.from([head]),
		);
		// an old machine whose disk was named so before the rule that forbids such names
		const held = spec(
			"held",
			"6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a73",
			"52:54:00:12:34:03",
		);
		await base.define({
			...held,
			disks: held.disks.map((d) => ({ ...d, volume: scratch })),
		});
		const removed = await ask(vm, "vm.volume.delete", {
			pool: "neo-vms",
			name: scratch,
		});
		expect(removed.ok).toBe(false);
		expect(code(removed)).toBe("CONFLICT");
		expect(JSON.stringify(removed)).toContain("held");
		expect((await base.volumes("neo-vms")).map((v) => v.name)).toContain(
			scratch,
		);
	});
});
