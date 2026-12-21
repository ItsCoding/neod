import { PassThrough } from "node:stream";
import { createMockVm, LineReader, type VmDriver } from "@neo/host";
import {
	AGENT_MAX_LINE_BYTES,
	type AgentHello,
	NeoError,
	VM_EVENT_TOPIC,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createAgentOps } from "./ops.js";
import { runAgentSession } from "./session.js";

// The `vm.*` operations as box 1 could send them if it did not check its own arguments: every refusal is the agent's own.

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
});

function start(vm: VmDriver | undefined) {
	const input = new PassThrough();
	const output = new PassThrough();
	const reader = new LineReader(output, AGENT_MAX_LINE_BYTES * 8);
	const done = runAgentSession({
		input,
		output,
		hello,
		ops: createAgentOps({ info, now: () => 1, vm }),
		openTimeoutMs: 2000,
		log: () => {},
	});
	void done.then(() => output.end());
	const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);
	const next = async (): Promise<Record<string, unknown>> => {
		const line = await reader.readLine();
		if (line === null) throw new Error("the session ended");
		return JSON.parse(line) as Record<string, unknown>;
	};
	return { input, output, send, next, done };
}

/** One request on a control session: the answer's `ok`, and its `error` or `result`. */
async function ask(
	vm: VmDriver | undefined,
	op: string,
	args: unknown,
): Promise<Record<string, unknown>> {
	const s = start(vm);
	await s.next();
	s.send({ kind: "control" });
	s.send({ id: 1, op, args });
	let line = await s.next();
	while ("event" in line) line = await s.next();
	s.input.end();
	return line;
}

const errorOf = (reply: Record<string, unknown>) =>
	reply.error as { code: string; message: string };

describe("what the agent refuses", () => {
	const vm = createMockVm();

	test.each([
		["a pool that does not exist", "vm.volumes", { pool: "neo-other" }],
		["a pool with a path in it", "vm.volumes", { pool: "../neo-vms" }],
		["a path in a machine name", "vm.get", { name: "../etc/passwd" }],
		["an option as a machine name", "vm.retire", { name: "-x" }],
		[
			"a path in a volume name",
			"vm.volume.delete",
			{ pool: "neo-vms", name: "../x.qcow2" },
		],
		[
			"a field the operation does not have (a host file)",
			"vm.power",
			{ name: "dev-debian-01", action: "start", file: "/etc/shadow" },
		],
	])("%s is INVALID", async (_what, op, args) => {
		// a request op on the control session; `vm.disk.expand` is a call, so it is unknown there
		const reply = await ask(vm, op, args);
		expect(reply.ok).toBe(false);
		expect(["INVALID"]).toContain(errorOf(reply).code);
	});

	test("a disk target with a second word is INVALID on a call session", async () => {
		const s = start(vm);
		await s.next();
		s.send({
			kind: "call",
			op: "vm.disk.expand",
			args: { name: "dev-debian-01", target: "vda --shrink", newBytes: 1 },
		});
		const reply = await s.next();
		expect(reply.ok).toBe(false);
		expect(errorOf(reply).code).toBe("INVALID");
	});

	test("an NAS pool is refused with a clear text, whichever call names it", async () => {
		const reply = await ask(vm, "vm.volumes", { pool: "neo-nas" });
		expect(errorOf(reply)).toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("NAS"),
		});
		const create = await ask(vm, "vm.volume.create", {
			pool: "neo-nas-0a1b2c3d",
			name: "x.img",
			capacityBytes: 1,
			format: "raw",
		});
		expect(errorOf(create).code).toBe("UNAVAILABLE");
		const cd = await ask(vm, "vm.cdrom.set", {
			name: "dev-debian-01",
			target: null,
			image: { pool: "neo-nas", volume: "x.iso" },
		});
		expect(errorOf(cd).code).toBe("UNAVAILABLE");
	});

	test("a definition with a DOCTYPE is refused before the driver sees it", async () => {
		const reply = await ask(vm, "vm.definexml", {
			xml: '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><domain/>',
			mode: "create",
		});
		expect(errorOf(reply).code).toBe("INVALID");
	});

	test("an answer over the line limit is an error, not a cut line", async () => {
		const big = {
			...createMockVm(),
			volumes: async () =>
				Array.from({ length: 4000 }, (_, i) => ({
					name: `v${i}${"x".repeat(250)}`,
					path: `/var/lib/libvirt/images/neo-vms/${"y".repeat(500)}`,
					format: "raw",
					capacityBytes: 1,
					allocationBytes: 1,
					mtime: null,
				})),
		} as unknown as VmDriver;
		const reply = await ask(big, "vm.volumes", { pool: "neo-vms" });
		expect(errorOf(reply)).toEqual({
			code: "INTERNAL",
			message: "The answer is too large",
		});
	});

	test("a result that does not fit its schema is an error", async () => {
		const odd = {
			...createMockVm(),
			capabilities: async () => ({ arch: "riscv" }),
		} as unknown as VmDriver;
		const reply = await ask(odd, "vm.capabilities", {});
		expect(errorOf(reply)).toEqual({
			code: "INTERNAL",
			message: "The agent produced an invalid result",
		});
	});

	test("what a driver says in an error stays on the box unless it is a NeoError", async () => {
		const leaky = {
			...createMockVm(),
			list: async () => {
				throw new Error("cannot open /var/lib/libvirt/secret-token-9");
			},
			stats: async () => {
				throw new NeoError("CONFLICT", "libvirt is busy");
			},
		} as unknown as VmDriver;
		const hidden = await ask(leaky, "vm.list", {});
		expect(JSON.stringify(hidden)).not.toContain("secret-token");
		expect(errorOf(hidden).code).toBe("INTERNAL");
		expect(errorOf(await ask(leaky, "vm.stats", {}))).toEqual({
			code: "CONFLICT",
			message: "libvirt is busy",
		});
	});

	test("a box without libvirt answers UNAVAILABLE", async () => {
		const reply = await ask(undefined, "vm.list", {});
		expect(errorOf(reply).code).toBe("UNAVAILABLE");
	});
});

describe("what the agent answers", () => {
	test("a machine is listed by the driver of the box", async () => {
		const reply = await ask(createMockVm(), "vm.list", {});
		expect(reply.ok).toBe(true);
		expect((reply.result as { name: string }[]).map((m) => m.name)).toContain(
			"dev-debian-01",
		);
	});

	test("the events of the driver arrive on the control session", async () => {
		const vm = createMockVm();
		const s = start(vm);
		await s.next();
		s.send({ kind: "control" });
		s.send({ id: 1, op: "vm.power", args: { name: "haos", action: "start" } });
		const lines: Record<string, unknown>[] = [];
		while (lines.length < 2) lines.push(await s.next());
		s.input.end();
		const event = lines.find((l) => "event" in l) as {
			event: { topic: string; data: { type: string; name: string } };
		};
		expect(event.event.topic).toBe(VM_EVENT_TOPIC);
		expect(event.event.data).toMatchObject({ type: "domain", name: "haos" });
	});

	test("a write that is cut short says so on the line after the bytes", async () => {
		const vm = createMockVm();
		await vm.createVolume("neo-vms", "w.img", 1024, "raw");
		const s = start(vm);
		await s.next();
		s.send({
			kind: "stream",
			op: "vm.volume.write",
			args: { pool: "neo-vms", name: "w.img", bytes: 100 },
		});
		expect(await s.next()).toEqual({ ok: true, result: null });
		s.input.write("only ten b");
		s.input.end();
		const line = await s.next();
		expect(line).toMatchObject({ failed: { code: "UNAVAILABLE" } });
	});
});
