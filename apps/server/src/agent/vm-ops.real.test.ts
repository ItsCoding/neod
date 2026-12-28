import { execFileSync, spawn } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import { auditAgentDomain, createRealVm, type VmDriver } from "@neo/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	container,
	run,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import {
	dockerExec,
	dockerSpawn,
	ensureVmHost,
	realFixture,
	removeContractLeftovers,
	rootVirsh,
} from "../../../../tests/integration-real/vm-host.js";
import { createVmHandlers } from "./vm-ops.js";
import { flockLocks, memoryLocks } from "./volume-locks.js";

// The guard of the agent on real libvirt 11 (dev target): a qcow2 whose header names a file outside the pool is refused wherever a disk
// is defined; a snapshot overlay made by libvirt itself keeps working; and what libvirt itself writes for a normal UEFI + TPM machine
// passes the agent's audit.

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const POOL = "/var/lib/libvirt/images/neo-vms";
const SECRET = "/var/tmp/ct-n1-secret";
const EVIL_FILE = "/var/tmp/ct-n1-evil.qcow2";
const ctx = {} as never;

async function waitState(
	driver: VmDriver,
	name: string,
	state: "running" | "stopped",
): Promise<void> {
	const deadline = Date.now() + 60_000;
	while ((await driver.get(name))?.state !== state) {
		if (Date.now() > deadline) throw new Error(`${name} is not ${state}`);
		await sleep(200);
	}
}

/** The bytes of a file inside the dev target. */
const bytesOf = (path: string): Buffer =>
	execFileSync("docker", ["exec", container, "cat", path], {
		maxBuffer: 64 * 2 ** 20,
	});

/** A volume of the pool with the bytes box 1 would send (what `vm.volume.write` hands to the driver). */
async function writeAsBox1(
	driver: VmDriver,
	name: string,
	data: Buffer,
): Promise<void> {
	await driver.createVolume("neo-vms", name, 8 * 2 ** 20, "qcow2");
	await driver.writeVolume("neo-vms", name, data.length, Readable.from([data]));
}

