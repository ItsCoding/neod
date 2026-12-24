import { PassThrough, Readable } from "node:stream";
import {
	buildDomainXml,
	createMockVm,
	type DomainSpec,
	LineReader,
	type MockVmOptions,
	qcow2Header,
	type VmDriver,
	type VolumeClaim,
} from "@neo/host";
import { AGENT_MAX_LINE_BYTES, type AgentHello } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createAgentOps } from "./ops.js";
import type { AgentVm } from "./safe-write.js";
import { runAgentSession } from "./session.js";
import { createVmHandlers } from "./vm-ops.js";
import { memoryLocks, type VolumeLocks } from "./volume-locks.js";

// N-1, C-1: the volumes of a box are written by box 1, which may have been taken over, and a raw disk by its guest. An image header names
// other files (a backing file, a data file, extents); libvirt runs as root and opens them for a disk whose definition does not say
// otherwise, and its volume operations decide the format by the content. So the format is always the one declared (FORMATS in
// vm-ops.ts): what is said to be qcow2 is looked at right before it is opened, what is said to be raw never. A snapshot overlay whose
// base is in the pool keeps working, and so does a raw disk whatever its guest wrote into it.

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

function start(vm: AgentVm, volumeLocks: VolumeLocks = memoryLocks()) {
	const input = new PassThrough();
	const output = new PassThrough();
	const reader = new LineReader(output, AGENT_MAX_LINE_BYTES * 8);
	const done = runAgentSession({
		input,
		output,
		hello,
		ops: createAgentOps({ info, now: () => 1, vm, volumeLocks }),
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
async function call(
	vm: AgentVm,
	op: string,
	args: unknown,
	locks?: VolumeLocks,
) {
	const s = start(vm, locks);
	await s.next();
	s.send({ kind: "call", op, args });
	const reply = await s.next();
	s.input.end();
	return reply;
}

/** An operation of the default mode: a request on a control session. */
async function ask(
	vm: AgentVm,
	op: string,
	args: unknown,
	locks?: VolumeLocks,
) {
	const s = start(vm, locks);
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
async function box(
	header: Buffer,
	extra: Record<string, Buffer> = {},
	mock: MockVmOptions = {},
) {
	const calls: string[] = [];
	const base = createMockVm(mock);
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
		cloneVolume: async (...args: Parameters<VmDriver["cloneVolume"]>) => {
			calls.push(`clone ${args[3]}`);
			await base.cloneVolume(...args);
		},
		convertVolume: async (...args: Parameters<VmDriver["convertVolume"]>) => {
			calls.push(`convert ${args[0].format}`);
			await base.convertVolume(...args);
		},
		resizeVolume: async (...args: Parameters<VmDriver["resizeVolume"]>) => {
			calls.push(`resize ${args[3]}`);
			await base.resizeVolume(...args);
		},
	} as unknown as AgentVm;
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
				format: "qcow2",
			});
			expect(clone.ok).toBe(false);
			const convert = await call(vm, "vm.volume.convert", {
				from: {
					pool: "neo-vms",
					volume: "dev-box-disk0.qcow2",
					format: "qcow2",
				},
				to: { pool: "neo-vms", volume: "copy.qcow2", format: "qcow2" },
			});
			expect(convert.ok).toBe(false);
			expect(calls).toEqual([]);
		});
	}

	// The write is not where the header is judged any more: what lands is data until something opens it with a format (a restore of a
	// raw disk whose guest wrote such a header must come through). Opened as qcow2 it is refused; as raw it is data.
	test("a volume sent with such a header is written as data; opened as qcow2 it is refused, as raw it is not looked at", async () => {
		const { vm, calls } = await box(qcow2Header({}));
		await vm.createVolume("neo-vms", "w.img", 1 << 20, "raw");
		const s = start(vm);
		await s.next();
		s.send({
			kind: "stream",
			op: "vm.volume.write",
			args: { pool: "neo-vms", name: "w.img", bytes: outside.length },
		});
		expect(await s.next()).toEqual({ ok: true, result: null });
		s.input.write(outside);
		expect(await s.next()).toEqual({ done: true });
		s.input.end();
		const onIt = (format: "qcow2" | "raw") =>
			buildDomainXml({
				...spec,
				disks: [{ ...spec.disks[0], volume: "w.img", format }] as never,
			});
		const asQcow2 = await ask(vm, "vm.definexml", {
			xml: onIt("qcow2"),
			mode: "create",
		});
		expect((asQcow2.error as { code: string }).code).toBe("INVALID");
		expect(calls).toEqual([]);
		expect(
			(await ask(vm, "vm.definexml", { xml: onIt("raw"), mode: "create" })).ok,
		).toBe(true);
		expect(calls).toEqual(["defineXml create"]);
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
	test("a plain image and a snapshot overlay on a base of the pool are defined, and a free overlay is copied", async () => {
		const { vm, calls } = await box(
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
			{
				"base.qcow2": qcow2Header({}),
				"spare.qcow2": qcow2Header({
					backing: `${POOL}/base.qcow2`,
					backingFormat: "qcow2",
				}),
			},
		);
		expect(
			(await ask(vm, "vm.definexml", { xml: good, mode: "create" })).ok,
		).toBe(true);
		expect(
			(
				await call(vm, "vm.volume.clone", {
					pool: "neo-vms",
					from: "spare.qcow2",
					to: "copy.qcow2",
					format: "qcow2",
				})
			).ok,
		).toBe(true);
		expect(calls).toEqual(["defineXml create", "clone qcow2"]);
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
		} as unknown as AgentVm;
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

// C-1, I-1: content never decides a format. Whatever box 1 or a guest wrote into a volume, an operation on it goes by the format it is
// said to have; what is said to be qcow2 must be a clean qcow2 image, what is said to be raw is copied, converted and resized as raw.
describe("the declared format decides, never the content (C-1, I-1)", () => {
	const MIB = 1 << 20;
	const hostile = qcow2Header({
		backing: "/etc/hostname",
		backingFormat: "raw",
	});
	const HEADS: Record<string, Buffer> = {
		"a qcow2 header naming another file": hostile,
		"a qcow2 header with a data file": dataFile,
		"a QED header": Buffer.concat([
			Buffer.from("QED\0", "latin1"),
			Buffer.alloc(124),
		]),
		"a VMDK header": Buffer.concat([
			Buffer.from("KDMV", "latin1"),
			Buffer.alloc(124),
		]),
		"a COW header": Buffer.concat([
			Buffer.from("OOOM\0\0\0\x02/etc/hostname", "latin1"),
			Buffer.alloc(1100),
		]),
		"a qcow version 1 header": (() => {
			const head = qcow2Header({});
			head.writeUInt32BE(1, 4);
			return head;
		})(),
	};

	async function openWrite(
		vm: AgentVm,
		name: string,
		bytes: number,
		locks?: VolumeLocks,
	) {
		const s = start(vm, locks);
		await s.next();
		s.send({
			kind: "stream",
			op: "vm.volume.write",
			args: { pool: "neo-vms", name, bytes },
		});
		return { s, first: await s.next() };
	}

	async function write(vm: AgentVm, name: string, data: Buffer) {
		const w = await openWrite(vm, name, data.length);
		w.s.input.write(data);
		const answer = await w.s.next();
		w.s.input.end();
		return answer;
	}

	const until = async (done: () => boolean) => {
		for (let i = 0; i < 200 && !done(); i++)
			await new Promise((ok) => setTimeout(ok, 5));
		expect(done()).toBe(true);
	};

	test.each(Object.keys(HEADS))(
		"a free volume that holds %s: written as data, copied, converted and grown as raw; refused as qcow2, the driver not asked",
		async (what) => {
			const { vm, calls } = await box(qcow2Header({}));
			await vm.createVolume("neo-vms", "free.img", MIB, "raw");
			expect(await write(vm, "free.img", HEADS[what] as Buffer)).toEqual({
				done: true,
			});
			for (const [op, args] of [
				[
					"vm.volume.clone",
					{ pool: "neo-vms", from: "free.img", to: "a.qcow2", format: "qcow2" },
				],
				[
					"vm.volume.convert",
					{
						from: { pool: "neo-vms", volume: "free.img", format: "qcow2" },
						to: { pool: "neo-vms", volume: "b.img", format: "raw" },
					},
				],
			] as const) {
				const reply = await call(vm, op, args);
				expect((reply.error as { code: string }).code, op).toBe("INVALID");
			}
			const resize = await ask(vm, "vm.volume.resize", {
				pool: "neo-vms",
				name: "free.img",
				capacityBytes: 2 * MIB,
				format: "qcow2",
			});
			expect((resize.error as { code: string }).code).toBe("INVALID");
			expect(calls).toEqual([]);
			// as raw: the driver is asked, with raw (and the mock, like the real driver, handles such a volume as bytes)
			expect(
				(
					await call(vm, "vm.volume.clone", {
						pool: "neo-vms",
						from: "free.img",
						to: "copy.img",
						format: "raw",
					})
				).ok,
			).toBe(true);
			expect(
				(
					await call(vm, "vm.volume.convert", {
						from: { pool: "neo-vms", volume: "free.img", format: "raw" },
						to: { pool: "neo-vms", volume: "conv.img", format: "raw" },
					})
				).ok,
			).toBe(true);
			expect(
				(
					await ask(vm, "vm.volume.resize", {
						pool: "neo-vms",
						name: "free.img",
						capacityBytes: 2 * MIB,
						format: "raw",
					})
				).ok,
			).toBe(true);
			expect(calls).toEqual(["clone raw", "convert raw", "resize raw"]);
		},
	);

	test("a disk of a machine that is not stopped is not copied or resized here (CONFLICT); a stopped machine's disk is, as box 1 says", async () => {
		const { vm, base, calls } = await box(qcow2Header({}));
		await base.define(spec);
		await base.power("dev-box", "start");
		const clone = {
			pool: "neo-vms",
			from: "dev-box-disk0.qcow2",
			to: "copy.qcow2",
			format: "qcow2",
		};
		expect(
			((await call(vm, "vm.volume.clone", clone)).error as { code: string })
				.code,
		).toBe("CONFLICT");
		const resize = await ask(vm, "vm.volume.resize", {
			pool: "neo-vms",
			name: "dev-box-disk0.qcow2",
			capacityBytes: 4 * MIB,
			format: "qcow2",
		});
		expect((resize.error as { code: string }).code).toBe("CONFLICT");
		expect(calls).toEqual([]);
		await base.power("dev-box", "forceOff");
		expect((await call(vm, "vm.volume.clone", clone)).ok).toBe(true);
		expect(calls).toEqual(["clone qcow2"]);
	});

	// a stopped machine's raw disk, written by its guest: copied as raw, never taken for the image it looks like
	test("a stopped machine's raw disk that holds a qcow2 header is copied as raw; said to be qcow2 it is refused", async () => {
		const { vm, base, calls } = await box(hostile);
		await base.define({
			...spec,
			disks: spec.disks.map((d) => ({ ...d, format: "raw" as const })),
		});
		const clone = (format: string) =>
			call(vm, "vm.volume.clone", {
				pool: "neo-vms",
				from: "dev-box-disk0.qcow2",
				to: "copy.img",
				format,
			});
		expect(((await clone("qcow2")).error as { code: string }).code).toBe(
			"INVALID",
		);
		expect((await clone("raw")).ok).toBe(true);
		expect(calls).toEqual(["clone raw"]);
	});

	const second = (disk: string, format: "qcow2" | "raw") =>
		buildDomainXml({
			...spec,
			name: "second",
			uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a71",
			nics: [{ ...spec.nics[0], mac: "52:54:00:12:34:57" }] as never,
			disks: [{ ...spec.disks[0], volume: disk, format }] as never,
		});

	// a guest writes its raw disk: if that disk were also read as a qcow2 header by another machine, the guest would decide what it names
	test("a raw disk of one machine is never opened as qcow2 by another, in either order; as a raw base it may be", async () => {
		const overQcow2 = qcow2Header({
			backing: `${POOL}/dev-box-disk0.qcow2`,
			backingFormat: "qcow2",
		});
		const overRaw = qcow2Header({
			backing: `${POOL}/dev-box-disk0.qcow2`,
			backingFormat: "raw",
		});
		// first the raw disk, then a chain that would read it as qcow2
		const one = await box(qcow2Header({}), {
			"over.qcow2": overQcow2,
			"onraw.qcow2": overRaw,
		});
		await one.base.define({
			...spec,
			disks: spec.disks.map((d) => ({ ...d, format: "raw" as const })),
		});
		const refused = await ask(one.vm, "vm.definexml", {
			xml: second("over.qcow2", "qcow2"),
			mode: "create",
		});
		expect((refused.error as { code: string }).code).toBe("INVALID");
		expect(
			(
				await ask(one.vm, "vm.definexml", {
					xml: second("onraw.qcow2", "qcow2"),
					mode: "create",
				})
			).ok,
		).toBe(true);
		// first the chain, then the raw disk
		const two = await box(qcow2Header({}), { "over.qcow2": overQcow2 });
		await two.base.defineXml(second("over.qcow2", "qcow2"), "create");
		const raw = await ask(two.vm, "vm.definexml", {
			xml: buildDomainXml({
				...spec,
				disks: spec.disks.map((d) => ({ ...d, format: "raw" as const })),
			}),
			mode: "create",
		});
		expect((raw.error as { code: string }).code).toBe("INVALID");
		expect(two.calls).toEqual([]);
	});

	// the look at a chain and the open that follows are not split by a write to a base the look found
	test("the bases of a chain are locked from the look to the define: a write to one is turned away meanwhile, and refused afterwards", async () => {
		const { vm } = await box(
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
			{ "base.qcow2": qcow2Header({}) },
		);
		const locks = memoryLocks({ waitMs: 100, pollMs: 10 });
		let entered = false;
		let release = (): void => {};
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const slow = {
			...vm,
			defineXml: async (xml: string, mode: "create" | "replace") => {
				entered = true;
				await gate;
				return await vm.defineXml(xml, mode);
			},
		} as unknown as AgentVm;
		const defining = ask(
			slow,
			"vm.definexml",
			{ xml: good, mode: "create" },
			locks,
		);
		await until(() => entered);
		const meanwhile = await openWrite(slow, "base.qcow2", 100, locks);
		meanwhile.s.input.write(Buffer.alloc(100));
		expect(await meanwhile.s.next()).toMatchObject({
			failed: { code: "UNAVAILABLE" },
		});
		meanwhile.s.input.end();
		release();
		expect((await defining).ok).toBe(true);
		const after = await openWrite(slow, "base.qcow2", 100, locks);
		after.s.input.write(Buffer.alloc(100));
		expect(await after.s.next()).toMatchObject({
			failed: { code: "CONFLICT" },
		});
		after.s.input.end();
	});

	// a stopped machine's disk is resized by what its definition says; its guest must not run (and write the disk) in between
	test("a machine is not started while an operation on its disks runs: the start waits, then gives up", async () => {
		const { vm, base } = await box(qcow2Header({}));
		await base.define(spec);
		const locks = memoryLocks({ waitMs: 100, pollMs: 10 });
		let entered = false;
		let release = (): void => {};
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const slow = {
			...vm,
			expandDisk: async () => {
				entered = true;
				await gate;
			},
		} as unknown as AgentVm;
		const expanding = call(
			slow,
			"vm.disk.expand",
			{ name: "dev-box", target: "vda", newBytes: 4 * MIB },
			locks,
		);
		await until(() => entered);
		const started = await ask(
			slow,
			"vm.power",
			{ name: "dev-box", action: "start" },
			locks,
		);
		expect((started.error as { code: string }).code).toBe("UNAVAILABLE");
		release();
		expect((await expanding).ok).toBe(true);
		expect((await base.get("dev-box"))?.state).toBe("stopped");
	});

	test("a volume that a machine has is not written: the stream is answered CONFLICT and the volume keeps what it held", async () => {
		const states: Buffer[] = [];
		const { vm, base } = await box(
			qcow2Header({}),
			{},
			{
				onVolumeWrite: (_pool, _name, data) => states.push(Buffer.from(data)),
			},
		);
		await base.define(spec);
		states.length = 0;
		const w = await openWrite(vm, "dev-box-disk0.qcow2", 3 * MIB);
		expect(w.first).toEqual({ ok: true, result: null });
		w.s.input.write(hostile);
		expect(await w.s.next()).toMatchObject({ failed: { code: "CONFLICT" } });
		w.s.input.end();
		expect(states).toEqual([]);
	});

	test("a base that a machine's disk stands on is not written either", async () => {
		const { vm, base } = await box(
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
			{ "base.qcow2": qcow2Header({}) },
		);
		await base.define(spec);
		const w = await openWrite(vm, "base.qcow2", 100);
		expect(await w.s.next()).toMatchObject({ failed: { code: "CONFLICT" } });
		w.s.input.end();
	});

	test("two writes to one volume do not mix: the second one is turned away while the first runs", async () => {
		const { vm } = await box(qcow2Header({}), { "one.qcow2": qcow2Header({}) });
		const locks = memoryLocks({ waitMs: 100, pollMs: 10 });
		const a = await openWrite(vm, "one.qcow2", 3 * MIB, locks);
		a.s.input.write(Buffer.alloc(100));
		const b = await openWrite(vm, "one.qcow2", 100, locks);
		expect(b.first).toEqual({ ok: true, result: null });
		b.s.input.write(Buffer.alloc(100));
		expect(await b.s.next()).toMatchObject({ failed: { code: "UNAVAILABLE" } });
		b.s.input.end();
		a.s.input.end();
		await a.s.next();
	});

	// m-i: with no staged write there is no "too short" any more, and no step in which the volume looks like another format
	test("a write of no bytes onto a volume that holds a qcow2 header changes nothing; a write longer than a qcow2 volume's file lands whole", async () => {
		const { vm, base } = await box(qcow2Header({}));
		const before = await base.readVolume("neo-vms", "dev-box-disk0.qcow2");
		const was: Buffer[] = [];
		for await (const c of before.stream) was.push(c as Buffer);
		expect(await write(vm, "dev-box-disk0.qcow2", Buffer.alloc(0))).toEqual({
			done: true,
		});
		const after = await base.readVolume("neo-vms", "dev-box-disk0.qcow2");
		const now: Buffer[] = [];
		for await (const c of after.stream) now.push(c as Buffer);
		expect(Buffer.concat(now).equals(Buffer.concat(was))).toBe(true);
		const long = qcow2Header({ length: 3 * MIB });
		expect(await write(vm, "dev-box-disk0.qcow2", long)).toEqual({
			done: true,
		});
	});

	// what opens a disk as qcow2 looks at it right before, whatever got it there (box 1 wrote it while it was free, an older agent)
	describe("whatever opens a disk looks at its header again, right before", () => {
		const names = [
			"createSnapshot",
			"expandDisk",
			"safetySnapshot",
			"releaseSafetySnapshot",
			"revertSnapshot",
			"deleteSnapshot",
			"backupDisk",
			"power",
		] as const;
		const cases: Array<[string, string, unknown, "call" | "ask"]> = [
			["vm.power", "power", { name: "dev-box", action: "start" }, "ask"],
			[
				"vm.snapshot.create",
				"createSnapshot",
				{ name: "dev-box", snapshot: "s1", description: "", memory: false },
				"call",
			],
			[
				"vm.snapshot.revert",
				"revertSnapshot",
				{ name: "dev-box", snapshot: "s1" },
				"call",
			],
			[
				"vm.snapshot.delete",
				"deleteSnapshot",
				{ name: "dev-box", snapshot: "s1" },
				"call",
			],
			[
				"vm.disk.expand",
				"expandDisk",
				{ name: "dev-box", target: "vda", newBytes: 2 * MIB },
				"call",
			],
			[
				"vm.safety.snapshot",
				"safetySnapshot",
				{ name: "dev-box", id: "0123456789ab" },
				"call",
			],
			[
				"vm.safety.release",
				"releaseSafetySnapshot",
				{ name: "dev-box", id: "0123456789ab" },
				"call",
			],
			[
				"vm.backup.disk",
				"backupDisk",
				{
					name: "dev-box",
					target: "vda",
					id: "b1",
					quiesce: false,
					scratchDir: "/var/tmp/x",
				},
				"call",
			],
		];
		const spied = (vm: AgentVm, asked: string[]) =>
			({
				...vm,
				...Object.fromEntries(
					names.map((n) => [
						n,
						async () => {
							asked.push(n);
						},
					]),
				),
			}) as unknown as AgentVm;

		for (const [what, header] of Object.entries(HEADS))
			test.each(cases)(`${what}: %s`, async (op, method, args, how) => {
				const { vm, base } = await box(header);
				await base.define(spec);
				const asked: string[] = [];
				const guarded = spied(vm, asked);
				const reply =
					how === "ask"
						? await ask(guarded, op, args)
						: await call(guarded, op, args);
				expect(reply.ok, op).toBe(false);
				expect((reply.error as { code: string }).code).toBe("INVALID");
				expect(asked, `${method} was not asked`).toEqual([]);
			});

		test("with a clean disk the same calls go through", async () => {
			const { vm, base } = await box(qcow2Header({}));
			await base.define(spec);
			const asked: string[] = [];
			const guarded = spied(vm, asked);
			for (const [op, method, args, how] of cases) {
				const reply =
					how === "ask"
						? await ask(guarded, op, args)
						: await call(guarded, op, args);
				// (the stand-ins answer nothing, which some operations' replies do not allow: what counts is that the driver was asked)
				expect(
					(reply.error as { code?: string } | undefined)?.code,
					op,
				).not.toBe("INVALID");
				expect(asked.at(-1), op).toBe(method);
			}
			expect(asked.length).toBe(cases.length);
		});
	});

	// m-d: a guest can write whatever it likes into its own raw disk; the definition says how the disk is opened
	test("a raw disk whose content looks like a qcow2 header keeps its machine working: define, replace, revert, start", async () => {
		const rawSpec: DomainSpec = {
			...spec,
			disks: spec.disks.map((d) => ({ ...d, format: "raw" as const })),
		};
		const rawXml = buildDomainXml(rawSpec);
		expect(rawXml).toContain("type='raw'");
		const { vm, calls } = await box(hostile);
		for (const mode of ["create", "replace"] as const) {
			expect(
				(await ask(vm, "vm.definexml", { xml: rawXml, mode })).ok,
				mode,
			).toBe(true);
		}
		expect(
			(
				await call(vm, "vm.safety.revert", {
					name: "dev-box",
					id: "0123456789ab",
					savedXml: rawXml,
				})
			).ok,
		).toBe(true);
		expect(
			(await ask(vm, "vm.power", { name: "dev-box", action: "start" })).ok,
		).toBe(true);
		expect(calls.filter((c) => c === "revert")).toEqual(["revert"]);
		// the same bytes in a disk the definition calls qcow2 are still refused
		expect(
			(await ask(vm, "vm.definexml", { xml: good, mode: "replace" })).ok,
		).toBe(false);
	});
});

// HOLDINGS (C-1, I-1, I-2): a machine holds what every definition libvirt keeps for it names (snapshots, a managed save, the live one),
// the image library holds no qcow2, and a volume made for a machine is locked from before it exists until the machine has it.
describe("every definition libvirt keeps counts (HOLDINGS)", () => {
	const MIB = 1 << 20;
	const ctx = () =>
		({
			signal: new AbortController().signal,
			progress: () => {},
		}) as never;
	const fails = async (work: Promise<unknown>, code: string) =>
		await expect(work).rejects.toMatchObject({ code });

	/** `vm.volume.write` as box 1 sends it; the answer line after the bytes. */
	async function writeVia(
		handlers: ReturnType<typeof createVmHandlers>,
		name: string,
		data: Buffer,
	): Promise<unknown> {
		const signal = new AbortController().signal;
		const begun = await handlers["vm.volume.write"](
			{ pool: "neo-vms", name, bytes: data.length },
			{ signal } as never,
		);
		const input = new PassThrough();
		const output = new PassThrough();
		const lines: string[] = [];
		output.on("data", (chunk: Buffer) => lines.push(chunk.toString()));
		input.write(data);
		input.end();
		await begun.run({ input, output, signal });
		return JSON.parse(lines.join("").trim());
	}

	const moved = buildDomainXml({
		...spec,
		disks: spec.disks.map((d) => ({ ...d, volume: "n.qcow2" })),
	});
	const oldAsRaw = buildDomainXml({
		...spec,
		disks: spec.disks.map((d) => ({ ...d, format: "raw" as const })),
	});

	/** dev-box with a snapshot of its disk, then redefined onto a fresh volume: the old disk is named only by the snapshot. */
	async function snapshotThenMove() {
		const { vm, base } = await box(qcow2Header({}), {
			"n.qcow2": qcow2Header({}),
		});
		await base.define(spec);
		const asked: string[] = [];
		const spied = {
			...vm,
			revertSnapshot: async (n: string, s: string) => {
				asked.push("revert");
				await base.revertSnapshot(n, s);
			},
		} as AgentVm;
		const handlers = createVmHandlers(spied, memoryLocks());
		await handlers["vm.snapshot.create"](
			{ name: "dev-box", snapshot: "s1", description: "", memory: false },
			ctx(),
		);
		await handlers["vm.definexml"]({ xml: moved, mode: "replace" }, ctx());
		return { base, handlers, asked };
	}

	test("C-1: a disk only a snapshot's definition names is held: box 1 cannot write it, nor redefine it as raw", async () => {
		const { handlers, base } = await snapshotThenMove();
		expect(
			await writeVia(handlers, "dev-box-disk0.qcow2", outside),
		).toMatchObject({ failed: { code: "CONFLICT" } });
		await fails(
			handlers["vm.definexml"]({ xml: oldAsRaw, mode: "replace" }, ctx()),
			"INVALID",
		);
		expect(
			(await base.volumeHolders("neo-vms", "dev-box-disk0.qcow2")).sort(),
		).toEqual(["dev-box"]);
	});

	test("m-D: box 1 cannot remove a volume a machine holds, nor create one over a held name that is missing; a free one goes", async () => {
		const { handlers, base } = await snapshotThenMove();
		const del = (name: string) =>
			handlers["vm.volume.delete"]({ pool: "neo-vms", name }, ctx());
		const create = (name: string) =>
			handlers["vm.volume.create"](
				{ pool: "neo-vms", name, capacityBytes: MIB, format: "raw" },
				ctx(),
			);
		// the current disk, and the old one that only the snapshot's definition names
		await fails(del("n.qcow2"), "CONFLICT");
		await fails(del("dev-box-disk0.qcow2"), "CONFLICT");
		expect((await base.volumes("neo-vms")).map((v) => v.name)).toContain(
			"dev-box-disk0.qcow2",
		);
		// gone by a way that is not the agent's: the name is still the snapshot's, box 1 may not fill it
		await base.deleteVolume("neo-vms", "dev-box-disk0.qcow2");
		await fails(create("dev-box-disk0.qcow2"), "CONFLICT");
		// a volume nobody holds
		await create("free.raw");
		await del("free.raw");
		expect((await base.volumes("neo-vms")).map((v) => v.name)).not.toContain(
			"free.raw",
		);
	});

	test("m-J: a copy or a conversion never makes a volume over a held name that is missing; into a free name it works", async () => {
		const { handlers, base } = await snapshotThenMove();
		await base.createVolume("neo-vms", "free.raw", MIB, "raw");
		// the old disk only the snapshot's definition names, gone by a way that is not the agent's
		await base.deleteVolume("neo-vms", "dev-box-disk0.qcow2");
		const clone = (to: string) =>
			handlers["vm.volume.clone"](
				{ pool: "neo-vms", from: "free.raw", to, format: "raw" },
				ctx(),
			);
		const convert = (to: string) =>
			handlers["vm.volume.convert"](
				{
					from: { pool: "neo-vms", volume: "free.raw", format: "raw" },
					to: { pool: "neo-vms", volume: to, format: "raw" },
				},
				ctx(),
			);
		await fails(clone("dev-box-disk0.qcow2"), "CONFLICT");
		await fails(convert("dev-box-disk0.qcow2"), "CONFLICT");
		expect((await base.volumes("neo-vms")).map((v) => v.name)).not.toContain(
			"dev-box-disk0.qcow2",
		);
		await clone("copy.raw");
		await convert("converted.raw");
		expect((await base.volumes("neo-vms")).map((v) => v.name)).toEqual(
			expect.arrayContaining(["copy.raw", "converted.raw"]),
		);
	});

	test("C-1: a revert looks at the disks of the snapshot's definition, not only the current one", async () => {
		const { handlers, base, asked } = await snapshotThenMove();
		// the old disk changes by a way that is not the agent's (a file put into the pool)
		await base.writeVolume(
			"neo-vms",
			"dev-box-disk0.qcow2",
			outside.length,
			Readable.from([outside]),
		);
		await fails(
			handlers["vm.snapshot.revert"](
				{ name: "dev-box", snapshot: "s1" },
				ctx(),
			),
			"INVALID",
		);
		expect(asked).toEqual([]);
	});

	test("a managed save's definition and the live one count as well: their disks are held and looked at on a start", async () => {
		const { vm, base } = await box(qcow2Header({}), {
			"saved.qcow2": qcow2Header({}),
			"live.qcow2": qcow2Header({}),
		});
		await base.define(spec);
		const other = (kind: "managed-save" | "live", volume: string) => ({
			kind,
			xml: buildDomainXml({
				...spec,
				disks: spec.disks.map((d) => ({ ...d, volume })),
			}),
		});
		const kept = {
			...vm,
			definitions: async (n: string) => [
				...(await base.definitions(n)),
				other("managed-save", "saved.qcow2"),
				other("live", "live.qcow2"),
			],
		} as AgentVm;
		const handlers = createVmHandlers(kept, memoryLocks());
		for (const volume of ["saved.qcow2", "live.qcow2"])
			expect(await writeVia(handlers, volume, outside), volume).toMatchObject({
				failed: { code: "CONFLICT" },
			});
		await base.writeVolume(
			"neo-vms",
			"saved.qcow2",
			outside.length,
			Readable.from([outside]),
		);
		await fails(
			handlers["vm.power"]({ name: "dev-box", action: "start" }, ctx()),
			"INVALID",
		);
		expect((await base.get("dev-box"))?.state).toBe("stopped");
	});

	test("I-1: no qcow2 outside the machines' pool: a library image said to be qcow2 that chains to a running machine's raw disk is refused, the driver not asked", async () => {
		const { vm, base, calls } = await box(qcow2Header({}));
		await base.createVolume("neo-vms", "g.raw", MIB, "raw");
		// the moment of the look: the guest's raw disk holds a clean qcow2 header (it can flip it right after)
		await base.writeVolume(
			"neo-vms",
			"g.raw",
			qcow2Header({}).length,
			Readable.from([qcow2Header({})]),
		);
		await base.define({
			...spec,
			name: "guest-g",
			uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a71",
			disks: [
				{
					...(spec.disks[0] as DomainSpec["disks"][number]),
					volume: "g.raw",
					format: "raw",
				},
			],
		});
		await base.power("guest-g", "start");
		const chained = qcow2Header({
			backing: `${POOL}/g.raw`,
			backingFormat: "qcow2",
		});
		await base.createVolume("neo-iso", "x.iso", MIB, "raw");
		await base.writeVolume(
			"neo-iso",
			"x.iso",
			chained.length,
			Readable.from([chained]),
		);
		const handlers = createVmHandlers(vm, memoryLocks());
		await fails(
			handlers["vm.volume.clone"](
				{ pool: "neo-iso", from: "x.iso", to: "y.iso", format: "qcow2" },
				ctx(),
			),
			"INVALID",
		);
		await fails(
			handlers["vm.volume.convert"](
				{
					from: { pool: "neo-iso", volume: "x.iso", format: "qcow2" },
					to: { pool: "neo-vms", volume: "y.raw", format: "raw" },
				},
				ctx(),
			),
			"INVALID",
		);
		await fails(
			handlers["vm.volume.resize"](
				{
					pool: "neo-iso",
					name: "x.iso",
					capacityBytes: 2 * MIB,
					format: "qcow2",
				},
				ctx(),
			),
			"INVALID",
		);
		await fails(
			handlers["vm.volume.convert"](
				{
					from: { pool: "neo-vms", volume: "n.img", format: "raw" },
					to: { pool: "neo-iso", volume: "z.iso", format: "qcow2" },
				},
				ctx(),
			),
			"INVALID",
		);
		await fails(
			handlers["vm.volume.create"](
				{ pool: "neo-iso", name: "q.iso", capacityBytes: MIB, format: "qcow2" },
				ctx(),
			),
			"INVALID",
		);
		expect(calls).toEqual([]);
		// raw in the library is data: copied as raw
		await handlers["vm.volume.clone"](
			{ pool: "neo-iso", from: "x.iso", to: "y.iso", format: "raw" },
			ctx(),
		);
		expect(calls).toEqual(["clone raw"]);
	});

	test("I-2: a new disk is locked from before it exists until the machine has it: a write is turned away meanwhile, refused afterwards", async () => {
		const { vm, base } = await box(qcow2Header({}));
		await base.define(spec);
		await base.power("dev-box", "start");
		const locks = memoryLocks({ waitMs: 50, pollMs: 5 });
		let open = () => {};
		const gate = new Promise<void>((done) => {
			open = done;
		});
		let claimed: readonly string[] = [];
		const gated = {
			...vm,
			addDisk: async (
				...[n, size, bus, opts]: Parameters<AgentVm["addDisk"]>
			) =>
				await base.addDisk(n, size, bus, {
					claim: async (volumes) => {
						await opts?.claim?.(volumes);
						claimed = volumes;
						await gate;
					},
				}),
		} as AgentVm;
		const handlers = createVmHandlers(gated, locks);
		const adding = handlers["vm.disk.add"](
			{ name: "dev-box", sizeBytes: MIB, bus: "virtio" },
			ctx(),
		);
		for (let i = 0; i < 200 && claimed.length === 0; i++)
			await new Promise((ok) => setTimeout(ok, 5));
		const volume = claimed[0] as string;
		expect(volume).toBe("dev-box-disk1.qcow2");
		expect(await writeVia(handlers, volume, outside)).toMatchObject({
			failed: { code: "UNAVAILABLE" },
		});
		open();
		expect(await adding).toEqual({ target: "vdb" });
		expect(await writeVia(handlers, volume, outside)).toMatchObject({
			failed: { code: "CONFLICT" },
		});
	});

	test("rule 3 for snapshots and backups: what the driver makes is locked when it says so", async () => {
		const { vm, base } = await box(Buffer.alloc(4096));
		await base.define({
			...spec,
			disks: spec.disks.map((d) => ({ ...d, format: "raw" as const })),
		});
		const locks = memoryLocks({ waitMs: 20, pollMs: 5 });
		const lockedWhenClaimed: Record<string, boolean> = {};
		const check = (what: string, opts?: { claim?: VolumeClaim }) => ({
			claim: async (volumes: readonly string[]) => {
				await opts?.claim?.(volumes);
				lockedWhenClaimed[what] = await locks
					.hold(
						volumes.map((v) => `neo-vms/${v}`),
						async () => false,
					)
					.catch(() => true);
			},
		});
		const watched = {
			...vm,
			createSnapshot: async (
				...[n, input, opts]: Parameters<AgentVm["createSnapshot"]>
			) => await base.createSnapshot(n, input, check("snapshot", opts)),
			backupDisk: async (
				...[n, target, opts]: Parameters<AgentVm["backupDisk"]>
			) =>
				await base.backupDisk(n, target, {
					...opts,
					...check("backup", opts),
				}),
		} as AgentVm;
		const handlers = createVmHandlers(watched, locks);
		await handlers["vm.snapshot.create"](
			{ name: "dev-box", snapshot: "s1", description: "", memory: false },
			ctx(),
		);
		await handlers["vm.backup.disk"](
			{
				name: "dev-box",
				target: "vda",
				id: "0123456789ab",
				quiesce: false,
				scratchDir: POOL,
			},
			ctx(),
		);
		expect(lockedWhenClaimed).toEqual({ snapshot: true, backup: true });
	});
});

// m-f: a box 1 that goes quiet in the middle of an upload (a power cut, a connection that dies without a FIN) does not keep the
// volume locked until the connection is noticed to be gone
test("a write that gets no byte for the idle limit is given up, and the volume's lock goes with it", async () => {
	const vm = createMockVm();
	await vm.createVolume("neo-vms", "idle.img", 1 << 20, "raw");
	const locks = memoryLocks({ waitMs: 50, pollMs: 10 });
	const handlers = createVmHandlers(vm, locks, { streamIdleMs: 100 });
	const stop = new AbortController();
	const begun = await handlers["vm.volume.write"](
		{ pool: "neo-vms", name: "idle.img", bytes: 1000 },
		{ signal: stop.signal } as never,
	);
	const input = new PassThrough();
	const output = new PassThrough();
	const lines: string[] = [];
	output.on("data", (chunk: Buffer) => lines.push(chunk.toString()));
	input.write(Buffer.alloc(10));
	await begun.run({ input, output, signal: stop.signal });
	expect(JSON.parse(lines.join("").trim())).toMatchObject({
		failed: { code: "UNAVAILABLE" },
	});
	expect(await locks.hold(["neo-vms/idle.img"], async () => "free")).toBe(
		"free",
	);
	input.end();
});
