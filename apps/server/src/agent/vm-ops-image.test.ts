import { PassThrough } from "node:stream";
import {
	buildDomainXml,
	createMockVm,
	type DomainSpec,
	LineReader,
	qcow2Header,
	type VmDriver,
} from "@neo/host";
import { AGENT_MAX_LINE_BYTES, type AgentHello } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createAgentOps } from "./ops.js";
import { runAgentSession } from "./session.js";

// N-1: the volumes of a box are written by box 1, which may have been taken over. A qcow2 header names other files (a backing file, a
// data file); libvirt runs as root and opens them for a disk whose definition does not say otherwise. Every way a disk gets
// defined, and every copy of one, looks at the header first. A snapshot overlay whose base is in the pool keeps working.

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

function start(vm: VmDriver) {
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
	const next = async (): Promise<Record<string, unknown>> => {
		const line = await reader.readLine();
		if (line === null) throw new Error("the session ended");
		return JSON.parse(line) as Record<string, unknown>;
	};
	return {
		input,
		next,
		send: (value: unknown) => input.write(`${JSON.stringify(value)}\n`),
	};
}

/** An operation of mode `call` (its own session). */
async function call(vm: VmDriver, op: string, args: unknown) {
	const s = start(vm);
	await s.next();
	s.send({ kind: "call", op, args });
	const reply = await s.next();
	s.input.end();
	return reply;
}

/** An operation of the default mode: a request on a control session. */
async function ask(vm: VmDriver, op: string, args: unknown) {
	const s = start(vm);
	await s.next();
	s.send({ kind: "control" });
	s.send({ id: 1, op, args });
	let line = await s.next();
	while ("event" in line) line = await s.next();
	s.input.end();
	return line;
}

const POOL = "/var/lib/libvirt/images/neo-vms";
const spec: DomainSpec = {
	name: "dev-box",
	uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70",
	title: null,
	arch: "x86_64",
	accel: "kvm",
	preset: "linux",
	vcpus: 2,
	memoryMiB: 2048,
	maxMemoryMiB: 2048,
	firmware: { kind: "uefi", secureBoot: false },
	tpm: false,
	disks: [
		{
			target: "vda",
			bus: "virtio",
			pool: "neo-vms",
			volume: "dev-box-disk0.qcow2",
			format: "qcow2",
		},
	],
	cdroms: [],
	nics: [
		{
			mac: "52:54:00:12:34:56",
			model: "virtio",
			source: { kind: "bridge", bridge: "br0" },
		},
	],
	keymap: "en-us",
	video: "virtio",
	bootOrder: ["disk"],
	clipboard: true,
	createdAt: 1793000000000,
};

/** A mock box with the machine's disk written as box 1 would write it, and a record of what the driver was asked to define. */
async function box(header: Buffer, extra: Record<string, Buffer> = {}) {
	const calls: string[] = [];
	const base = createMockVm();
	const put = async (name: string, head: Buffer) => {
		await base.createVolume("neo-vms", name, 1 << 20, "qcow2");
		await base.writeVolume(
			"neo-vms",
			name,
			head.length,
			(await import("node:stream")).Readable.from([head]),
		);
	};
	await put("dev-box-disk0.qcow2", header);
	for (const [name, head] of Object.entries(extra)) await put(name, head);
	const vm = {
		...base,
		define: async (s: DomainSpec) => {
			calls.push("define");
			await base.define(s);
		},
		defineXml: async (xml: string, mode: "create" | "replace") => {
			calls.push(`defineXml ${mode}`);
			return await base.defineXml(xml, mode);
		},
		revertSafetySnapshot: async (n: string, id: string, xml: string) => {
			calls.push("revert");
			await base.revertSafetySnapshot(n, id, xml);
		},
		cloneVolume: async (pool: "neo-vms", from: string, to: string) => {
			calls.push("clone");
			await base.cloneVolume(pool, from, to);
		},
		convertVolume: async (...args: Parameters<VmDriver["convertVolume"]>) => {
			calls.push("convert");
			await base.convertVolume(...args);
		},
	} as unknown as VmDriver;
	return { vm, calls, base };
}

const outside = qcow2Header({ backing: "/etc/hostname", backingFormat: "raw" });
const dataFile = qcow2Header({ dataFile: "/etc/shadow" });
const good = buildDomainXml(spec);