describe.skipIf(skipRealHost)("the agent's disk guard on real libvirt", () => {
	beforeAll(() => {
		ensureVmHost();
		removeContractLeftovers();
	}, 900_000);
	afterAll(() => {
		removeContractLeftovers();
		run(["rm", "-f", SECRET, EVIL_FILE]);
	});

	test("an image whose header names a file outside the pool: libvirt would follow it, the agent refuses it everywhere", async () => {
		const fixture = await realFixture();
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const handlers = createVmHandlers(driver, memoryLocks());
		const n = "ct-n1-1";
		await fixture.scratch(n);
		try {
			// an image made by qemu-img itself, whose header names a file of this box that is not in the pool
			expect(run(["sh", "-c", `echo secret-of-box-2 > ${SECRET}`]).status).toBe(
				0,
			);
			const made = run(
				[
					"qemu-img",
					"create",
					"-f",
					"qcow2",
					"-b",
					SECRET,
					"-F",
					"raw",
					EVIL_FILE,
					"8M",
				],
				"neo",
			);
			expect(made.status, made.err).toBe(0);
			await writeAsBox1(driver, "ct-n1-evil.qcow2", bytesOf(EVIL_FILE));

			const xml = await driver.dumpXml(n);
			const evilXml = xml.replace(
				`${POOL}/${n}-disk0.qcow2`,
				`${POOL}/ct-n1-evil.qcow2`,
			);
			expect(evilXml).not.toBe(xml);
			// the allow-list audit alone lets it through: that was the hole
			expect(auditAgentDomain(evilXml)).toEqual([]);

			// 1. the audited XML: both modes, the definition of the machine stays as it was
			for (const mode of ["create", "replace"] as const)
				await expect(
					handlers["vm.definexml"]({ xml: evilXml, mode }, ctx),
				).rejects.toMatchObject({ code: "INVALID" });
			// 2. a safety revert
			await expect(
				handlers["vm.safety.revert"](
					{ name: n, id: "0123456789ab", savedXml: evilXml },
					ctx,
				),
			).rejects.toMatchObject({ code: "INVALID" });
			// 3. vm.define from a spec naming the volume
			const plain = await specOf(fixture, "ct-n1-2");
			const spec = {
				...plain,
				disks: plain.disks.map((d) => ({
					...d,
					// a second box has its machine storage only
					pool: "neo-vms" as const,
					volume: "ct-n1-evil.qcow2",
				})),
			};
			await expect(handlers["vm.define"]({ spec }, ctx)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(await driver.get("ct-n1-2")).toBeNull();
			// 4. copies of the volume follow what it names
			await expect(
				handlers["vm.volume.clone"](
					{
						pool: "neo-vms",
						from: "ct-n1-evil.qcow2",
						to: "ct-n1-copy.qcow2",
						format: "qcow2",
					},
					ctx,
				),
			).rejects.toMatchObject({ code: "INVALID" });
			// 5. the machine's own definition did not change
			expect(await driver.dumpXml(n)).toContain(`${n}-disk0.qcow2`);
			expect(await driver.dumpXml(n)).not.toContain("ct-n1-evil");

			// The hole itself, shown on the unguarded driver: libvirt starts a machine with this disk and follows the header
			// (the secret file ends up in the backing chain of the running machine, relabelled for the QEMU process).
			await driver.defineXml(evilXml, "replace");
			rootVirsh(["start", "--paused", n]);
			const running = rootVirsh(["dumpxml", n]).out;
			expect(running).toContain(SECRET);
		} finally {
			rootVirsh(["destroy", n]);
			removeContractLeftovers();
		}
	}, 300_000);

	test("a snapshot overlay made by libvirt (backing file in the pool) passes the guard and the revert still works", async () => {
		const fixture = await realFixture();
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const handlers = createVmHandlers(driver, memoryLocks());
		const n = "ct-n1-snap";
		await fixture.scratch(n, { running: true });
		try {
			const made = await driver.safetySnapshot(n, "0123456789ab");
			expect(made.overlays).toHaveLength(1);
			const overlay = (made.overlays[0] ?? "").split("/").at(-1) ?? "";
			// libvirt's overlay names its base in the pool: a header the guard must accept
			const info = run(
				["qemu-img", "info", "--output=json", "-U", `${POOL}/${overlay}`],
				"root",
			);
			expect(JSON.parse(info.out)["backing-filename"]).toContain(POOL);
			const { assertVolumeSelfContained } = await import("@neo/host");
			await assertVolumeSelfContained(driver, "neo-vms", overlay, "qcow2");
			// a copy of the overlay is allowed too, and the saved XML of the base machine passes the revert
			await driver.power(n, "forceOff");
			await waitState(driver, n, "stopped");
			await handlers["vm.safety.revert"](
				{ name: n, id: "0123456789ab", savedXml: made.savedXml },
				ctx,
			);
			expect(await driver.dumpXml(n)).toContain(`${n}-disk0.qcow2`);
		} finally {
			removeContractLeftovers();
		}
	}, 300_000);

	test("what libvirt 11 writes for a normal UEFI + TPM machine passes the agent's audit and is defined again by the agent, running and stopped", async () => {
		const fixture = await realFixture();
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const handlers = createVmHandlers(driver, memoryLocks());
		const n = "ct-n1-uefi";
		await fixture.scratch(n, { running: true, tpm: true });
		try {
			const live = await driver.dumpXml(n);
			expect(live).toContain("<tpm ");
			expect(live).toContain("<nvram");
			expect(auditAgentDomain(live), "running").toEqual([]);
			await handlers["vm.definexml"]({ xml: live, mode: "replace" }, ctx);
			await driver.power(n, "forceOff");
			await waitState(driver, n, "stopped");
			const stopped = await driver.dumpXml(n);
			expect(auditAgentDomain(stopped), "stopped").toEqual([]);
			const answer = await handlers["vm.definexml"](
				{ xml: stopped, mode: "replace" },
				ctx,
			);
			expect(answer).toMatchObject({ name: n });
			expect(await driver.get(n)).toMatchObject({ tpm: true });
		} finally {
			removeContractLeftovers();
		}
	}, 300_000);
});

/** The spec a scratch machine would be made from, under another name (nothing is defined). */
async function specOf(
	fixture: Awaited<ReturnType<typeof realFixture>>,
	name: string,
) {
	const { minimalSpec } = await import(
		"../../../../packages/host/src/contract/vm.contract.js"
	);
	return minimalSpec(name, await fixture.driver.capabilities(), {});
}

// What box 1 writes into a volume, on real libvirt 11 (N-2, C-1, I-1): a machine's disk is not written; a free volume takes the bytes
// as data, and what is then done with it goes by the format box 1 says it has, never by what the bytes look like (FORMATS in vm-ops.ts).
describe.skipIf(skipRealHost)(
	"what box 1 writes is data until it is opened with a format (real libvirt)",
	() => {
		const SECRET2 = "/var/tmp/ct-n2-secret";
		const EVIL2 = "/var/tmp/ct-n2-evil.qcow2";
		const GOOD2 = "/var/tmp/ct-n2-good.qcow2";
		const EVIL_QED = "/var/tmp/ct-n2-evil.qed";
		const MIB = 2 ** 20;

		beforeAll(() => {
			ensureVmHost();
			removeContractLeftovers();
		}, 900_000);
		afterAll(() => {
			removeContractLeftovers();
			run([
				"rm",
				"-f",
				SECRET2,
				EVIL2,
				EVIL_QED,
				GOOD2,
				"/var/tmp/ct-n2-lock-a",
			]);
		});

		/** What `vm.volume.write` does on the box: the handler's stream, with box 1's end of it in the test's hands. */
		async function openWrite(
			handlers: ReturnType<typeof createVmHandlers>,
			name: string,
			bytes: number,
		) {
			const stop = new AbortController();
			const start = await handlers["vm.volume.write"](
				{ pool: "neo-vms", name, bytes },
				{ signal: stop.signal },
			);
			const input = new PassThrough();
			const output = new PassThrough();
			const lines: string[] = [];
			output.on("data", (chunk: Buffer) => lines.push(chunk.toString()));
			const finished = start.run({ input, output, signal: stop.signal });
			const answer = async (): Promise<Record<string, unknown>> => {
				await finished;
				return JSON.parse(lines.join("").trim()) as Record<string, unknown>;
			};
			return { input, answer, stop };
		}

		const hostileImage = (): Buffer => {
			expect(
				run(["sh", "-c", `echo secret-of-box-2 > ${SECRET2}`]).status,
			).toBe(0);
			const made = run(
				[
					"qemu-img",
					"create",
					"-f",
					"qcow2",
					"-b",
					SECRET2,
					"-F",
					"raw",
					EVIL2,
					"8M",
				],
				"neo",
			);
			expect(made.status, made.err).toBe(0);
			return bytesOf(EVIL2);
		};

		const head = (name: string): Buffer => bytesOf(`${POOL}/${name}`);

		test("a machine's disk is not written, and the hostile head that was sent first never reaches the file; the start follows no secret", async () => {
			const fixture = await realFixture();
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const locks = flockLocks({
				spawn: dockerSpawn,
				dir: "/var/tmp/ct-n2-locks",
				// the write looks at every definition (and the chains of their qcow2 disks) before it answers, each look a `docker exec`
				// here: the start waits for that
				waitMs: 30_000,
			});
			const handlers = createVmHandlers(driver, locks);
			const n = "ct-n2-used";
			await fixture.scratch(n);
			const disk = `${n}-disk0.qcow2`;
			try {
				const evil = hostileImage();
				const before = head(disk);
				// the stream says 1 GiB, sends the hostile first 196 KiB and keeps the connection open
				const write = await openWrite(handlers, disk, 1024 * MIB);
				write.input.write(evil);
				// box 1 now asks for a start, on the control session
				await handlers["vm.power"]({ name: n, action: "start" }, ctx);
				await waitState(driver, n, "running");
				const running = rootVirsh(["dumpxml", n]).out;
				expect(running).not.toContain(SECRET2);
				// the write was turned away at once (a machine has the disk), the stream still open; the file is as it was
				expect(await write.answer()).toMatchObject({
					failed: { code: "CONFLICT" },
				});
				write.input.end();
				expect(head(disk).equals(before)).toBe(true);
			} finally {
				rootVirsh(["destroy", n]);
				removeContractLeftovers();
			}
		}, 300_000);

		const qedImage = (): Buffer => {
			hostileImage();
			const made = run(
				[
					"qemu-img",
					"create",
					"-f",
					"qed",
					"-b",
					SECRET2,
					"-F",
					"raw",
					EVIL_QED,
					"8M",
				],
				"neo",
			);
			expect(made.status, made.err).toBe(0);
			return bytesOf(EVIL_QED);
		};

		test.each([
			["qcow2", () => hostileImage()],
			["QED", () => qedImage()],
		])(
			"a free volume takes a %s head that names another file as data: opened as qcow2 it is refused; copied, converted and grown as raw it follows nothing",
			async (_what, image) => {
				const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
				const handlers = createVmHandlers(driver, memoryLocks());
				const free = "ct-n2-free.img";
				const copy = "ct-n2-copy.img";
				const conv = "ct-n2-conv.img";
				try {
					const evil = image();
					await driver.createVolume("neo-vms", free, 8 * MIB, "raw");
					const write = await openWrite(handlers, free, evil.length);
					write.input.write(evil);
					expect(await write.answer()).toEqual({ done: true });
					write.input.end();
					expect(head(free).subarray(0, evil.length).equals(evil)).toBe(true);
					// said to be qcow2: looked at and refused, nothing is made
					await expect(
						handlers["vm.volume.clone"](
							{ pool: "neo-vms", from: free, to: copy, format: "qcow2" },
							ctx,
						),
					).rejects.toMatchObject({ code: "INVALID" });
					await expect(
						handlers["vm.volume.convert"](
							{
								from: { pool: "neo-vms", volume: free, format: "qcow2" },
								to: { pool: "neo-vms", volume: conv, format: "raw" },
							},
							ctx,
						),
					).rejects.toMatchObject({ code: "INVALID" });
					// said to be raw: the bytes, and nothing of the file they name
					await handlers["vm.volume.clone"](
						{ pool: "neo-vms", from: free, to: copy, format: "raw" },
						ctx,
					);
					await handlers["vm.volume.convert"](
						{
							from: { pool: "neo-vms", volume: free, format: "raw" },
							to: { pool: "neo-vms", volume: conv, format: "raw" },
						},
						ctx,
					);
					for (const made of [copy, conv]) {
						const bytes = head(made);
						expect(bytes.subarray(0, evil.length).equals(evil), made).toBe(
							true,
						);
						expect(bytes.includes("secret-of-box-2"), made).toBe(false);
					}
					await handlers["vm.volume.resize"](
						{
							pool: "neo-vms",
							name: free,
							capacityBytes: 16 * MIB,
							format: "raw",
						},
						ctx,
					);
					expect(head(free).length).toBe(16 * MIB);
					expect(head(free).subarray(0, evil.length).equals(evil)).toBe(true);
					expect(bytesOf(SECRET2).toString()).toBe("secret-of-box-2\n");
				} finally {
					for (const v of [free, copy, conv])
						await driver.deleteVolume("neo-vms", v).catch(() => undefined);
				}
			},
			300_000,
		);

		test("a clean overlay box 1 writes lands byte for byte, and opened as qcow2 it leads to a base of the pool", async () => {
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const handlers = createVmHandlers(driver, memoryLocks());
			const base = "ct-n2-base.qcow2";
			const next = "ct-n2-next.qcow2";
			try {
				await driver.createVolume("neo-vms", base, 8 * MIB, "qcow2");
				await driver.createVolume("neo-vms", next, 8 * MIB, "qcow2");
				const made = run(
					[
						"qemu-img",
						"create",
						"-f",
						"qcow2",
						"-b",
						`${POOL}/${base}`,
						"-F",
						"qcow2",
						GOOD2,
						"8M",
					],
					"root",
				);
				expect(made.status, made.err).toBe(0);
				const good = bytesOf(GOOD2);
				const write = await openWrite(handlers, next, good.length);
				write.input.write(good);
				expect(await write.answer()).toEqual({ done: true });
				write.input.end();
				expect(head(next).subarray(0, good.length).equals(good)).toBe(true);
				const { assertVolumeSelfContained } = await import("@neo/host");
				expect(
					await assertVolumeSelfContained(driver, "neo-vms", next, "qcow2"),
				).toEqual([next, base]);
				const dump = rootVirsh(["vol-dumpxml", "--pool", "neo-vms", next]).out;
				expect(dump).toContain(`<path>${POOL}/${base}</path>`);
			} finally {
				await driver.deleteVolume("neo-vms", next).catch(() => undefined);
				await driver.deleteVolume("neo-vms", base).catch(() => undefined);
			}
		}, 300_000);

		test("the lock is a flock held by a child on the agent's pipe: another agent is turned away, and the lock is gone when the pipe closes", async () => {
			const children: Array<ReturnType<typeof dockerSpawn>> = [];
			const spawn: typeof dockerSpawn = (file, args, opts) => {
				const child = dockerSpawn(file, args, opts);
				children.push(child);
				return child;
			};
			const one = flockLocks({
				spawn,
				dir: "/var/tmp/ct-n2-locks",
				waitMs: 400,
				pollMs: 50,
			});
			const two = flockLocks({
				spawn,
				dir: "/var/tmp/ct-n2-locks",
				waitMs: 400,
				pollMs: 50,
			});
			let release = (): void => {};
			const held = one.hold(
				["neo-vms/ct-n2-lock-a"],
				() => new Promise<void>((done) => (release = done)),
			);
			await sleep(1500);
			await expect(
				two.hold(["neo-vms/ct-n2-lock-a"], async () => 1),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
			// the agent that holds it dies: its end of the pipe closes (here: the test closes it) and the lock is free
			const holder = children[0];
			holder?.stdin?.end();
			await sleep(1500);
			expect(await two.hold(["neo-vms/ct-n2-lock-a"], async () => "free")).toBe(
				"free",
			);
			release();
			await held.catch(() => undefined);
		}, 120_000);

		// m-d: a guest that wrote something that looks like a qcow2 header into its own raw disk
		test("a raw disk that holds a qcow2-looking header with a backing file: the machine is redefined, reverted, grown and started, and libvirt follows nothing", async () => {
			const fixture = await realFixture();
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const handlers = createVmHandlers(driver, memoryLocks());
			const n = "ct-n2-raw";
			await fixture.scratch(n, { raw: true, running: true });
			const disk = `${n}-disk0.raw`;
			try {
				const evil = hostileImage();
				// what the guest wrote into its own disk, while the machine runs (not through the agent)
				await driver.writeVolume(
					"neo-vms",
					disk,
					evil.length,
					Readable.from([evil]),
				);
				const xml = await driver.dumpXml(n);
				expect(xml).toContain("type='raw'");
				expect(auditAgentDomain(xml)).toEqual([]);
				await driver.power(n, "forceOff");
				await waitState(driver, n, "stopped");
				await handlers["vm.definexml"]({ xml, mode: "replace" }, ctx);
				// a revert gets past the guard (libvirt itself has no safety snapshot of a raw disk to revert to: not INVALID)
				const reverted = await handlers["vm.safety.revert"](
					{ name: n, id: "0123456789ab", savedXml: xml },
					ctx,
				).catch((error: unknown) => error);
				expect((reverted as { code?: string } | null)?.code).not.toBe(
					"INVALID",
				);
				// the stopped disk grows as raw (I-1: qemu-img would have taken it for the image it looks like)
				const size = (await driver.get(n))?.disks[0]?.capacityBytes ?? 0;
				await handlers["vm.disk.expand"](
					{ name: n, target: "vda", newBytes: size + 16 * MIB },
					ctx,
				);
				expect((await driver.get(n))?.disks[0]?.capacityBytes).toBe(
					size + 16 * MIB,
				);
				expect(bytesOf(SECRET2).toString()).toBe("secret-of-box-2\n");
				await handlers["vm.power"]({ name: n, action: "start" }, ctx);
				await waitState(driver, n, "running");
				const running = rootVirsh(["dumpxml", n]).out;
				// opened as raw: no chain, the secret is not in it
				expect(running).not.toContain(SECRET2);
				// a disk a machine has is not copied as a free volume (its guest may be writing it)
				await expect(
					handlers["vm.volume.clone"](
						{
							pool: "neo-vms",
							from: disk,
							to: "ct-n2-copy.img",
							format: "raw",
						},
						ctx,
					),
				).rejects.toMatchObject({ code: "CONFLICT" });
			} finally {
				rootVirsh(["destroy", n]);
				removeContractLeftovers();
			}
		}, 300_000);

		// HOLDINGS, C-1 (fix round 5): a snapshot keeps the definition a revert brings back; its disks stay the machine's
		test("a disk that only a snapshot's definition names: box 1 cannot write it or declare it raw, and a revert looks at it", async () => {
			const fixture = await realFixture();
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const handlers = createVmHandlers(
				driver,
				memoryLocks({ waitMs: 30_000 }),
			);
			const n = "ct-n5-snap";
			await fixture.scratch(n);
			const disk = `${n}-disk0.qcow2`;
			const fresh = `${n}-fresh.qcow2`;
			try {
				// 1. a snapshot of the machine: its definition names the disk
				await handlers["vm.snapshot.create"](
					{ name: n, snapshot: "s1", description: "", memory: false },
					ctx,
				);
				// 2. the machine is redefined onto a fresh, clean volume (the audit and the look pass)
				await driver.createVolume("neo-vms", fresh, 8 * MIB, "qcow2");
				const xml = await driver.dumpXml(n);
				expect(xml).toContain(`${POOL}/${disk}`);
				await handlers["vm.definexml"](
					{
						xml: xml.replace(`${POOL}/${disk}`, `${POOL}/${fresh}`),
						mode: "replace",
					},
					ctx,
				);
				expect(await driver.dumpXml(n)).not.toContain(`${POOL}/${disk}`);
				// 3. the old disk is still the machine's: box 1's hostile head is turned away, and so is a definition that calls it raw
				const evil = hostileImage();
				const before = head(disk);
				const write = await openWrite(handlers, disk, evil.length);
				write.input.write(evil);
				expect(await write.answer()).toMatchObject({
					failed: { code: "CONFLICT" },
				});
				write.input.end();
				expect(head(disk).equals(before)).toBe(true);
				const asRaw = xml.replace(
					/<driver name='qemu' type='qcow2'/,
					"<driver name='qemu' type='raw'",
				);
				expect(asRaw).not.toBe(xml);
				await expect(
					handlers["vm.definexml"]({ xml: asRaw, mode: "replace" }, ctx),
				).rejects.toMatchObject({ code: "INVALID" });
				// 4. had the head got there some other way (here: written past the agent), the revert looks at the snapshot's disk first
				await driver.writeVolume(
					"neo-vms",
					disk,
					evil.length,
					Readable.from([evil]),
				);
				await expect(
					handlers["vm.snapshot.revert"]({ name: n, snapshot: "s1" }, ctx),
				).rejects.toMatchObject({ code: "INVALID" });
				expect(rootVirsh(["dumpxml", n]).out).not.toContain(SECRET2);
				expect(rootVirsh(["dumpxml", n]).out).toContain(`${POOL}/${fresh}`);
			} finally {
				removeContractLeftovers();
			}
		}, 300_000);

		// HOLDINGS: the live definition of a running machine, and the one a managed save keeps, hold their disks as well
		test("the live definition and a managed save hold the disks they name; once nothing names a volume, it is free", async () => {
			const fixture = await realFixture();
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const handlers = createVmHandlers(
				driver,
				memoryLocks({ waitMs: 30_000 }),
			);
			const n = "ct-n5-saved";
			await fixture.scratch(n, { running: true });
			const disk = `${n}-disk0.qcow2`;
			const fresh = `${n}-fresh.qcow2`;
			try {
				const kinds = async () =>
					(await driver.definitions(n)).map((d) => d.kind);
				await driver.createVolume("neo-vms", fresh, 8 * MIB, "qcow2");
				const xml = await driver.dumpXml(n);
				await handlers["vm.definexml"](
					{
						xml: xml.replace(`${POOL}/${disk}`, `${POOL}/${fresh}`),
						mode: "replace",
					},
					ctx,
				);
				expect(await kinds()).toEqual(["persistent", "live"]);
				const evil = hostileImage();
				const tryWrite = async () => {
					const write = await openWrite(handlers, disk, evil.length);
					write.input.write(evil);
					const answer = await write.answer();
					write.input.end();
					return answer;
				};
				// QEMU has the old disk open: the live definition names it
				expect(await tryWrite()).toMatchObject({
					failed: { code: "CONFLICT" },
				});
				// libvirt-guests suspends a machine like this when the box shuts down: the saved state names the old disk
				expect(rootVirsh(["managedsave", n]).status).toBe(0);
				await waitState(driver, n, "stopped");
				expect(await kinds()).toEqual(["persistent", "managed-save"]);
				expect(await driver.volumeHolders("neo-vms", disk)).toEqual([n]);
				expect(await tryWrite()).toMatchObject({
					failed: { code: "CONFLICT" },
				});
				// the saved state is dropped: nothing names the old disk now, and it takes bytes again
				expect(rootVirsh(["managedsave-remove", n]).status).toBe(0);
				expect(await kinds()).toEqual(["persistent"]);
				expect(await driver.volumeHolders("neo-vms", disk)).toEqual([]);
				expect(await tryWrite()).toEqual({ done: true });
			} finally {
				removeContractLeftovers();
			}
		}, 300_000);

		// HOLDINGS rule 3, I-2: the volume of a new disk is locked from before it exists until the running machine has it
		test("a disk added to a running machine is locked from its creation to the hot-plug: another agent's write is turned away, then refused", async () => {
			const fixture = await realFixture();
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const lockDir = "/var/tmp/ct-n2-locks";
			const n = "ct-n5-add";
			await fixture.scratch(n, { running: true });
			let open = (): void => {};
			const gate = new Promise<void>((done) => {
				open = done;
			});
			let claimed: readonly string[] = [];
			const gated = {
				...driver,
				addDisk: async (
					...[name, size, bus, opts]: Parameters<typeof driver.addDisk>
				) =>
					await driver.addDisk(name, size, bus, {
						claim: async (volumes) => {
							await opts?.claim?.(volumes);
							claimed = volumes;
							await gate;
						},
					}),
			};
			const handlers = createVmHandlers(
				gated,
				flockLocks({ spawn: dockerSpawn, dir: lockDir, waitMs: 30_000 }),
			);
			// box 1's write comes in on another session: another agent process with its own lock
			const other = createVmHandlers(
				driver,
				flockLocks({ spawn: dockerSpawn, dir: lockDir, waitMs: 2_000 }),
			);
			try {
				const adding = handlers["vm.disk.add"](
					{ name: n, sizeBytes: 8 * MIB, bus: "virtio" },
					ctx,
				);
				for (let i = 0; i < 600 && claimed.length === 0; i++) await sleep(100);
				const volume = claimed[0] ?? "";
				expect(volume).toBe(`${n}-disk1.qcow2`);
				const evil = hostileImage();
				const early = await openWrite(other, volume, evil.length);
				early.input.write(evil);
				expect(await early.answer()).toMatchObject({
					failed: { code: "UNAVAILABLE" },
				});
				early.input.end();
				open();
				expect(await adding).toEqual({ target: "vdb" });
				const late = await openWrite(other, volume, evil.length);
				late.input.write(evil);
				expect(await late.answer()).toMatchObject({
					failed: { code: "CONFLICT" },
				});
				late.input.end();
				const live = rootVirsh(["dumpxml", n]).out;
				expect(live).toContain(`${POOL}/${volume}`);
				expect(live).not.toContain(SECRET2);
			} finally {
				open();
				removeContractLeftovers();
			}
		}, 300_000);
	},
);

// I-B: what libvirt 11 does with a memory snapshot's file (`<machine>.<snapshot>.mem`) when the snapshot is deleted and when its
// creation fails half-way, and that the same snapshot can be taken again afterwards (the driver refuses a memory file that is there).
describe.skipIf(skipRealHost)(
	"a memory snapshot taken again under the same name (real libvirt)",
	() => {
		beforeAll(() => {
			ensureVmHost();
			removeContractLeftovers();
		}, 900_000);
		afterAll(() => removeContractLeftovers());

		const memFile = (n: string, s: string) => `${POOL}/${n}.${s}.mem`;
		const there = (path: string) => run(["test", "-e", path]).status === 0;
		// libvirt writes "LibvirtQemudPart" at the head of a save file and rewrites it to this once all of the memory is in it
		const complete = (path: string) =>
			run(["head", "-c", "16", path]).out === "LibvirtQemudSave";

		// A guest's memory is saved faster than a test can act, and libvirt lifts every speed limit for a save to a file
		// (migrate-setspeed is overwritten when it starts). So the save is held: a shell inside the dev target stops the
		// machine's QEMU (SIGSTOP) the moment libvirt creates the file, before QEMU can have sent the memory, with no
		// `docker exec` between the two. `armed` resolves when it is watching, `stopped` when QEMU is stopped.
		const stopQemuWhenThere = (n: string, path: string) => {
			const child = spawn(
				"docker",
				[
					"exec",
					container,
					"timeout",
					"120",
					"bash",
					"-c",
					`read -r pid < /run/libvirt/qemu/${n}.pid; echo armed; until [ -e ${path} ]; do :; done; kill -STOP "$pid"`,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let err = "";
			child.stderr.on("data", (chunk) => {
				err += String(chunk);
			});
			const ended = new Promise<number | null>((done) =>
				child.once("close", done),
			);
			const stopped = ended.then((code) => {
				if (code !== 0)
					throw new Error(`QEMU was not stopped (${code}): ${err}`);
			});
			const armed = Promise.race([
				new Promise<void>((done) => child.stdout.once("data", () => done())),
				// ends without a word only when it failed, and then this throws
				stopped,
			]);
			return { armed, stopped };
		};

		test("deleted, and failed half-way: the same memory snapshot can be taken again", async () => {
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const { minimalSpec } = await import(
				"../../../../packages/host/src/contract/vm.contract.js"
			);
			const n = "ct-n7-mem";
			// the "other" preset has no clipboard channel, so QEMU can save the running state; a raw disk makes the snapshots
			// external (a qcow2 disk would keep the memory inside itself)
			const base = minimalSpec(n, await driver.capabilities(), {});
			expect(
				rootVirsh([
					"vol-create-as",
					"--pool",
					"neo-vms",
					"--name",
					`${n}-disk0.raw`,
					"--capacity",
					`${64 * 2 ** 20}b`,
					"--format",
					"raw",
				]).status,
			).toBe(0);
			await driver.define({
				...base,
				preset: "other",
				memoryMiB: 256,
				maxMemoryMiB: 256,
				disks: base.disks.map((d) => ({
					...d,
					volume: `${n}-disk0.raw`,
					format: "raw" as const,
				})),
			});
			const take = (snapshot: string) =>
				driver.createSnapshot(n, { snapshot, description: "", memory: true });
			try {
				await driver.power(n, "start");
				await waitState(driver, n, "running");
				// 1. taken and deleted: libvirt removes the memory file with the snapshot, so the name can be used again
				await take("s1");
				expect(there(memFile(n, "s1"))).toBe(true);
				await driver.deleteSnapshot(n, "s1");
				expect(there(memFile(n, "s1"))).toBe(false);
				await take("s1");
				expect(there(memFile(n, "s1"))).toBe(true);
				await driver.deleteSnapshot(n, "s1");
				// 2. the machine goes away while its memory is being saved: the creation fails and libvirt removes the half
				// written file, and no snapshot is left. If the save still won, take the snapshot away and try again.
				let taking: Promise<string> | undefined;
				for (let attempt = 1; !taking; attempt++) {
					expect(
						attempt,
						"the memory save finished before QEMU was stopped, every time",
					).toBeLessThanOrEqual(5);
					const watcher = stopQemuWhenThere(n, memFile(n, "s2"));
					await watcher.armed;
					let settled = false;
					const result = take("s2")
						.then(
							() => "done",
							(error: unknown) => `failed: ${String(error)}`,
						)
						.finally(() => {
							settled = true;
						});
					// a snapshot that fails before there is a file would leave the watcher waiting: say what libvirt said instead
					await Promise.race([
						watcher.stopped,
						result.then((r) =>
							r === "done" ? watcher.stopped : Promise.reject(new Error(r)),
						),
					]);
					expect(there(memFile(n, "s2"))).toBe(true);
					if (!settled && !complete(memFile(n, "s2"))) {
						taking = result;
						break;
					}
					run(["bash", "-c", `kill -CONT "$(cat /run/libvirt/qemu/${n}.pid)"`]);
					expect(await result).toBe("done");
					await driver.deleteSnapshot(n, "s2");
				}
				// QEMU is stopped, so this takes the seconds libvirt waits before it uses SIGKILL
				rootVirsh(["destroy", "--domain", n]);
				expect(await taking).toMatch(/^failed: /);
				expect(there(memFile(n, "s2"))).toBe(false);
				expect(
					rootVirsh(["snapshot-list", "--domain", n, "--name"]).out,
				).not.toContain("s2");
				await driver.power(n, "start");
				await waitState(driver, n, "running");
				await take("s2");
				expect(there(memFile(n, "s2"))).toBe(true);
			} finally {
				removeContractLeftovers();
			}
		}, 900_000);
	},
);

// m-K: a machine whose qcow2 disk is an empty file (a crash that cut it, or a file put there) does not stop every volume operation of the
// box: the empty disk is a broken chain that ends the walk, the other volumes go on, and the empty one names its machine when asked.
describe.skipIf(skipRealHost)(
	"one empty disk does not block the volumes of the box (real libvirt)",
	() => {
		beforeAll(() => {
			ensureVmHost();
			removeContractLeftovers();
		}, 900_000);
		afterAll(() => removeContractLeftovers());

		test("an empty qcow2 disk is held by its machine; other volumes are made and removed as before", async () => {
			const fixture = await realFixture();
			const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const handlers = createVmHandlers(
				driver,
				memoryLocks({ waitMs: 30_000 }),
			);
			const n = "ct-n7-empty";
			const free = "ct-n7-free.raw";
			await fixture.scratch(n);
			try {
				expect(
					run(["truncate", "-s", "0", `${POOL}/${n}-disk0.qcow2`]).status,
				).toBe(0);
				await handlers["vm.volume.create"](
					{
						pool: "neo-vms",
						name: free,
						capacityBytes: 2 ** 20,
						format: "raw",
					},
					ctx,
				);
				await handlers["vm.volume.delete"](
					{ pool: "neo-vms", name: free },
					ctx,
				);
				await expect(
					handlers["vm.volume.delete"](
						{ pool: "neo-vms", name: `${n}-disk0.qcow2` },
						ctx,
					),
				).rejects.toMatchObject({
					code: "CONFLICT",
					message: expect.stringContaining(n),
				});
			} finally {
				removeContractLeftovers();
			}
		}, 300_000);
	},
);
