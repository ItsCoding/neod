import { PassThrough, Readable } from "node:stream";
import {
	assertHeadSelfContained,
	assertVolumeSelfContained,
	buildDomainXml,
	createMockVm,
	type DomainSpec,
	LineReader,
	type MockVmOptions,
	qcow2Header,
	type VmDriver,
} from "@neo/host";
import { AGENT_MAX_LINE_BYTES, type AgentHello } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createAgentOps } from "./ops.js";
import { runAgentSession } from "./session.js";
import { memoryLocks, type VolumeLocks } from "./volume-locks.js";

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

function start(vm: VmDriver, volumeLocks?: VolumeLocks) {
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
	vm: VmDriver,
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
	vm: VmDriver,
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
			calls.push("clone");
			await base.cloneVolume(...args);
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

	test("a volume sent with such a header is refused before a byte of it is written, and keeps what it held", async () => {
		const states: Buffer[] = [];
		const vm = createMockVm({
			onVolumeWrite: (_pool, name, data) => {
				if (name === "w.qcow2") states.push(Buffer.from(data));
			},
		});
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
		// nothing of it was ever in the volume (the old way wrote it, looked, and removed the volume again)
		expect(states).toEqual([]);
		expect((await vm.volumes("neo-vms")).map((v) => v.name)).toContain(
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
					format: "qcow2",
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

// N-2: the first look at a header used to come after the bytes were in the volume, and box 1 decides how long they stay there. Now no
// byte of a volume write is in the volume before the head has been looked at, a volume that a machine has is not written, and what
// opens a disk looks again. Every state a volume passes through is recorded here and has to be one the guard accepts.
describe("nothing of box 1 is in a volume before it has been looked at (N-2)", () => {
	const MIB = 1 << 20;
	const hostile = qcow2Header({
		backing: "/etc/hostname",
		backingFormat: "raw",
	});

	/** A mock box that records every state of every volume (what the file holds after each chunk). */
	async function recorded(header: Buffer, extra: Record<string, Buffer> = {}) {
		const states: Array<{ name: string; data: Buffer }> = [];
		let on = false;
		const made = await box(header, extra, {
			onVolumeWrite: (_pool, name, data) => {
				if (on) states.push({ name, data: Buffer.from(data) });
			},
		});
		on = true;
		return { ...made, states };
	}

	/** The guard's verdict on every recorded state: the names of the volumes that held something it would refuse. */
	async function refused(
		vm: VmDriver,
		states: Array<{ name: string; data: Buffer }>,
	): Promise<string[]> {
		const bad: string[] = [];
		for (const { name, data } of states)
			await assertHeadSelfContained(
				vm,
				"neo-vms",
				name,
				data.subarray(0, 2 * MIB),
			).catch(() => bad.push(name));
		return bad;
	}

	/** Splits what a write carries into small chunks, as virsh's reads do: the states in between are real ones. */
	const chunked = (vm: VmDriver, size = 100): VmDriver =>
		({
			...vm,
			writeVolume: (
				pool: "neo-vms" | "neo-iso",
				name: string,
				bytes: number,
				source: Readable,
				opts?: { signal?: AbortSignal; offset?: number },
			) =>
				vm.writeVolume(
					pool,
					name,
					bytes,
					Readable.from(
						(async function* () {
							for await (const part of source) {
								const buf = part as Buffer;
								for (let at = 0; at < buf.length; at += size)
									yield buf.subarray(at, at + size);
							}
						})(),
					),
					opts,
				),
		}) as unknown as VmDriver;

	async function openWrite(
		vm: VmDriver,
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

	test("a volume that a machine has is not written: a hostile head sent and the stream kept open changes nothing, and the start sees a clean disk", async () => {
		const { vm, base, states } = await recorded(qcow2Header({}));
		await base.define(spec);
		const seen: string[] = [];
		const guarded = {
			...vm,
			// what libvirt would find when it opens the disk
			power: async (name: string, action: "start") => {
				await assertVolumeSelfContained(base, "neo-vms", "dev-box-disk0.qcow2");
				seen.push(`${name} ${action}`);
				await base.power(name, action);
			},
		} as unknown as VmDriver;
		const { s, first } = await openWrite(
			guarded,
			"dev-box-disk0.qcow2",
			3 * MIB,
		);
		expect(first).toEqual({ ok: true, result: null });
		s.input.write(hostile);
		// the stream stays open; the machine is started meanwhile
		const started = await ask(guarded, "vm.power", {
			name: "dev-box",
			action: "start",
		});
		expect(started.ok).toBe(true);
		expect(seen).toEqual(["dev-box start"]);
		expect(await s.next()).toMatchObject({ failed: { code: "CONFLICT" } });
		s.input.end();
		expect(states).toEqual([]);
		expect(await refused(base, states)).toEqual([]);
	});

	test("a volume nobody has yet: the head is held back, a stalled stream writes nothing, and a definition that needs the volume waits for the write", async () => {
		const { vm, base, states } = await recorded(qcow2Header({}), {
			"free.qcow2": qcow2Header({}),
		});
		const locks = memoryLocks({ waitMs: 150, pollMs: 10 });
		const { s, first } = await openWrite(vm, "free.qcow2", 3 * MIB, locks);
		expect(first).toEqual({ ok: true, result: null });
		s.input.write(hostile);
		// the agent is waiting for the rest of the head: nothing has gone into the volume
		await new Promise((done) => setTimeout(done, 100));
		expect(states).toEqual([]);
		// somebody defines a machine on that volume now: it does not get to look at (or open) a volume that is being written
		const xml = buildDomainXml({
			...spec,
			name: "second",
			uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a71",
			nics: [{ ...spec.nics[0], mac: "52:54:00:12:34:57" }] as never,
			disks: [{ ...spec.disks[0], volume: "free.qcow2" }] as never,
		});
		const busy = await ask(vm, "vm.definexml", { xml, mode: "create" }, locks);
		expect(busy.ok).toBe(false);
		expect((busy.error as { code: string }).code).toBe("UNAVAILABLE");
		expect(states).toEqual([]);
		// the stream ends (or 2 MiB arrive): the head is looked at and refused, and still nothing was written
		s.input.write(Buffer.alloc(2 * MIB));
		expect(await s.next()).toMatchObject({ failed: { code: "INVALID" } });
		s.input.end();
		expect(states).toEqual([]);
		expect(await refused(base, states)).toEqual([]);
	});

	test("a clean image is written without the volume ever showing a header that was not looked at, whatever the volume held before", async () => {
		const clean = qcow2Header({
			backing: `${POOL}/base.qcow2`,
			backingFormat: "qcow2",
		});
		const { vm, base, states } = await recorded(qcow2Header({}), {
			"base.qcow2": qcow2Header({}),
		});
		// what was in the volume before: a raw image that holds a name of another file where the new header keeps its backing name
		await base.createVolume("neo-vms", "next.qcow2", 1 << 20, "raw");
		const before = Buffer.alloc(clean.length);
		Buffer.from("/etc/hostname").copy(before, Number(clean.readBigUInt64BE(8)));
		await base.writeVolume(
			"neo-vms",
			"next.qcow2",
			before.length,
			Readable.from([before]),
		);
		states.length = 0;
		// the control: written in place in small pieces, the same bytes DO pass through a state that the guard refuses
		await base.createVolume("neo-vms", "naive.qcow2", 1 << 20, "raw");
		await base.writeVolume(
			"neo-vms",
			"naive.qcow2",
			before.length,
			Readable.from([before]),
		);
		states.length = 0;
		await chunked(base).writeVolume(
			"neo-vms",
			"naive.qcow2",
			clean.length,
			Readable.from([clean]),
		);
		expect(await refused(base, states)).toContain("naive.qcow2");
		states.length = 0;
		// the agent's way
		const { s, first } = await openWrite(
			chunked(vm),
			"next.qcow2",
			clean.length,
		);
		expect(first).toEqual({ ok: true, result: null });
		s.input.write(clean);
		expect(await s.next()).toEqual({ done: true });
		s.input.end();
		expect(states.length).toBeGreaterThan(2);
		expect(await refused(base, states)).toEqual([]);
		// the magic number was zero until the last piece
		expect(states.slice(0, -1).every((x) => x.data.readUInt32BE(0) === 0)).toBe(
			true,
		);
		const now = await base.readVolume("neo-vms", "next.qcow2");
		const chunks: Buffer[] = [];
		for await (const c of now.stream) chunks.push(c as Buffer);
		expect(Buffer.concat(chunks).subarray(0, clean.length).equals(clean)).toBe(
			true,
		);
	});

	test("a write that is cut off after the head leaves a volume that does not look like qcow2, and can be written again", async () => {
		const clean = qcow2Header({ length: 3 * MIB });
		const { vm, base, states } = await recorded(qcow2Header({}), {
			"cut.qcow2": qcow2Header({}),
		});
		const { s, first } = await openWrite(vm, "cut.qcow2", clean.length);
		expect(first).toEqual({ ok: true, result: null });
		s.input.write(clean.subarray(0, 2 * MIB + 5000));
		s.input.end();
		expect(await s.next()).toMatchObject({ failed: { code: "UNAVAILABLE" } });
		expect(await refused(base, states)).toEqual([]);
		const last = states.at(-1)?.data as Buffer;
		expect(last.readUInt32BE(0)).toBe(0);
		// the same write again
		const again = await openWrite(vm, "cut.qcow2", clean.length);
		again.s.input.write(clean);
		expect(await again.s.next()).toEqual({ done: true });
		again.s.input.end();
		expect((await base.volumes("neo-vms")).map((v) => v.name)).toContain(
			"cut.qcow2",
		);
		const final = states.at(-1)?.data ?? Buffer.alloc(4);
		expect(final.readUInt32BE(0)).toBe(0x514649fb);
	});

	test("a write too short to keep the magic number whole is refused when the file holds, or would hold, one", async () => {
		const { vm, base, states } = await recorded(qcow2Header({}));
		await base.createVolume("neo-vms", "tiny.img", 1 << 20, "raw");
		// the first bytes of the volume are "XFI\xfb": one byte "Q" in front of them makes a magic number
		await base.writeVolume(
			"neo-vms",
			"tiny.img",
			4,
			Readable.from([Buffer.from([0x58, 0x46, 0x49, 0xfb])]),
		);
		states.length = 0;
		const { s, first } = await openWrite(vm, "tiny.img", 1);
		expect(first).toEqual({ ok: true, result: null });
		s.input.write(Buffer.from("Q"));
		expect(await s.next()).toMatchObject({ failed: { code: "INVALID" } });
		s.input.end();
		expect(states).toEqual([]);
	});

	test("a base that a machine's disk stands on is not written either", async () => {
		const { vm, base, states } = await recorded(
			qcow2Header({ backing: `${POOL}/base.qcow2`, backingFormat: "qcow2" }),
			{ "base.qcow2": qcow2Header({}) },
		);
		await base.define(spec);
		const { s, first } = await openWrite(vm, "base.qcow2", 100);
		expect(first).toEqual({ ok: true, result: null });
		expect(await s.next()).toMatchObject({ failed: { code: "CONFLICT" } });
		s.input.end();
		expect(states).toEqual([]);
	});

	test("two writes to one volume do not mix: the second one is turned away while the first runs", async () => {
		const { vm, states } = await recorded(qcow2Header({}), {
			"one.qcow2": qcow2Header({}),
		});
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
		expect(states).toEqual([]);
	});

	// the second line: what opens a disk looks again, for a volume that came in some other way (by hand, from an older agent)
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
			"resizeVolume",
			"cloneVolume",
			"convertVolume",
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
			[
				"vm.volume.resize",
				"resizeVolume",
				{
					pool: "neo-vms",
					name: "dev-box-disk0.qcow2",
					capacityBytes: 9 * MIB,
					format: "qcow2",
				},
				"ask",
			],
		];

		test.each(cases)("%s", async (op, method, args, how) => {
			const { vm, base } = await box(hostile);
			await base.define(spec);
			const asked: string[] = [];
			const spy = Object.fromEntries(
				names.map((n) => [
					n,
					async () => {
						asked.push(n);
					},
				]),
			);
			const guarded = { ...vm, ...spy } as unknown as VmDriver;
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
			const spy = Object.fromEntries(
				names.map((n) => [
					n,
					async () => {
						asked.push(n);
					},
				]),
			);
			const guarded = { ...vm, ...spy } as unknown as VmDriver;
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
		// and a copy, which libvirt decides by what the file looks like, says why it is refused
		const clone = await call(vm, "vm.volume.clone", {
			pool: "neo-vms",
			from: "dev-box-disk0.qcow2",
			to: "copy.img",
			format: "qcow2",
		});
		expect(clone.ok).toBe(false);
		expect((clone.error as { message: string }).message).toMatch(/raw disk/);
	});
});