describe("a crafted image header never reaches libvirt", () => {
	for (const [what, header] of [
		["a backing file elsewhere on the box", outside],
		["an external data file", dataFile],
	] as const) {
		test(`${what}: vm.definexml (create and replace), vm.safety.revert and vm.define refuse, the driver is not asked`, async () => {
			const { vm, calls } = await box(header);
			for (const mode of ["create", "replace"] as const) {
				const reply = await ask(vm, "vm.definexml", { xml: good, mode });
				expect(reply.ok, mode).toBe(false);
				expect((reply.error as { code: string }).code).toBe("INVALID");
			}
			const revert = await call(vm, "vm.safety.revert", {
				name: "dev-box",
				id: "0123456789ab",
				savedXml: good,
			});
			expect(revert.ok).toBe(false);
			const define = await ask(vm, "vm.define", { spec });
			expect(define.ok).toBe(false);
			expect((define.error as { code: string }).code).toBe("INVALID");
			expect(calls).toEqual([]);
		});

		test(`${what}: clone and convert of the volume refuse`, async () => {
			const { vm, calls } = await box(header);
			const clone = await call(vm, "vm.volume.clone", {
				pool: "neo-vms",
				from: "dev-box-disk0.qcow2",
				to: "copy.qcow2",
			});
			expect(clone.ok).toBe(false);
			const convert = await call(vm, "vm.volume.convert", {
				from: { pool: "neo-vms", volume: "dev-box-disk0.qcow2" },
				to: { pool: "neo-vms", volume: "copy.qcow2", format: "qcow2" },
			});
			expect(convert.ok).toBe(false);
			expect(calls).toEqual([]);
		});
	}

	test("a volume written with such a header is refused at the write and removed again", async () => {
		const vm = createMockVm();
		await vm.createVolume("neo-vms", "w.qcow2", 1 << 20, "qcow2");
		const s = start(vm);
		await s.next();
		s.send({
			kind: "stream",
			op: "vm.volume.write",
			args: { pool: "neo-vms", name: "w.qcow2", bytes: outside.length },
		});
		expect(await s.next()).toEqual({ ok: true, result: null });
		s.input.write(outside);
		const line = await s.next();
		s.input.end();
		expect(line).toMatchObject({ failed: { code: "INVALID" } });
		expect((await vm.volumes("neo-vms")).map((v) => v.name)).not.toContain(
			"w.qcow2",
		);
	});

	test("a disk that is not qcow2 or raw (a vmdk descriptor names extents) is refused by the audit", async () => {
		const { vm, calls } = await box(qcow2Header({}));
		const xml = good.replace("type='qcow2'", "type='vmdk'");
		expect(xml).not.toBe(good);
		const reply = await ask(vm, "vm.definexml", { xml, mode: "create" });
		expect(reply.ok).toBe(false);
		expect(calls).toEqual([]);
	});
});

describe("what keeps working", () => {
	test("a plain image and a snapshot overlay on a base of the pool are defined and copied", async () => {
		const { vm, calls } = await box(
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
			{ "base.qcow2": qcow2Header({}) },
		);
		expect(
			(await ask(vm, "vm.definexml", { xml: good, mode: "create" })).ok,
		).toBe(true);
		expect(
			(
				await call(vm, "vm.volume.clone", {
					pool: "neo-vms",
					from: "dev-box-disk0.qcow2",
					to: "copy.qcow2",
				})
			).ok,
		).toBe(true);
		expect(calls).toEqual(["defineXml create", "clone"]);
	});

	test("a good volume is written", async () => {
		const vm = createMockVm();
		await vm.createVolume("neo-vms", "w.qcow2", 1 << 20, "qcow2");
		const head = qcow2Header({});
		const s = start(vm);
		await s.next();
		s.send({
			kind: "stream",
			op: "vm.volume.write",
			args: { pool: "neo-vms", name: "w.qcow2", bytes: head.length },
		});
		await s.next();
		s.input.write(head);
		expect(await s.next()).toEqual({ done: true });
		s.input.end();
	});
});

describe("the bridge of an adapter is one the box has", () => {
	const onBridge = (bridge: string) =>
		buildDomainXml({
			...spec,
			nics: [
				{
					mac: "52:54:00:12:34:56",
					model: "virtio",
					source: { kind: "bridge", bridge },
				},
			],
		});

	test("a machine on the box's own bridge is defined, a bridge the box does not have is refused", async () => {
		const { vm, calls, base } = await box(qcow2Header({}));
		const caps = await base.capabilities();
		const lan = {
			...vm,
			capabilities: async () => ({ ...caps, bridges: ["lan1"] }),
		} as unknown as VmDriver;
		const ok = await ask(lan, "vm.definexml", {
			xml: onBridge("lan1"),
			mode: "create",
		});
		expect(ok.ok).toBe(true);
		for (const other of ["br0", "lan2"]) {
			const refused = await ask(lan, "vm.definexml", {
				xml: onBridge(other),
				mode: "replace",
			});
			expect(refused.ok, other).toBe(false);
			expect((refused.error as { code: string }).code).toBe("INVALID");
		}
		expect(calls).toEqual(["defineXml create"]);
	});
});
