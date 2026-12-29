import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	type GuestExecResult,
	type InputEvent,
	Machine,
	MachineDetail,
	type MachineState,
	type NeoErrorCode,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type {
	DomainSpec,
	VmCapabilities,
	VmDriver,
	VmEvent,
} from "../ports.js";

export type VmContractGroup =
	| "core"
	| "storage"
	| "hardware"
	| "snapshots"
	/** The safety snapshot of auto-update: one disk-only overlay, merged back or reverted. */
	| "safety"
	/** The layers a backup puts in front of a machine's disks, their merge and removal. */
	| "backup"
	/** A driver that cannot read a machine's disks in place (a second box): it says why, and does nothing. */
	| "backup-refused"
	| "stats"
	| "console"
	/** Input, screen size, guest commands and files: what holds for every driver (a stopped machine, hostile names). */
	| "guest"
	/** The same calls on a running machine, against a driver the fixture can script (`fixture.scripted`): the mock. */
	| "guest-scripted";

/** What a driver offers a test to see and script the guest side (the mock host does). */
export interface ScriptedGuest {
	inputLog(name: string): InputEvent[];
	onExec(pattern: string | RegExp, result: Partial<GuestExecResult>): void;
	guestFiles(name: string): Map<string, Buffer>;
	setAgent(name: string, present: boolean): void;
}

export interface VmContractFixture {
	driver: VmDriver;
	/** Set by a driver whose guest side a test can script and read back (the mock). */
	scripted?: ScriptedGuest;
	/** Defines a minimal machine (disk volume `<name>-disk0.qcow2` included), optionally started. */
	scratch(
		name: string,
		opts?: { tpm?: boolean; running?: boolean; raw?: boolean },
	): Promise<void>;
	/** Removes everything the test made (machines and volumes named `ct-*`). */
	cleanup(): Promise<void>;
	/**
	 * Whether a file named `tag` exists on the machine where the driver's commands run (the hostile-input tests
	 * name a file that any injected `touch` would create). A driver whose virsh runs elsewhere (the real fixture:
	 * inside the dev-target container) must implement it and look in the likely working directories there; without
	 * it the check runs on the test process's machine, which is vacuous for such a driver.
	 */
	sentinelExists?(tag: string): Promise<boolean>;
}

const MIB = 2 ** 20;

/** Option-like, traversal, newline, too long: no name or target field may take any of these. */
const HOSTILE = ["-x", "../x", "a\nb", "x".repeat(201)];
const HOSTILE_VOLUMES = [
	"-x.qcow2",
	"../x.qcow2",
	"a b.qcow2",
	"a\nb.qcow2",
	"x".repeat(201),
];
/** A snapshot name is lower case, at most 63 characters. */
const HOSTILE_SNAPSHOTS = [
	...HOSTILE,
	"x".repeat(64),
	"A",
	"a b",
	"a/b",
	"a;b",
];
/** Guest device names (`vda`, `sdb`, `nvme0n1`, `hdc`) that carry an option or a second word. */
const HOSTILE_TARGETS = ["-x", "vda --shrink", "../x", "a\nb", "x".repeat(40)];
/** Host files that are not absolute and normalised: an option, a relative path, `..`, `//`, a trailing `/`. */
const HOSTILE_FILES = [
	"-x",
	"relative/path",
	"../etc/shadow",
	"/tmp/../etc/shadow",
	"/tmp//x",
	"/tmp/./x",
	"/tmp/x/",
	"/tmp/a\nb",
	`/${"x".repeat(5000)}`,
];
/**
 * Legal domain names (a foreign VM made with plain virsh may have any of them) that a shell, XML or a path would
 * misread. `tag` names a file that the command-like ones would create if anything ran them.
 */
const oddDomainNames = (tag: string): string[] => [
	"a b",
	`a'b"c`,
	"ünï",
	"a;b",
	"a<b>&c",
	"a*b?",
	"$HOME",
	"%s%n",
	`$(touch ${tag})`,
	`\`touch ${tag}\``,
	`a;touch ${tag}`,
	`a&&touch ${tag}`,
];
const localSentinel = (tag: string) =>
	existsSync(tag) || existsSync(join(tmpdir(), tag));

/** The smallest machine the contract needs: a 64 MiB qcow2 disk, 1 vCPU, 512 MiB, UEFI, NAT, no CD. */
export function minimalSpec(
	name: string,
	caps: VmCapabilities,
	opts: { tpm?: boolean; uuid?: string } = {},
): DomainSpec {
	const mac = `52:54:00:${randomBytes(3)
		.toString("hex")
		.replace(/(..)(..)(..)/, "$1:$2:$3")}`;
	return {
		name,
		uuid: opts.uuid ?? randomUUID(),
		title: null,
		arch: caps.arch,
		accel: caps.accel,
		preset: "linux",
		vcpus: 1,
		memoryMiB: 512,
		maxMemoryMiB: 1024,
		firmware: { kind: "uefi", secureBoot: false },
		tpm: opts.tpm ?? false,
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
		nics: [{ mac, model: "virtio", source: { kind: "nat" } }],
		keymap: "en-us",
		video: "virtio",
		bootOrder: ["disk"],
		clipboard: false,
		createdAt: Date.now(),
	};
}

/** A unique name for one test; the `ct-` prefix is what the fixture's `cleanup` removes. */
export const contractName = (label: string): string =>
	`ct-${label}-${randomBytes(3).toString("hex")}`;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function until<T>(
	what: string,
	probe: () => Promise<T | null | undefined | false>,
	timeoutMs = 30_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(100);
	}
}

const waitState = (driver: VmDriver, name: string, state: MachineState) =>
	until(`${name} to be ${state}`, async () => {
		const detail = await driver.get(name);
		return detail?.state === state ? detail : null;
	});

async function rejectsWith(promise: Promise<unknown>, code: NeoErrorCode) {
	await expect(promise).rejects.toMatchObject({ code });
}

/**
 * Runs the VmDriver contract against one adapter. `factory` is called for every test, so a test never sees
 * another's machines. The mock runs every group; the real driver enables groups task by task.
 */
export function runVmContract(
	name: string,
	factory: () => Promise<VmContractFixture>,
	groups: VmContractGroup[],
	opts: { skip?: string[] } = {},
): void {
	describe(`VmDriver contract (${name})`, () => {
		let fx: VmContractFixture;
		let driver: VmDriver;
		// Tests whose name starts with an entry of `opts.skip` are reported as skipped (a real driver whose task
		// has not landed yet); never used by the mock.
		beforeEach(async (ctx) => {
			if (opts.skip?.some((prefix) => ctx.task.name.startsWith(prefix)))
				ctx.skip();
			fx = await factory();
			driver = fx.driver;
		});
		// Removing a machine on a real host (stop, undefine, disks, overlays, pool refresh) can take longer than the default 10 s of a hook.
		afterEach(async () => {
			await fx?.cleanup();
		}, 120_000);
		const nothingRan = async (tag: string): Promise<boolean> =>
			fx.sentinelExists ? !(await fx.sentinelExists(tag)) : !localSentinel(tag);

		if (groups.includes("core")) coreGroup();
		if (groups.includes("storage")) storageGroup();
		if (groups.includes("hardware")) hardwareGroup();
		if (groups.includes("snapshots")) snapshotsGroup();
		if (groups.includes("safety")) safetyGroup();
		if (groups.includes("backup")) backupGroup();
		if (groups.includes("backup-refused")) backupRefusedGroup();
		if (groups.includes("stats")) statsGroup();
		if (groups.includes("console")) consoleGroup();
		if (groups.includes("guest")) guestGroup();
		if (groups.includes("guest-scripted")) guestScriptedGroup();

		function guestGroup() {
			describe("guest", () => {
				const press: InputEvent[] = [{ type: "key", key: "Return" }];
				const exec = {
					path: "/bin/true",
					args: [],
					timeoutMs: 5000,
					maxOutputBytes: 100,
				};

				test("every guest call on a stopped machine is CONFLICT", async () => {
					const n = contractName("gstop");
					await fx.scratch(n);
					await rejectsWith(driver.input(n, press), "CONFLICT");
					await rejectsWith(driver.screenSize(n), "CONFLICT");
					await rejectsWith(driver.guestExec(n, exec), "CONFLICT");
					await rejectsWith(
						driver.guestFileRead(n, "/etc/hostname", 10),
						"CONFLICT",
					);
					await rejectsWith(
						driver.guestFileWrite(n, "/tmp/x", Buffer.from("x")),
						"CONFLICT",
					);
				});

				test("an unknown machine is NOT_FOUND or CONFLICT", async () => {
					const n = contractName("gnone");
					const either = {
						code: expect.stringMatching(/^(NOT_FOUND|CONFLICT)$/),
					};
					await expect(driver.input(n, press)).rejects.toMatchObject(either);
					await expect(driver.screenSize(n)).rejects.toMatchObject(either);
					await expect(driver.guestExec(n, exec)).rejects.toMatchObject(either);
				});

				test.each(["-rf", ...HOSTILE])(
					"hostile name %j is INVALID",
					async (hostile) => {
						await rejectsWith(driver.input(hostile, press), "INVALID");
						await rejectsWith(driver.screenSize(hostile), "INVALID");
						await rejectsWith(driver.guestExec(hostile, exec), "INVALID");
						await rejectsWith(
							driver.guestFileRead(hostile, "/x", 1),
							"INVALID",
						);
						await rejectsWith(
							driver.guestFileWrite(hostile, "/x", Buffer.from("x")),
							"INVALID",
						);
					},
				);
			});
		}

		function guestScriptedGroup() {
			describe("guest, scripted", () => {
				const script = (): NonNullable<VmContractFixture["scripted"]> => {
					if (!fx.scripted)
						throw new Error("this fixture has no scripted guest");
					return fx.scripted;
				};
				const exec = (maxOutputBytes = 1000) => ({
					path: "/bin/echo",
					args: ["hi", "there"],
					timeoutMs: 5000,
					maxOutputBytes,
				});

				test("input events are logged in the order they were sent", async () => {
					const n = contractName("gin");
					await fx.scratch(n, { running: true });
					await driver.input(n, [
						{ type: "pointer", x: 10, y: 20, buttons: 0 },
						{ type: "pointer", x: 10, y: 20, buttons: 1 },
						{ type: "pointer", x: 10, y: 20, buttons: 0 },
					]);
					await driver.input(n, [
						{ type: "text", text: "ls -la" },
						{ type: "key", key: "Return" },
						{ type: "scroll", x: 5, y: 6, dx: 0, dy: 3 },
					]);
					expect(script().inputLog(n)).toEqual([
						{ type: "pointer", x: 10, y: 20, buttons: 0 },
						{ type: "pointer", x: 10, y: 20, buttons: 1 },
						{ type: "pointer", x: 10, y: 20, buttons: 0 },
						{ type: "text", text: "ls -la" },
						{ type: "key", key: "Return" },
						{ type: "scroll", x: 5, y: 6, dx: 0, dy: 3 },
					]);
				});

				test("input that cannot be typed is INVALID and logs nothing", async () => {
					const n = contractName("gbad");
					await fx.scratch(n, { running: true });
					await rejectsWith(
						driver.input(n, [
							{ type: "key", key: "a" },
							{ type: "text", text: "ok→no" },
						]),
						"INVALID",
					);
					await rejectsWith(
						driver.input(n, [{ type: "key", key: "Hyper" }]),
						"INVALID",
					);
					expect(script().inputLog(n)).toEqual([]);
				});

				test("an aborted signal ends input before anything is sent", async () => {
					const n = contractName("gabort");
					await fx.scratch(n, { running: true });
					const controller = new AbortController();
					controller.abort(new Error("stop"));
					await expect(
						driver.input(n, [{ type: "key", key: "Return" }], {
							signal: controller.signal,
						}),
					).rejects.toThrow("stop");
					expect(script().inputLog(n)).toEqual([]);
				});

				test("screenSize is the size of the screen", async () => {
					const n = contractName("gsize");
					await fx.scratch(n, { running: true });
					expect(await driver.screenSize(n)).toEqual({
						width: 800,
						height: 600,
					});
				});

				test("guestExec returns what the script says; the default is exit 127", async () => {
					const n = contractName("gexec");
					await fx.scratch(n, { running: true });
					script().onExec("/bin/echo hi there", {
						stdout: "hi there\n",
					});
					expect(await driver.guestExec(n, exec())).toEqual({
						exitCode: 0,
						stdout: "hi there\n",
						stderr: "",
						truncated: false,
					});
					const unknown = await driver.guestExec(n, {
						...exec(),
						path: "/bin/nope",
					});
					expect(unknown.exitCode).toBe(127);
					script().onExec(/^\/bin\/false/, { exitCode: 1, stderr: "no\n" });
					expect(
						await driver.guestExec(n, {
							...exec(),
							path: "/bin/false",
							args: [],
						}),
					).toMatchObject({ exitCode: 1, stderr: "no\n" });
				});

				test("guestExec cuts the output at maxOutputBytes and says so", async () => {
					const n = contractName("gcut");
					await fx.scratch(n, { running: true });
					script().onExec(/^\/bin\/echo/, { stdout: "0123456789" });
					expect(await driver.guestExec(n, exec(4))).toMatchObject({
						stdout: "0123",
						truncated: true,
					});
				});

				test("guestExec without a guest agent is UNAVAILABLE", async () => {
					const n = contractName("gnoagent");
					await fx.scratch(n, { running: true });
					script().setAgent(n, false);
					await rejectsWith(driver.guestExec(n, exec()), "UNAVAILABLE");
					await rejectsWith(driver.guestFileRead(n, "/x", 10), "UNAVAILABLE");
					await rejectsWith(
						driver.guestFileWrite(n, "/x", Buffer.from("x")),
						"UNAVAILABLE",
					);
				});

				test("a file written can be read back, byte for byte", async () => {
					const n = contractName("gfile");
					await fx.scratch(n, { running: true });
					const data = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0x80]);
					await driver.guestFileWrite(n, "/tmp/data.bin", data, 0o600);
					expect(await driver.guestFileRead(n, "/tmp/data.bin", 100)).toEqual(
						data,
					);
					await driver.guestFileWrite(n, "/tmp/data.bin", Buffer.from("short"));
					expect(
						(await driver.guestFileRead(n, "/tmp/data.bin", 100)).toString(),
					).toBe("short");
				});

				test("a file larger than maxBytes is INVALID, a file of exactly maxBytes is read", async () => {
					const n = contractName("gcap");
					await fx.scratch(n, { running: true });
					await driver.guestFileWrite(n, "/tmp/ten", Buffer.alloc(10, "x"));
					expect((await driver.guestFileRead(n, "/tmp/ten", 10)).length).toBe(
						10,
					);
					await rejectsWith(driver.guestFileRead(n, "/tmp/ten", 9), "INVALID");
				});

				test("a missing file is NOT_FOUND; a bad path or mode is INVALID", async () => {
					const n = contractName("gmiss");
					await fx.scratch(n, { running: true });
					await rejectsWith(
						driver.guestFileRead(n, "/tmp/missing", 10),
						"NOT_FOUND",
					);
					await rejectsWith(driver.guestFileRead(n, "", 10), "INVALID");
					await rejectsWith(driver.guestFileRead(n, "/a\0b", 10), "INVALID");
					await rejectsWith(
						driver.guestFileWrite(n, "/tmp/x", Buffer.from("x"), 0o10000),
						"INVALID",
					);
				});
			});
		}

		function coreGroup() {
			describe("core", () => {
				test("capabilities lists an arch and at least one preset", async () => {
					const caps = await driver.capabilities();
					expect(["x86_64", "aarch64"]).toContain(caps.arch);
					expect(caps.presets.length).toBeGreaterThan(0);
				});

				test("a defined scratch machine is listed stopped, managed, with its preset", async () => {
					const n = contractName("list");
					await fx.scratch(n);
					const found = (await driver.list()).find((m) => m.name === n);
					expect(found).toBeDefined();
					expect(Machine.safeParse(found).success).toBe(true);
					expect(found?.state).toBe("stopped");
					expect(found?.managed).toBe(true);
					expect(found?.preset).toBe("linux");
				});

				test("get of an unknown name is null", async () => {
					expect(await driver.get(contractName("nope"))).toBeNull();
				});

				test("get shows the qcow2 disk in neo-vms, UEFI firmware, one NIC", async () => {
					const n = contractName("get");
					await fx.scratch(n);
					const detail = await driver.get(n);
					expect(MachineDetail.safeParse(detail).success).toBe(true);
					expect(detail?.disks).toHaveLength(1);
					expect(detail?.disks[0]).toMatchObject({
						format: "qcow2",
						pool: "neo-vms",
						volume: `${n}-disk0.qcow2`,
					});
					expect(detail?.firmware).toBe("uefi");
					expect(detail?.nics).toHaveLength(1);
				});

				describe("retire", () => {
					test("a stopped machine is undefined and gives its definition back; its disks stay and the definition defines it again", async () => {
						const n = contractName("retire");
						await fx.scratch(n, { tpm: true });
						const before = await driver.get(n);
						const { xml } = await driver.retire(n);
						expect(xml).toContain(n);
						expect(xml).toContain(before?.id ?? "no-id");
						expect(await driver.get(n)).toBeNull();
						expect((await driver.list()).some((m) => m.name === n)).toBe(false);
						// the disk is still there
						expect(
							(await driver.volumes("neo-vms")).some(
								(v) => v.name === `${n}-disk0.qcow2`,
							),
						).toBe(true);
						// and the machine comes back as it was: the same UUID, UEFI and TPM
						const again = await driver.defineXml(xml, "create");
						expect(again).toEqual({ name: n, uuid: before?.id });
						const detail = await driver.get(n);
						expect(detail).toMatchObject({
							id: before?.id,
							firmware: before?.firmware,
							tpm: true,
							state: "stopped",
						});
						expect(detail?.disks.map((d) => d.volume)).toEqual(
							before?.disks.map((d) => d.volume),
						);
					});

					test("a machine that runs is CONFLICT and stays defined", async () => {
						const n = contractName("retirerun");
						await fx.scratch(n, { running: true });
						await rejectsWith(driver.retire(n), "CONFLICT");
						expect(await driver.get(n)).not.toBeNull();
					}, 120_000);

					test("a machine with snapshots is CONFLICT and stays defined", async () => {
						const n = contractName("retiresnap");
						await fx.scratch(n);
						await driver.createSnapshot(n, {
							snapshot: "first",
							description: "",
							memory: false,
						});
						await rejectsWith(driver.retire(n), "CONFLICT");
						expect(await driver.get(n)).not.toBeNull();
					});

					test("an unknown machine is NOT_FOUND", async () => {
						await rejectsWith(driver.retire(contractName("gone")), "NOT_FOUND");
					});

					test.each(HOSTILE)("hostile name %j is INVALID", async (hostile) => {
						await rejectsWith(driver.retire(hostile), "INVALID");
					});
				});

				describe("memory the guest frees", () => {
					/** The machine as neod made it before it set anything about freed memory; `said` is what its balloon says instead. */
					const olderMachine = async (n: string, said = "") => {
						await fx.scratch(n);
						await driver.defineXml(
							(await driver.dumpXml(n)).replace(
								/ freePageReporting=(['"])on\1/,
								said,
							),
							"replace",
						);
					};

					test("goes back to the host for a new machine, and there is nothing to add", async () => {
						const n = contractName("freednew");
						await fx.scratch(n);
						expect((await driver.get(n))?.freedMemory).toEqual({
							now: true,
							next: true,
						});
						expect(await driver.returnFreedMemory(n)).toEqual({
							outcome: "unchanged",
							reason: null,
						});
					});

					test("an older machine that runs gets it for its next start, and nothing else is said to wait", async () => {
						const n = contractName("freedold");
						await olderMachine(n);
						await driver.power(n, "start");
						await waitState(driver, n, "running");
						const before = await driver.get(n);
						expect(before?.freedMemory).toEqual({ now: false, next: false });
						expect(await driver.returnFreedMemory(n)).toEqual({
							outcome: "added",
							reason: null,
						});
						expect(await driver.get(n)).toMatchObject({
							id: before?.id,
							state: "running",
							freedMemory: { now: false, next: true },
							pendingRestart: [],
							disks: before?.disks.map((d) => ({ path: d.path })),
						});
						expect((await driver.returnFreedMemory(n)).outcome).toBe(
							"unchanged",
						);
						await driver.power(n, "forceOff");
						await waitState(driver, n, "stopped");
						await driver.power(n, "start");
						await waitState(driver, n, "running");
						expect((await driver.get(n))?.freedMemory).toEqual({
							now: true,
							next: true,
						});
					}, 120_000);

					test("the owner's off stays", async () => {
						const n = contractName("freedoff");
						await olderMachine(n, " freePageReporting='off'");
						expect((await driver.returnFreedMemory(n)).outcome).toBe("left");
						expect(await driver.dumpXml(n)).toMatch(
							/freePageReporting=['"]off['"]/,
						);
						expect((await driver.get(n))?.freedMemory).toEqual({
							now: false,
							next: false,
						});
					});

					test("an unknown machine is NOT_FOUND", async () => {
						await rejectsWith(
							driver.returnFreedMemory(contractName("gone")),
							"NOT_FOUND",
						);
					});

					test.each(HOSTILE)("hostile name %j is INVALID", async (hostile) => {
						await rejectsWith(driver.returnFreedMemory(hostile), "INVALID");
					});
				});

				test("start, pause, resume, forceOff move through running, paused, running, stopped", async () => {
					const n = contractName("power");
					await fx.scratch(n);
					await driver.power(n, "start");
					await waitState(driver, n, "running");
					await driver.power(n, "pause");
					await waitState(driver, n, "paused");
					await driver.power(n, "resume");
					await waitState(driver, n, "running");
					await driver.power(n, "forceOff");
					await waitState(driver, n, "stopped");
				}, 120_000);

				test("start of a running machine is CONFLICT", async () => {
					const n = contractName("twice");
					await fx.scratch(n, { running: true });
					await rejectsWith(driver.power(n, "start"), "CONFLICT");
				}, 120_000);

				test("shutdown of a stopped machine is CONFLICT", async () => {
					const n = contractName("down");
					await fx.scratch(n);
					await rejectsWith(driver.power(n, "shutdown"), "CONFLICT");
				});

				test("watch reports an event for the machine after start and stops after unsubscribe", async () => {
					const n = contractName("watch");
					await fx.scratch(n);
					const events: VmEvent[] = [];
					const unsubscribe = driver.watch((e) => {
						events.push(e);
					});
					await driver.power(n, "start");
					await until("an event for the machine", async () =>
						events.some((e) => e.type === "domain" && e.name === n),
					);
					unsubscribe();
					await sleep(500);
					const seen = events.length;
					await driver.power(n, "forceOff");
					await sleep(1000);
					expect(events.length).toBe(seen);
				}, 120_000);

				test("define of an existing name is CONFLICT", async () => {
					const n = contractName("dup");
					await fx.scratch(n);
					const caps = await driver.capabilities();
					await rejectsWith(driver.define(minimalSpec(n, caps)), "CONFLICT");
				});

				test("setTitle sets and clears the title", async () => {
					const n = contractName("title");
					await fx.scratch(n);
					await driver.setTitle(n, "Build box");
					expect((await driver.get(n))?.title).toBe("Build box");
					await driver.setTitle(n, null);
					expect((await driver.get(n))?.title).toBeNull();
				});

				test("deleteMachine keeps the disk unless deleteDisks", async () => {
					const keep = contractName("keep");
					const drop = contractName("drop");
					await fx.scratch(keep);
					await fx.scratch(drop);
					await driver.deleteMachine(keep, { deleteDisks: false });
					await driver.deleteMachine(drop, { deleteDisks: true });
					expect(await driver.get(keep)).toBeNull();
					expect(await driver.get(drop)).toBeNull();
					const names = (await driver.volumes("neo-vms")).map((v) => v.name);
					expect(names).toContain(`${keep}-disk0.qcow2`);
					expect(names).not.toContain(`${drop}-disk0.qcow2`);
				});

				test("deleteMachine with deleteDisks leaves no volume of the machine in neo-vms", async () => {
					const n = contractName("clean");
					const other = contractName("other");
					await fx.scratch(n);
					await fx.scratch(other);
					await driver.deleteMachine(n, { deleteDisks: true });
					const names = (await driver.volumes("neo-vms")).map((v) => v.name);
					expect(names.filter((v) => v.startsWith(`${n}-`))).toEqual([]);
					// Another machine's disk is untouched.
					expect(names).toContain(`${other}-disk0.qcow2`);
					expect(await driver.get(other)).not.toBeNull();
				});

				test("materializeNvram keeps a stopped machine stopped, refuses a running one", async () => {
					const n = contractName("nvram");
					const running = contractName("nvramrun");
					await fx.scratch(n);
					await driver.materializeNvram(n);
					expect((await driver.get(n))?.state).toBe("stopped");
					await fx.scratch(running, { running: true });
					await rejectsWith(driver.materializeNvram(running), "CONFLICT");
					await rejectsWith(
						driver.materializeNvram(contractName("nope")),
						"NOT_FOUND",
					);
				}, 120_000);

				test("deleteMachine of an unknown name is NOT_FOUND", async () => {
					await rejectsWith(
						driver.deleteMachine(contractName("nope"), { deleteDisks: false }),
						"NOT_FOUND",
					);
				});

				test.each(["-rf", ...HOSTILE])(
					"hostile name %j is INVALID",
					async (hostile) => {
						await rejectsWith(driver.get(hostile), "INVALID");
						await rejectsWith(driver.power(hostile, "start"), "INVALID");
						await rejectsWith(driver.setTitle(hostile, "x"), "INVALID");
						await rejectsWith(
							driver.deleteMachine(hostile, { deleteDisks: true }),
							"INVALID",
						);
						await rejectsWith(driver.snapshots(hostile), "INVALID");
						await rejectsWith(
							driver.createSnapshot(hostile, {
								snapshot: "ok",
								description: "",
								memory: false,
							}),
							"INVALID",
						);
						await rejectsWith(driver.revertSnapshot(hostile, "ok"), "INVALID");
						await rejectsWith(driver.deleteSnapshot(hostile, "ok"), "INVALID");
						await rejectsWith(
							driver.expandDisk(hostile, "vda", MIB),
							"INVALID",
						);
						await rejectsWith(
							driver.addDisk(hostile, MIB, "virtio"),
							"INVALID",
						);
						await rejectsWith(driver.setCdrom(hostile, null, null), "INVALID");
						await rejectsWith(
							driver.updateHardware(hostile, { vcpus: 2 }),
							"INVALID",
						);
					},
				);

				test("odd but legal domain names are plain data: unknown machine, nothing runs", async () => {
					const tag = `ct-pwn-${randomBytes(4).toString("hex")}`;
					for (const odd of oddDomainNames(tag)) {
						expect(await driver.get(odd), odd).toBeNull();
						await rejectsWith(driver.power(odd, "start"), "NOT_FOUND");
						await rejectsWith(driver.setTitle(odd, "x"), "NOT_FOUND");
						await rejectsWith(
							driver.deleteMachine(odd, { deleteDisks: true }),
							"NOT_FOUND",
						);
						await rejectsWith(driver.snapshots(odd), "NOT_FOUND");
						await rejectsWith(driver.expandDisk(odd, "vda", MIB), "NOT_FOUND");
					}
					expect(await nothingRan(tag)).toBe(true);
				}, 120_000);

				test("odd titles are stored as plain data", async () => {
					const n = contractName("oddtitle");
					await fx.scratch(n);
					const tag = `ct-pwn-${randomBytes(4).toString("hex")}`;
					for (const title of [
						`a'b"c`,
						`$(touch ${tag})`,
						`\`touch ${tag}\``,
						"ünï <b>&amp;",
						"a;b|c",
						// values that look like options of virsh itself
						"--live",
						"--config",
						"-x",
					]) {
						await driver.setTitle(n, title);
						expect((await driver.get(n))?.title, title).toBe(title);
					}
					expect(await nothingRan(tag)).toBe(true);
				}, 120_000);

				// The real driver builds the NVRAM path and the volume names from the name: a foreign domain name that is not
				// a machine name must not be definable.
				test.each([
					"Foreign VM",
					"a'b",
					"$(x)",
					"`x`",
					"UPPER",
					"ünï",
					"a_b",
					"a",
					"x".repeat(41),
					...HOSTILE,
				])("define refuses the name %j (not a machine name)", async (bad) => {
					const caps = await driver.capabilities();
					await rejectsWith(driver.define(minimalSpec(bad, caps)), "INVALID");
					expect((await driver.list()).some((m) => m.name === bad)).toBe(false);
				});

				test.each([
					["a disk volume", "volume", "-x.qcow2"],
					["a disk volume", "volume", "../x.qcow2"],
					["a disk volume", "volume", "a b.qcow2"],
					["a disk target", "target", "-x"],
					["a disk target", "target", "vda --shrink"],
					["a disk target", "target", "../x"],
				] as const)("define refuses %s %j", async (_what, field, bad) => {
					const n = contractName("defbad");
					const caps = await driver.capabilities();
					const spec = minimalSpec(n, caps);
					const disk = spec.disks[0];
					if (!disk) throw new Error("minimalSpec has a disk");
					spec.disks[0] = { ...disk, [field]: bad };
					await rejectsWith(driver.define(spec), "INVALID");
					expect(await driver.get(n)).toBeNull();
				});

				test.each([
					[{ target: "-x", image: null }],
					[{ target: "sda --x", image: null }],
					[{ target: "sda", image: { pool: "neo-iso", volume: "../x.iso" } }],
					[{ target: "sda", image: { pool: "neo-iso", volume: "-x.iso" } }],
				] as const)("define refuses the CD drive %j", async (cd) => {
					const n = contractName("cdbad");
					const caps = await driver.capabilities();
					const spec = minimalSpec(n, caps);
					spec.cdroms = [{ target: cd.target, image: cd.image }];
					await rejectsWith(driver.define(spec), "INVALID");
					expect(await driver.get(n)).toBeNull();
				});
			});
		}

		function storageGroup() {
			describe("storage", () => {
				const vol = () => `${contractName("vol")}.qcow2`;

				test("pools include neo-vms and neo-iso with capacity", async () => {
					const pools = await driver.pools();
					for (const wanted of ["neo-vms", "neo-iso"]) {
						const pool = pools.find((p) => p.name === wanted);
						expect(pool?.active).toBe(true);
						expect(pool?.capacityBytes).toBeGreaterThan(0);
					}
				});

				test("createVolume, volumes and deleteVolume round-trip", async () => {
					const v = vol();
					await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
					const found = (await driver.volumes("neo-vms")).find(
						(x) => x.name === v,
					);
					expect(found).toMatchObject({
						format: "qcow2",
						capacityBytes: 16 * MIB,
					});
					await driver.deleteVolume("neo-vms", v);
					expect(
						(await driver.volumes("neo-vms")).some((x) => x.name === v),
					).toBe(false);
				});

				test("createVolume of an existing name is CONFLICT", async () => {
					const v = vol();
					await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
					await rejectsWith(
						driver.createVolume("neo-vms", v, 16 * MIB, "qcow2"),
						"CONFLICT",
					);
				});

				test("resizeVolume to the same or a smaller size is INVALID", async () => {
					const v = vol();
					await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
					await rejectsWith(
						driver.resizeVolume("neo-vms", v, 16 * MIB, "qcow2"),
						"INVALID",
					);
					await rejectsWith(
						driver.resizeVolume("neo-vms", v, 8 * MIB, "qcow2"),
						"INVALID",
					);
				});

				test("resizeVolume grows", async () => {
					const v = vol();
					await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
					await driver.resizeVolume("neo-vms", v, 32 * MIB, "qcow2");
					const found = (await driver.volumes("neo-vms")).find(
						(x) => x.name === v,
					);
					expect(found?.capacityBytes).toBe(32 * MIB);
				});

				test("cloneVolume copies the capacity", async () => {
					const v = vol();
					const copy = vol();
					await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
					await driver.cloneVolume("neo-vms", v, copy, "qcow2");
					const found = (await driver.volumes("neo-vms")).find(
						(x) => x.name === copy,
					);
					expect(found?.capacityBytes).toBe(16 * MIB);
				});

				test.each(HOSTILE_VOLUMES)(
					"hostile volume name %j is INVALID for every volume operation",
					async (hostile) => {
						const v = vol();
						await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
						const before = (await driver.volumes("neo-vms")).map((x) => x.name);
						await rejectsWith(
							driver.createVolume("neo-vms", hostile, 16 * MIB, "qcow2"),
							"INVALID",
						);
						await rejectsWith(
							driver.deleteVolume("neo-vms", hostile),
							"INVALID",
						);
						await rejectsWith(
							driver.resizeVolume("neo-vms", hostile, 32 * MIB, "qcow2"),
							"INVALID",
						);
						await rejectsWith(
							driver.cloneVolume("neo-vms", hostile, vol(), "qcow2"),
							"INVALID",
						);
						await rejectsWith(
							driver.cloneVolume("neo-vms", v, hostile, "qcow2"),
							"INVALID",
						);
						await rejectsWith(
							driver.convertVolume(
								{ pool: "neo-vms", volume: hostile, format: "qcow2" },
								{ pool: "neo-vms", volume: vol(), format: "raw" },
							),
							"INVALID",
						);
						await rejectsWith(
							driver.convertVolume(
								{ pool: "neo-vms", volume: v, format: "qcow2" },
								{ pool: "neo-vms", volume: hostile, format: "raw" },
							),
							"INVALID",
						);
						await rejectsWith(
							driver.uploadVolume("neo-vms", hostile, join(tmpdir(), "x")),
							"INVALID",
						);
						await rejectsWith(
							driver.downloadVolume("neo-vms", hostile, join(tmpdir(), "x")),
							"INVALID",
						);
						expect(
							(await driver.volumes("neo-vms")).map((x) => x.name),
						).toEqual(before);
					},
				);

				describe("backupDisk", () => {
					const POOL_DIR = "/var/lib/libvirt/images/neo-vms";
					const ID = "bakcontract1";
					const scratchOf = () => `neo-backup-${ID}-vda.qcow2`;
					const left = async () =>
						(await driver.volumes("neo-vms")).filter((v) =>
							v.name.startsWith("neo-backup-"),
						);

					test("a copy of a stopped machine's disk is a qcow2 volume in the machine pool that the caller removes", async () => {
						const n = contractName("bakstop");
						await fx.scratch(n);
						const progress: number[] = [];
						const made = await driver.backupDisk(n, "vda", {
							id: ID,
							quiesce: false,
							scratchDir: POOL_DIR,
							onProgress: (p) => progress.push(p),
						});
						expect(made).toMatchObject({
							file: `${POOL_DIR}/${scratchOf()}`,
							format: "qcow2",
						});
						expect(progress.at(-1)).toBe(100);
						expect(
							(await driver.volumes("neo-vms")).find(
								(v) => v.name === scratchOf(),
							),
						).toMatchObject({ format: "qcow2" });
						await driver.deleteVolume("neo-vms", scratchOf());
						expect(await left()).toEqual([]);
					});

					test("a copy of a running machine's disk leaves the machine running", async () => {
						const n = contractName("bakrun");
						await fx.scratch(n, { running: true });
						const made = await driver.backupDisk(n, "vda", {
							id: ID,
							quiesce: true,
							scratchDir: POOL_DIR,
						});
						// libvirt's backup-begin cannot quiesce: the copy is crash-consistent and says so.
						expect(made.quiesced).toBe(false);
						expect((await driver.get(n))?.state).toBe("running");
						await driver.deleteVolume("neo-vms", scratchOf());
						expect(await left()).toEqual([]);
					}, 120_000);

					test.each([
						["an id that is no job id", "../../etc", "vda", POOL_DIR],
						[
							"a scratch directory that is not the machine pool",
							ID,
							"vda",
							"/tmp",
						],
						["a disk name with an option in it", ID, "-x", POOL_DIR],
					])("refuses %s", async (_what, id, target, scratchDir) => {
						const n = contractName("bakbad");
						await fx.scratch(n);
						await rejectsWith(
							driver.backupDisk(n, target, { id, quiesce: false, scratchDir }),
							"INVALID",
						);
						expect(await left()).toEqual([]);
					});

					test("a disk the machine does not have is NOT_FOUND", async () => {
						const n = contractName("baknone");
						await fx.scratch(n);
						await rejectsWith(
							driver.backupDisk(n, "vdz", {
								id: ID,
								quiesce: false,
								scratchDir: POOL_DIR,
							}),
							"NOT_FOUND",
						);
						expect(await left()).toEqual([]);
					});

					test("a cancelled copy leaves no volume", async () => {
						const n = contractName("bakstopped");
						await fx.scratch(n);
						const cancelled = new AbortController();
						cancelled.abort();
						await expect(
							driver.backupDisk(n, "vda", {
								id: ID,
								quiesce: false,
								scratchDir: POOL_DIR,
								signal: cancelled.signal,
							}),
						).rejects.toThrow();
						expect(await left()).toEqual([]);
					});
				});

				describe("readVolume and writeVolume", () => {
					const collect = async (stream: Readable): Promise<Buffer> => {
						const chunks: Buffer[] = [];
						for await (const chunk of stream) chunks.push(chunk as Buffer);
						return Buffer.concat(chunks);
					};
					const rawVolume = async (size = 16 * MIB) => {
						const v = `${contractName("rawv")}.img`;
						await driver.createVolume("neo-vms", v, size, "raw");
						return v;
					};

					test("a volume is read whole: the byte count is what the stream carries, and a copy of it reads back the same", async () => {
						const src = await rawVolume();
						const dst = await rawVolume();
						const head = randomBytes(4 * MIB);
						await driver.writeVolume(
							"neo-vms",
							src,
							head.length,
							Readable.from([head]),
						);
						const read = await driver.readVolume("neo-vms", src);
						// a raw volume is its capacity long, the written part first and zeros after it
						expect(read.bytes).toBe(16 * MIB);
						const whole = await collect(read.stream);
						expect(whole.length).toBe(read.bytes);
						expect(whole.subarray(0, head.length).equals(head)).toBe(true);
						expect(whole.subarray(head.length).every((b) => b === 0)).toBe(
							true,
						);
						await driver.writeVolume(
							"neo-vms",
							dst,
							read.bytes,
							Readable.from([whole]),
						);
						const back = await driver.readVolume("neo-vms", dst);
						expect((await collect(back.stream)).equals(whole)).toBe(true);
					});

					test("a short write at the start does not cut the rest of the file off", async () => {
						const v = await rawVolume(MIB);
						const base = randomBytes(64);
						await driver.writeVolume(
							"neo-vms",
							v,
							base.length,
							Readable.from([base]),
						);
						await driver.writeVolume(
							"neo-vms",
							v,
							2,
							Readable.from([Buffer.alloc(2, 5)]),
						);
						const expected = Buffer.from(base);
						Buffer.alloc(2, 5).copy(expected, 0);
						const read = await driver.readVolume("neo-vms", v);
						const whole = await collect(read.stream);
						expect(read.bytes).toBe(MIB);
						expect(whole.subarray(0, 64).equals(expected)).toBe(true);
						expect(whole.subarray(64).every((b) => b === 0)).toBe(true);
					});

					test("a write at an offset lands there and leaves everything else as it was (a copy that skips the empty parts)", async () => {
						const v = await rawVolume(MIB);
						const head = randomBytes(128);
						await driver.writeVolume(
							"neo-vms",
							v,
							head.length,
							Readable.from([head]),
						);
						const piece = randomBytes(100);
						await driver.writeVolume(
							"neo-vms",
							v,
							piece.length,
							Readable.from([piece]),
							{ offset: MIB - 100 },
						);
						const read = await driver.readVolume("neo-vms", v);
						const whole = await collect(read.stream);
						expect(read.bytes).toBe(MIB);
						expect(whole.subarray(0, 128).equals(head)).toBe(true);
						expect(whole.subarray(128, MIB - 100).every((b) => b === 0)).toBe(
							true,
						);
						expect(whole.subarray(MIB - 100).equals(piece)).toBe(true);
						// past the end of the volume it is refused
						await rejectsWith(
							driver.writeVolume(
								"neo-vms",
								v,
								101,
								Readable.from([randomBytes(101)]),
								{
									offset: MIB - 100,
								},
							),
							"INVALID",
						);
					});

					// A guest writes the first bytes of its raw disk. Whatever they look like, the disk stays raw: the caller's word decides.
					// (A QED header that names no file: libvirt takes the volume for qed. The real files are in the real-host tests.)
					test("a raw volume whose first bytes look like another image format is copied and grown as raw, and is no qcow2", async () => {
						const v = await rawVolume(4 * MIB);
						const head = Buffer.alloc(64 * 1024);
						head.write("QED\0", 0, "latin1");
						head.writeUInt32LE(65536, 4); // cluster size
						head.writeUInt32LE(4, 8); // table size
						head.writeUInt32LE(1, 12); // header size, in clusters
						head.writeBigUInt64LE(BigInt(MIB), 40); // image size
						await driver.writeVolume(
							"neo-vms",
							v,
							head.length,
							Readable.from([head]),
						);
						const copy = `${contractName("rawc")}.img`;
						await driver.cloneVolume("neo-vms", v, copy, "raw");
						const read = await driver.readVolume("neo-vms", copy);
						const whole = await collect(read.stream);
						expect(read.bytes).toBe(4 * MIB);
						expect(whole.subarray(0, head.length).equals(head)).toBe(true);
						expect(whole.subarray(head.length).every((b) => b === 0)).toBe(
							true,
						);
						await driver.resizeVolume("neo-vms", v, 8 * MIB, "raw");
						const grown = await driver.readVolume("neo-vms", v);
						const after = await collect(grown.stream);
						expect(grown.bytes).toBe(8 * MIB);
						expect(after.subarray(0, head.length).equals(head)).toBe(true);
						await rejectsWith(
							driver.cloneVolume(
								"neo-vms",
								v,
								`${contractName("rawq")}.qcow2`,
								"qcow2",
							),
							"INVALID",
						);
						await rejectsWith(
							driver.convertVolume(
								{ pool: "neo-vms", volume: v, format: "raw" },
								{
									pool: "neo-vms",
									volume: `${contractName("rawq")}.qcow2`,
									format: "qcow2",
								},
							),
							"INVALID",
						);
					});

					test("a sparse qcow2 volume is read as the bytes of its file, far less than its capacity", async () => {
						const v = vol();
						await driver.createVolume("neo-vms", v, 64 * MIB, "qcow2");
						const read = await driver.readVolume("neo-vms", v);
						expect(read.bytes).toBeGreaterThan(0);
						expect(read.bytes).toBeLessThan(64 * MIB);
						expect((await collect(read.stream)).length).toBe(read.bytes);
					});

					test("a volume that does not exist is NOT_FOUND to read and to write", async () => {
						await rejectsWith(driver.readVolume("neo-vms", vol()), "NOT_FOUND");
						await rejectsWith(
							driver.writeVolume("neo-vms", vol(), 4, Readable.from(["abcd"])),
							"NOT_FOUND",
						);
					});

					test("more bytes than the volume holds are refused before anything is written", async () => {
						const v = await rawVolume(MIB);
						const result = driver.writeVolume(
							"neo-vms",
							v,
							2 * MIB,
							Readable.from([Buffer.alloc(2 * MIB, 1)]),
						);
						await expect(result).rejects.toBeInstanceOf(Error);
						const read = await driver.readVolume("neo-vms", v);
						expect((await collect(read.stream)).every((b) => b === 0)).toBe(
							true,
						);
					});

					test("a source that gives fewer bytes than it said fails the write", async () => {
						const v = await rawVolume();
						await expect(
							driver.writeVolume(
								"neo-vms",
								v,
								MIB,
								Readable.from([Buffer.alloc(MIB / 2, 1)]),
							),
						).rejects.toBeInstanceOf(Error);
					});

					test("a signal that has fired stops both", async () => {
						const v = await rawVolume();
						const stopped = AbortSignal.abort();
						await expect(
							driver.readVolume("neo-vms", v, { signal: stopped }),
						).rejects.toBeInstanceOf(Error);
						await expect(
							driver.writeVolume(
								"neo-vms",
								v,
								MIB,
								Readable.from([Buffer.alloc(MIB)]),
								{ signal: stopped },
							),
						).rejects.toBeInstanceOf(Error);
					});

					test("the signal ends a read that is under way", async () => {
						const v = await rawVolume(64 * MIB);
						const stop = new AbortController();
						const read = await driver.readVolume("neo-vms", v, {
							signal: stop.signal,
						});
						let seen = 0;
						const outcome = (async () => {
							for await (const chunk of read.stream) {
								seen += (chunk as Buffer).length;
								if (seen > 0) stop.abort();
							}
						})();
						// either the stream throws or it ends early; it never delivers all of a volume that was told to stop
						await outcome.catch(() => undefined);
						expect(seen).toBeLessThan(64 * MIB);
					});

					test.each(HOSTILE_VOLUMES)(
						"hostile volume name %j is INVALID",
						async (hostile) => {
							await rejectsWith(
								driver.readVolume("neo-vms", hostile),
								"INVALID",
							);
							await rejectsWith(
								driver.writeVolume("neo-vms", hostile, 1, Readable.from(["a"])),
								"INVALID",
							);
						},
					);

					test("an unknown pool is INVALID", async () => {
						await rejectsWith(
							driver.readVolume("neo-other" as never, "x.img"),
							"INVALID",
						);
						await rejectsWith(
							driver.writeVolume(
								"neo-other" as never,
								"x.img",
								1,
								Readable.from(["a"]),
							),
							"INVALID",
						);
					});
				});

				test.each(HOSTILE_FILES)(
					"uploadVolume and downloadVolume refuse the host file %j",
					async (file) => {
						const v = vol();
						await driver.createVolume("neo-vms", v, 16 * MIB, "qcow2");
						await rejectsWith(
							driver.uploadVolume("neo-vms", v, file),
							"INVALID",
						);
						await rejectsWith(
							driver.downloadVolume("neo-vms", v, file),
							"INVALID",
						);
					},
				);
			});
		}

		function hardwareGroup() {
			describe("hardware", () => {
				test("vcpus on a stopped machine apply without pending", async () => {
					const n = contractName("cpu");
					await fx.scratch(n);
					const result = await driver.updateHardware(n, { vcpus: 2 });
					expect(result.pendingRestart).toEqual([]);
					expect((await driver.get(n))?.vcpus).toBe(2);
				});

				test("vcpus on a running machine are pendingRestart", async () => {
					const n = contractName("cpurun");
					await fx.scratch(n, { running: true });
					const result = await driver.updateHardware(n, { vcpus: 2 });
					expect(result.pendingRestart).toContain("vcpus");
					expect((await driver.get(n))?.pendingRestart).toContain("vcpus");
				}, 120_000);

				test("memory below the maximum applies live on a running machine", async () => {
					const n = contractName("mem");
					await fx.scratch(n, { running: true });
					const result = await driver.updateHardware(n, { memoryMiB: 768 });
					expect(result.appliedLive).toContain("memoryMiB");
					expect(result.pendingRestart).toEqual([]);
					expect((await driver.get(n))?.memoryMiB).toBe(768);
				}, 120_000);

				test("maxMemory on a running machine is pending", async () => {
					const n = contractName("maxmem");
					await fx.scratch(n, { running: true });
					const result = await driver.updateHardware(n, { maxMemoryMiB: 2048 });
					expect(result.pendingRestart).toContain("maxMemory");
				}, 120_000);

				test("clipboard toggles and is pending on a running machine", async () => {
					const stopped = contractName("clip");
					await fx.scratch(stopped);
					expect((await driver.get(stopped))?.clipboard).toBe(false);
					const applied = await driver.updateHardware(stopped, {
						clipboard: true,
					});
					expect(applied.pendingRestart).toEqual([]);
					expect((await driver.get(stopped))?.clipboard).toBe(true);
					await driver.updateHardware(stopped, { clipboard: false });
					expect((await driver.get(stopped))?.clipboard).toBe(false);

					const running = contractName("cliprun");
					await fx.scratch(running, { running: true });
					const pending = await driver.updateHardware(running, {
						clipboard: true,
					});
					expect(pending.pendingRestart).toContain("clipboard");
					const detail = await driver.get(running);
					// the setting that waits for the restart
					expect(detail?.clipboard).toBe(true);
					expect(detail?.pendingRestart).toContain("clipboard");
					// back to what the running machine has: nothing waits any more
					const undone = await driver.updateHardware(running, {
						clipboard: false,
					});
					expect(undone.pendingRestart).not.toContain("clipboard");
					expect((await driver.get(running))?.clipboard).toBe(false);
				}, 120_000);

				test("expandDisk to the same or smaller size is INVALID, running and stopped", async () => {
					const stopped = contractName("shrink");
					await fx.scratch(stopped);
					const capacity =
						(await driver.get(stopped))?.disks[0]?.capacityBytes ?? 0;
					expect(capacity).toBeGreaterThan(0);
					await rejectsWith(
						driver.expandDisk(stopped, "vda", capacity),
						"INVALID",
					);
					await rejectsWith(
						driver.expandDisk(stopped, "vda", capacity - MIB),
						"INVALID",
					);
					const running = contractName("shrinkrun");
					await fx.scratch(running, { running: true });
					await rejectsWith(
						driver.expandDisk(running, "vda", capacity),
						"INVALID",
					);
					await rejectsWith(
						driver.expandDisk(running, "vda", capacity - MIB),
						"INVALID",
					);
				}, 120_000);

				test("expandDisk grows a running and a stopped disk", async () => {
					const stopped = contractName("grow");
					await fx.scratch(stopped);
					await driver.expandDisk(stopped, "vda", 128 * MIB);
					expect((await driver.get(stopped))?.disks[0]?.capacityBytes).toBe(
						128 * MIB,
					);
					const running = contractName("growrun");
					await fx.scratch(running, { running: true });
					await driver.expandDisk(running, "vda", 256 * MIB);
					expect((await driver.get(running))?.disks[0]?.capacityBytes).toBe(
						256 * MIB,
					);
				}, 120_000);

				test("addDisk with nvme is INVALID, on the mock as on the host", async () => {
					const n = contractName("nvme");
					await fx.scratch(n);
					await rejectsWith(driver.addDisk(n, 32 * MIB, "nvme"), "INVALID");
					expect((await driver.get(n))?.disks).toHaveLength(1);
				});

				test("addDisk returns vdb and get shows two disks", async () => {
					const n = contractName("add");
					await fx.scratch(n);
					expect(await driver.addDisk(n, 32 * MIB, "virtio")).toBe("vdb");
					expect((await driver.get(n))?.disks.map((d) => d.target)).toEqual([
						"vda",
						"vdb",
					]);
				});

				test("a running machine takes only virtio disks, and only a stopped one gets a first CD drive", async () => {
					const n = contractName("hot");
					const iso = `${contractName("hotimg")}.iso`;
					await driver.createVolume("neo-iso", iso, MIB, "raw");
					await fx.scratch(n, { running: true });
					await rejectsWith(driver.addDisk(n, 32 * MIB, "sata"), "CONFLICT");
					await rejectsWith(
						driver.setCdrom(n, null, { pool: "neo-iso", volume: iso }),
						"CONFLICT",
					);
					expect((await driver.get(n))?.disks).toHaveLength(1);
					expect((await driver.get(n))?.cdroms).toHaveLength(0);
				}, 120_000);

				test("Secure Boot cannot change on a running machine", async () => {
					const n = contractName("sb");
					await fx.scratch(n, { running: true });
					await rejectsWith(
						driver.updateHardware(n, {
							secureBoot: { enabled: true, resetNvram: true },
						}),
						"CONFLICT",
					);
				}, 120_000);

				test("setCdrom inserts and ejects a library image", async () => {
					const n = contractName("cd");
					const iso = `${contractName("img")}.iso`;
					await driver.createVolume("neo-iso", iso, MIB, "raw");
					await fx.scratch(n);
					const image = { pool: "neo-iso" as const, volume: iso };
					await driver.setCdrom(n, null, image);
					const inserted = (await driver.get(n))?.cdroms[0];
					expect(inserted?.image).toEqual(image);
					await driver.setCdrom(n, inserted?.target ?? null, null);
					expect((await driver.get(n))?.cdroms[0]?.image).toBeNull();
				});

				test.each(HOSTILE_TARGETS)(
					"hostile disk target %j is INVALID for expandDisk and setCdrom",
					async (hostile) => {
						const n = contractName("hosttgt");
						await fx.scratch(n);
						const capacity =
							(await driver.get(n))?.disks[0]?.capacityBytes ?? 0;
						await rejectsWith(
							driver.expandDisk(n, hostile, capacity + MIB),
							"INVALID",
						);
						await rejectsWith(driver.setCdrom(n, hostile, null), "INVALID");
						const detail = await driver.get(n);
						expect(detail?.disks[0]?.capacityBytes).toBe(capacity);
						expect(detail?.disks).toHaveLength(1);
					},
				);

				test.each(["-x.iso", "../x.iso", "a b.iso", "a\nb.iso"])(
					"hostile image name %j is INVALID for setCdrom",
					async (volume) => {
						const n = contractName("hostimg");
						await fx.scratch(n);
						await rejectsWith(
							driver.setCdrom(n, null, { pool: "neo-iso", volume }),
							"INVALID",
						);
						expect((await driver.get(n))?.cdroms[0]?.image ?? null).toBeNull();
					},
				);

				test("autostart toggles", async () => {
					const n = contractName("auto");
					await fx.scratch(n);
					await driver.updateHardware(n, { autostart: true });
					expect((await driver.get(n))?.autostart).toBe(true);
					await driver.updateHardware(n, { autostart: false });
					expect((await driver.get(n))?.autostart).toBe(false);
				});

				test("bootOrder round-trips", async () => {
					const n = contractName("boot");
					const iso = `${contractName("bootimg")}.iso`;
					await driver.createVolume("neo-iso", iso, MIB, "raw");
					await fx.scratch(n);
					// A device that is not there cannot boot: the machine gets its CD drive first.
					await driver.setCdrom(n, null, { pool: "neo-iso", volume: iso });
					await driver.updateHardware(n, { bootOrder: ["cdrom", "disk"] });
					expect((await driver.get(n))?.bootOrder).toEqual(["cdrom", "disk"]);
				});
			});
		}

		function snapshotsGroup() {
			describe("snapshots", () => {
				test("a stopped snapshot is listed without memory and revert keeps the machine stopped", async () => {
					const n = contractName("snap");
					await fx.scratch(n);
					const made = await driver.createSnapshot(n, {
						snapshot: "first",
						description: "before",
						memory: false,
					});
					expect(made).toMatchObject({ name: "first", includesMemory: false });
					const listed = await driver.snapshots(n);
					expect(listed.map((s) => s.name)).toEqual(["first"]);
					expect(listed[0]?.includesMemory).toBe(false);
					await driver.revertSnapshot(n, "first");
					expect((await driver.get(n))?.state).toBe("stopped");
				});

				test("a raw-disk machine takes external snapshots: disk-only revert leaves it stopped", async () => {
					const n = contractName("snapext");
					await fx.scratch(n, { raw: true });
					expect((await driver.get(n))?.snapshots).toMatchObject({
						strategy: "external",
						offline: { allowed: true },
						live: { allowed: true, memoryOptional: true },
					});
					const made = await driver.createSnapshot(n, {
						snapshot: "first",
						description: "",
						memory: false,
					});
					expect(made).toMatchObject({
						kind: "external",
						includesMemory: false,
					});
					await driver.revertSnapshot(n, "first");
					expect((await driver.get(n))?.state).toBe("stopped");
					// The strategy stays: a second snapshot is external too, and deleting both leaves nothing behind.
					await driver.createSnapshot(n, {
						snapshot: "second",
						description: "",
						memory: false,
					});
					await driver.deleteSnapshot(n, "second");
					await driver.deleteSnapshot(n, "first");
					expect(await driver.snapshots(n)).toEqual([]);
					await driver.deleteMachine(n, { deleteDisks: true });
					const left = (await driver.volumes("neo-vms")).filter((v) =>
						v.name.startsWith(`${n}`),
					);
					expect(left).toEqual([]);
				}, 180_000);

				test("external memory snapshot reverts running, and deleting the machine leaves no overlay or memory file", async () => {
					const n = contractName("snapmem");
					await fx.scratch(n, { raw: true, running: true });
					const made = await driver.createSnapshot(n, {
						snapshot: "live",
						description: "",
						memory: true,
					});
					expect(made).toMatchObject({
						kind: "external",
						includesMemory: true,
						state: "running",
					});
					await driver.revertSnapshot(n, "live");
					expect((await waitState(driver, n, "running")).state).toBe("running");
					await driver.power(n, "forceOff");
					await waitState(driver, n, "stopped");
					await driver.deleteMachine(n, { deleteDisks: true });
					const left = (await driver.volumes("neo-vms")).filter((v) =>
						v.name.startsWith(`${n}`),
					);
					expect(left).toEqual([]);
				}, 300_000);

				test("a running machine can take an external disk-only snapshot too, and its revert restarts it", async () => {
					const n = contractName("snapdisk");
					await fx.scratch(n, { raw: true, running: true });
					const made = await driver.createSnapshot(n, {
						snapshot: "disk",
						description: "",
						memory: false,
					});
					expect(made).toMatchObject({
						kind: "external",
						includesMemory: false,
						state: "disk-snapshot",
					});
					await driver.revertSnapshot(n, "disk");
					expect((await waitState(driver, n, "running")).state).toBe("running");
				}, 300_000);

				test("a qcow2 machine stays internal", async () => {
					const n = contractName("snapint");
					await fx.scratch(n);
					expect((await driver.get(n))?.snapshots.strategy).toBe("internal");
				});

				test("a duplicate snapshot name is CONFLICT", async () => {
					const n = contractName("snapdup");
					await fx.scratch(n);
					const input = { snapshot: "same", description: "", memory: false };
					await driver.createSnapshot(n, input);
					await rejectsWith(driver.createSnapshot(n, input), "CONFLICT");
				});

				test("a running snapshot includes memory and revert leaves it running", async () => {
					const n = contractName("snaprun");
					await fx.scratch(n, { running: true });
					const made = await driver.createSnapshot(n, {
						snapshot: "live",
						description: "",
						memory: true,
					});
					expect(made.includesMemory).toBe(true);
					await driver.revertSnapshot(n, "live");
					expect((await waitState(driver, n, "running")).state).toBe("running");
				}, 180_000);

				test("a running TPM machine refuses a snapshot with a reason that says to shut down", async (ctx) => {
					const caps = await driver.capabilities();
					// Reported as skipped, not passed, when the host allows live TPM snapshots (L8): the refusal is not exercised.
					if (caps.tpmLiveSnapshots) ctx.skip();
					const n = contractName("snaptpm");
					await fx.scratch(n, { tpm: true, running: true });
					const detail = await driver.get(n);
					expect(detail?.snapshots.live.allowed).toBe(false);
					expect(detail?.snapshots.live.reason).toMatch(/shut/i);
					const attempt = driver.createSnapshot(n, {
						snapshot: "nope",
						description: "",
						memory: true,
					});
					await rejectsWith(attempt, "CONFLICT");
					await expect(attempt).rejects.toThrow(/shut/i);
				}, 180_000);

				test("a stopped TPM machine allows a snapshot", async () => {
					const n = contractName("snaptpm2");
					await fx.scratch(n, { tpm: true });
					const detail = await driver.get(n);
					expect(detail?.snapshots.offline.allowed).toBe(true);
					const made = await driver.createSnapshot(n, {
						snapshot: "cold",
						description: "",
						memory: false,
					});
					expect(made.name).toBe("cold");
				});

				test.each(HOSTILE_SNAPSHOTS)(
					"hostile snapshot name %j is INVALID for create, revert and delete",
					async (hostile) => {
						const n = contractName("snaphost");
						await fx.scratch(n);
						await rejectsWith(
							driver.createSnapshot(n, {
								snapshot: hostile,
								description: "",
								memory: false,
							}),
							"INVALID",
						);
						await rejectsWith(driver.revertSnapshot(n, hostile), "INVALID");
						await rejectsWith(driver.deleteSnapshot(n, hostile), "INVALID");
						expect(await driver.snapshots(n)).toEqual([]);
					},
				);

				test.each(["\u0000", "a\u0085b", "a b", "x".repeat(501)])(
					"hostile snapshot description %j is INVALID",
					async (description) => {
						const n = contractName("snapdesc");
						await fx.scratch(n);
						await rejectsWith(
							driver.createSnapshot(n, {
								snapshot: "ok",
								description,
								memory: false,
							}),
							"INVALID",
						);
						expect(await driver.snapshots(n)).toEqual([]);
					},
				);

				test("an odd description is stored as plain data", async () => {
					const n = contractName("snapodd");
					await fx.scratch(n);
					const tag = `ct-pwn-${randomBytes(4).toString("hex")}`;
					const description = `it's "quoted" $(touch ${tag}) \`touch ${tag}\` <b>&amp; ünï\nsecond line`;
					await driver.createSnapshot(n, {
						snapshot: "odd",
						description,
						memory: false,
					});
					expect((await driver.snapshots(n))[0]?.description).toBe(description);
					expect(await nothingRan(tag)).toBe(true);
				});

				test.each(["--atomic", "--live", "--disk-only"])(
					"a description that looks like a virsh option (%s) is still only text",
					async (description) => {
						const n = contractName("snapopt");
						await fx.scratch(n);
						await driver.createSnapshot(n, {
							snapshot: "opt",
							description,
							memory: false,
						});
						const [snapshot] = await driver.snapshots(n);
						expect(snapshot?.description).toBe(description);
						expect(snapshot?.kind).toBe("internal");
					},
					120_000,
				);

				test("reverting or deleting an unknown snapshot is NOT_FOUND", async () => {
					const n = contractName("snapnone");
					await fx.scratch(n);
					await rejectsWith(driver.revertSnapshot(n, "nope"), "NOT_FOUND");
					await rejectsWith(driver.deleteSnapshot(n, "nope"), "NOT_FOUND");
				});

				test("deleteSnapshot removes it", async () => {
					const n = contractName("snapdel");
					await fx.scratch(n);
					await driver.createSnapshot(n, {
						snapshot: "gone",
						description: "",
						memory: false,
					});
					expect((await driver.get(n))?.snapshotCount).toBe(1);
					await driver.deleteSnapshot(n, "gone");
					expect(await driver.snapshots(n)).toEqual([]);
					expect((await driver.get(n))?.snapshotCount).toBe(0);
				});
			});
		}

		function safetyGroup() {
			describe("safety", () => {
				const diskOf = async (n: string) =>
					(await driver.get(n))?.disks.find((d) => !d.readonly)?.volume ?? null;
				const overlaysOf = async (n: string) =>
					(await driver.volumes("neo-vms", { refresh: true }))
						.map((v) => v.name)
						.filter((v) => v.startsWith(n) && v.includes(".neo-au-"));

				test("a machine with one qcow2 disk is supported, a raw one says why not", async () => {
					const a = contractName("safeok");
					await fx.scratch(a);
					expect(await driver.safetySupport(a)).toEqual({ ok: true });
					const b = contractName("saferaw");
					await fx.scratch(b, { raw: true });
					const raw = await driver.safetySupport(b);
					expect(raw.ok).toBe(false);
					expect(raw.ok === false && raw.reason).toMatch(/qcow2/);
					await rejectsWith(
						driver.safetySnapshot(b, "0123456789ab"),
						"CONFLICT",
					);
					expect(await overlaysOf(b)).toEqual([]);
				}, 120_000);

				test("snapshot, then stop and revert: the disk is the base again, the overlay is gone, and nothing shows in the snapshot list", async () => {
					const n = contractName("saferev");
					await fx.scratch(n, { running: true });
					const base = await diskOf(n);
					const made = await driver.safetySnapshot(n, "0123456789ab");
					expect(made.id).toBe("0123456789ab");
					expect(made.overlays).toHaveLength(1);
					expect(made.savedXml).toContain(`<name>${n}</name>`);
					// the machine now writes to the overlay, which lies next to its disk
					expect(await diskOf(n)).toBe(made.overlays[0]);
					expect(await overlaysOf(n)).toEqual(made.overlays);
					expect(await driver.snapshots(n)).toEqual([]);
					// a second one on top of the first is refused, and support names the one in place
					expect(await driver.safetySupport(n)).toMatchObject({
						ok: false,
						leftover: true,
					});
					await rejectsWith(
						driver.safetySnapshot(n, "ba9876543210"),
						"CONFLICT",
					);
					// a running machine cannot be reverted
					await rejectsWith(
						driver.revertSafetySnapshot(n, "0123456789ab", made.savedXml),
						"CONFLICT",
					);
					await driver.power(n, "forceOff");
					await waitState(driver, n, "stopped");
					await driver.revertSafetySnapshot(n, "0123456789ab", made.savedXml);
					expect(await diskOf(n)).toBe(base);
					expect(await overlaysOf(n)).toEqual([]);
					// and the machine starts from the base disk
					await driver.power(n, "start");
					await waitState(driver, n, "running");
					expect(await diskOf(n)).toBe(base);
				}, 240_000);

				test("snapshot, then release: the overlay is merged and deleted, the machine keeps running on its own disk", async () => {
					const n = contractName("saferel");
					await fx.scratch(n, { running: true });
					const base = await diskOf(n);
					const made = await driver.safetySnapshot(n, "0123456789ab");
					expect(await diskOf(n)).toBe(made.overlays[0]);
					await driver.releaseSafetySnapshot(n, "0123456789ab");
					expect(await diskOf(n)).toBe(base);
					expect(await overlaysOf(n)).toEqual([]);
					expect((await driver.get(n))?.state).toBe("running");
					// a new one can be taken again
					const again = await driver.safetySnapshot(n, "ba9876543210");
					expect(again.overlays).toHaveLength(1);
					await driver.releaseSafetySnapshot(n, "ba9876543210");
					expect(await overlaysOf(n)).toEqual([]);
				}, 240_000);

				test("only neod's own layer is merged: no snapshot of the owner fits on the overlay, and another run's id is refused", async () => {
					const n = contractName("safeown");
					await fx.scratch(n, { running: true });
					const base = await diskOf(n);
					const made = await driver.safetySnapshot(n, "0123456789ab");
					// the owner cannot take a snapshot while the overlay is in place (a merge would throw it away)
					await rejectsWith(
						driver.createSnapshot(n, {
							snapshot: "mine",
							description: "",
							memory: false,
						}),
						"CONFLICT",
					);
					expect(await driver.snapshots(n)).toEqual([]);
					// the id of another run does not name this overlay
					await rejectsWith(
						driver.releaseSafetySnapshot(n, "ba9876543210"),
						"CONFLICT",
					);
					expect(await diskOf(n)).toBe(made.overlays[0]);
					expect(await overlaysOf(n)).toEqual(made.overlays);
					// its own id merges it
					await driver.releaseSafetySnapshot(n, "0123456789ab");
					expect(await diskOf(n)).toBe(base);
					expect(await overlaysOf(n)).toEqual([]);
				}, 240_000);

				test("a stopped machine can be snapshotted and reverted, but not merged", async () => {
					const n = contractName("safeoff");
					await fx.scratch(n);
					const base = await diskOf(n);
					const made = await driver.safetySnapshot(n, "0123456789ab");
					expect(await diskOf(n)).toBe(made.overlays[0]);
					await rejectsWith(
						driver.releaseSafetySnapshot(n, "0123456789ab"),
						"CONFLICT",
					);
					// the id of another run does not name this overlay: nothing is defined, nothing is deleted
					await rejectsWith(
						driver.revertSafetySnapshot(n, "ba9876543210", made.savedXml),
						"CONFLICT",
					);
					expect(await diskOf(n)).toBe(made.overlays[0]);
					expect(await overlaysOf(n)).toEqual(made.overlays);
					await driver.revertSafetySnapshot(n, "0123456789ab", made.savedXml);
					expect(await diskOf(n)).toBe(base);
					expect(await overlaysOf(n)).toEqual([]);
				}, 120_000);

				test.each(HOSTILE)("hostile name %j is INVALID", async (hostile) => {
					await rejectsWith(driver.safetySupport(hostile), "INVALID");
					await rejectsWith(
						driver.safetySnapshot(hostile, "0123456789ab"),
						"INVALID",
					);
					await rejectsWith(
						driver.revertSafetySnapshot(hostile, "0123456789ab", "<domain/>"),
						"INVALID",
					);
					await rejectsWith(
						driver.releaseSafetySnapshot(hostile, "0123456789ab"),
						"INVALID",
					);
				});

				test.each(["", "../x", "a b", "-x", "A;B", "x".repeat(65)])(
					"hostile run id %j is INVALID",
					async (id) => {
						const n = contractName("safeid");
						await fx.scratch(n);
						await rejectsWith(driver.safetySnapshot(n, id), "INVALID");
						await rejectsWith(
							driver.revertSafetySnapshot(n, id, "<domain/>"),
							"INVALID",
						);
						await rejectsWith(driver.releaseSafetySnapshot(n, id), "INVALID");
					},
				);
			});
		}

		function backupRefusedGroup() {
			describe("backup snapshot, not offered", () => {
				const ID = "bkcontract01";

				test("says why, refuses to begin with that reason, and has no layer to end, measure or list", async () => {
					const n = contractName("bkno");
					await fx.scratch(n, { running: true });
					const support = await driver.backupSnapshotSupport(n, ["vda"]);
					expect(support.ok).toBe(false);
					const reason = support.ok ? "" : support.reason;
					expect(reason).not.toBe("");
					expect(support).not.toHaveProperty("leftoverId");
					await expect(
						driver.beginBackupSnapshot(n, ID, ["vda"]),
					).rejects.toMatchObject({ code: "CONFLICT", message: reason });
					expect(
						(await driver.volumes("neo-vms", { refresh: true })).filter((v) =>
							v.name.includes(".neo-bk-"),
						),
					).toEqual([]);
					expect(await driver.endBackupSnapshot(n, ID)).toBe("nothing");
					expect(await driver.backupOverlayBytes(n, ID)).toBe(0);
					expect(await driver.backupOverlays()).toEqual([]);
				}, 120_000);

				test.each([
					"",
					"../x",
					"a b",
					"-x",
					"A;B",
					"bkcontract0",
					"bkcontract012",
				])("hostile run id %j is INVALID", async (id) => {
					const n = contractName("bkid");
					await fx.scratch(n);
					await rejectsWith(
						driver.beginBackupSnapshot(n, id, ["vda"]),
						"INVALID",
					);
					await rejectsWith(driver.endBackupSnapshot(n, id), "INVALID");
					await rejectsWith(driver.backupOverlayBytes(n, id), "INVALID");
				});

				test.each(["vda,snapshot=no", "-x", "vda vdb", "../x", ""])(
					"hostile disk %j is INVALID",
					async (target) => {
						const n = contractName("bktg");
						await fx.scratch(n, { running: true });
						await rejectsWith(
							driver.backupSnapshotSupport(n, [target]),
							"INVALID",
						);
						await rejectsWith(
							driver.beginBackupSnapshot(n, ID, [target]),
							"INVALID",
						);
					},
					120_000,
				);
			});
		}

		function backupGroup() {
			describe("backup snapshot", () => {
				const ID = "bkcontract01";
				const OTHER = "bkcontract02";
				const volumeOfDisk = async (n: string, target: string) =>
					(await driver.get(n))?.disks.find((d) => d.target === target)
						?.volume ?? null;
				const layersOf = async (n: string) =>
					(await driver.volumes("neo-vms", { refresh: true }))
						.map((v) => v.name)
						.filter((v) => v.startsWith(n) && v.includes(".neo-bk-"))
						.sort();
				const readAll = async (volume: string) => {
					const { stream } = await driver.readVolume("neo-vms", volume);
					const hash = createHash("sha256");
					for await (const chunk of stream) hash.update(chunk as Buffer);
					return hash.digest("hex");
				};
				/** A machine with two qcow2 disks, running (the second disk is added while it is off). */
				const twoDisks = async (n: string) => {
					await fx.scratch(n);
					await driver.addDisk(n, 32 * MIB, "virtio");
					await driver.power(n, "start");
					await waitState(driver, n, "running");
				};

				test("begin makes a layer per disk, the disks show them, the bases stay frozen, end merges them back", async () => {
					const n = contractName("bk");
					await twoDisks(n);
					const base0 = await volumeOfDisk(n, "vda");
					const base1 = await volumeOfDisk(n, "vdb");
					expect(await driver.backupSnapshotSupport(n, ["vda", "vdb"])).toEqual(
						{
							ok: true,
						},
					);
					const made = await driver.beginBackupSnapshot(n, ID, ["vda", "vdb"]);
					expect(made.id).toBe(ID);
					expect(made.disks.map((d) => [d.target, d.base])).toEqual([
						["vda", base0],
						["vdb", base1],
					]);
					for (const d of made.disks) {
						expect(d.overlay).toContain(`.neo-bk-${ID}.qcow2`);
						expect(d.basePath).toMatch(new RegExp(`/${d.base}$`));
					}
					expect(await layersOf(n)).toEqual(
						made.disks.map((d) => d.overlay).sort(),
					);
					expect(await volumeOfDisk(n, "vda")).toBe(made.disks[0]?.overlay);
					expect(await volumeOfDisk(n, "vdb")).toBe(made.disks[1]?.overlay);
					// a second backup snapshot on top is refused, and support names the run in place
					expect(await driver.backupSnapshotSupport(n, ["vda"])).toMatchObject({
						ok: false,
						leftoverId: ID,
					});
					await rejectsWith(
						driver.beginBackupSnapshot(n, OTHER, ["vda"]),
						"CONFLICT",
					);
					// the frozen bases read the same every time
					const first = await readAll(base0 as string);
					expect(await readAll(base0 as string)).toBe(first);
					expect(await driver.backupOverlayBytes(n, ID)).toBeGreaterThan(0);
					expect(await driver.backupOverlays()).toEqual(
						expect.arrayContaining(
							made.disks.map((d) => ({
								id: ID,
								volume: d.overlay,
								machine: n,
							})),
						),
					);
					expect(await driver.endBackupSnapshot(n, ID)).toBe("merged");
					expect((await driver.get(n))?.state).toBe("running");
					expect(await volumeOfDisk(n, "vda")).toBe(base0);
					expect(await volumeOfDisk(n, "vdb")).toBe(base1);
					expect(await layersOf(n)).toEqual([]);
					// idempotent: a second end finds nothing
					expect(await driver.endBackupSnapshot(n, ID)).toBe("nothing");
				}, 300_000);

				test("a machine that stopped while on the layers is merged by end and stays stopped", async () => {
					const n = contractName("bkoff");
					await fx.scratch(n, { running: true });
					const base = await volumeOfDisk(n, "vda");
					await driver.beginBackupSnapshot(n, ID, ["vda"]);
					await driver.power(n, "forceOff");
					await waitState(driver, n, "stopped");
					expect(await driver.backupOverlays()).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ id: ID, machine: n }),
						]),
					);
					expect(await driver.endBackupSnapshot(n, ID)).toBe("merged");
					expect((await driver.get(n))?.state).toBe("stopped");
					expect(await volumeOfDisk(n, "vda")).toBe(base);
					expect(await layersOf(n)).toEqual([]);
					// and it starts from its own disk
					await driver.power(n, "start");
					await waitState(driver, n, "running");
					expect(await volumeOfDisk(n, "vda")).toBe(base);
				}, 300_000);

				test("a layer no machine uses is removed only when nothing was written into it", async () => {
					const n = contractName("bkstray");
					const volume = `${n}-disk0.neo-bk-${ID}.qcow2`;
					await driver.createVolume("neo-vms", volume, 32 * MIB, "qcow2");
					expect(await driver.backupOverlays()).toEqual(
						expect.arrayContaining([{ id: ID, volume, machine: null }]),
					);
					expect(
						await driver.removeBackupLayer(volume, { remove: false }),
					).toBe("empty");
					expect(await layersOf(n)).toEqual([volume]);
					expect(await driver.removeBackupLayer(volume, { remove: true })).toBe(
						"removed",
					);
					expect(await layersOf(n)).toEqual([]);
					await rejectsWith(
						driver.removeBackupLayer(`${n}-disk0.qcow2`, { remove: true }),
						"INVALID",
					);
				}, 300_000);

				test("a machine on a layer keeps it: it is not removed, not deleted with its disks kept, and not retired", async () => {
					const n = contractName("bkkeep");
					await fx.scratch(n, { running: true });
					const made = await driver.beginBackupSnapshot(n, ID, ["vda"]);
					const layer = made.disks[0]?.overlay as string;
					expect(
						await driver.removeBackupLayer(layer, { remove: true }),
					).not.toBe("removed");
					await driver.power(n, "forceOff");
					await waitState(driver, n, "stopped");
					await rejectsWith(
						driver.deleteMachine(n, { deleteDisks: false }),
						"CONFLICT",
					);
					// nor taken out of libvirt: its definition is the only one that names the layer
					await rejectsWith(driver.retire(n), "CONFLICT");
					expect(await driver.get(n)).not.toBeNull();
					expect(await layersOf(n)).toEqual([layer]);
					expect(await driver.endBackupSnapshot(n, ID)).toBe("merged");
				}, 300_000);

				test("end of another run's id does not touch the layers", async () => {
					const n = contractName("bkoth");
					await fx.scratch(n, { running: true });
					await driver.beginBackupSnapshot(n, ID, ["vda"]);
					await rejectsWith(driver.endBackupSnapshot(n, OTHER), "CONFLICT");
					expect((await layersOf(n)).length).toBe(1);
					await driver.endBackupSnapshot(n, ID);
				}, 300_000);

				test("a machine with a snapshot of its own is refused with a reason, and a stopped one says it is not running", async () => {
					const n = contractName("bksnap");
					await fx.scratch(n);
					const stopped = await driver.backupSnapshotSupport(n, ["vda"]);
					expect(stopped.ok === false && stopped.reason).toContain(
						"not running",
					);
					await driver.createSnapshot(n, {
						snapshot: "mine",
						description: "",
						memory: false,
					});
					await driver.power(n, "start");
					await waitState(driver, n, "running");
					const support = await driver.backupSnapshotSupport(n, ["vda"]);
					expect(support.ok === false && support.reason).toContain(
						"snapshots of its own",
					);
					await rejectsWith(
						driver.beginBackupSnapshot(n, ID, ["vda"]),
						"CONFLICT",
					);
					expect(await layersOf(n)).toEqual([]);
				}, 300_000);

				test("a raw disk is refused: it is not a qcow2 image", async () => {
					const n = contractName("bkraw");
					await fx.scratch(n, { raw: true, running: true });
					const support = await driver.backupSnapshotSupport(n, ["vda"]);
					expect(support.ok === false && support.reason).toMatch(/qcow2/);
				}, 300_000);

				test("an unknown disk is NOT_FOUND", async () => {
					const n = contractName("bknf");
					await fx.scratch(n, { running: true });
					await rejectsWith(
						driver.backupSnapshotSupport(n, ["vdz"]),
						"NOT_FOUND",
					);
				}, 120_000);

				test.each([
					"",
					"../x",
					"a b",
					"-x",
					"A;B",
					"bkcontract0",
					"bkcontract012",
				])("hostile run id %j is INVALID", async (id) => {
					const n = contractName("bkid");
					await fx.scratch(n);
					await rejectsWith(
						driver.beginBackupSnapshot(n, id, ["vda"]),
						"INVALID",
					);
					await rejectsWith(driver.endBackupSnapshot(n, id), "INVALID");
					await rejectsWith(driver.backupOverlayBytes(n, id), "INVALID");
				});

				test.each(["vda,snapshot=no", "-x", "vda vdb", "../x", ""])(
					"hostile disk %j is INVALID",
					async (target) => {
						const n = contractName("bktg");
						await fx.scratch(n, { running: true });
						await rejectsWith(
							driver.beginBackupSnapshot(n, ID, [target]),
							"INVALID",
						);
						expect(await layersOf(n)).toEqual([]);
					},
					120_000,
				);
			});
		}

		function consoleGroup() {
			describe("console", () => {
				test("consoleSocket of a running machine is one absolute path, a new one is not needed to start", async () => {
					const n = contractName("vnc");
					await fx.scratch(n, { running: true });
					const path = await driver.consoleSocket(n);
					expect(path.startsWith("/")).toBe(true);
					expect(path).not.toMatch(/[\0\n]|\/\.\.?(\/|$)/);
				}, 180_000);

				test("consoleSocket of a stopped machine is CONFLICT, of an unknown one NOT_FOUND or CONFLICT", async () => {
					const n = contractName("vncoff");
					await fx.scratch(n);
					await rejectsWith(driver.consoleSocket(n), "CONFLICT");
					await expect(
						driver.consoleSocket(contractName("vncnope")),
					).rejects.toMatchObject({
						code: expect.stringMatching(/^(NOT_FOUND|CONFLICT)$/),
					});
				});

				test("screenshot of a stopped machine is CONFLICT and writes nothing", async () => {
					const n = contractName("shotoff");
					await fx.scratch(n);
					await rejectsWith(
						driver.screenshot(n, join(tmpdir(), `neo-ct-${n}.png`)),
						"CONFLICT",
					);
				});

				test.each(["-rf", ...HOSTILE])(
					"hostile name %j is INVALID",
					async (hostile) => {
						await rejectsWith(driver.consoleSocket(hostile), "INVALID");
						await rejectsWith(
							driver.screenshot(hostile, join(tmpdir(), "neo-ct-x.png")),
							"INVALID",
						);
					},
				);

				test.each(["relative.png", "-x", "/tmp/../x.png", "/a//b.png"])(
					"screenshot to %j is INVALID",
					async (file) => {
						const n = contractName("shotfile");
						await fx.scratch(n);
						await rejectsWith(driver.screenshot(n, file), "INVALID");
					},
				);
			});
		}

		function statsGroup() {
			describe("stats", () => {
				test("stats has an entry for a running machine with cpuTimeNs >= 0", async () => {
					const n = contractName("stats");
					await fx.scratch(n, { running: true });
					const entry = (await driver.stats()).find((s) => s.name === n);
					expect(entry).toBeDefined();
					expect(entry?.cpuTimeNs).toBeGreaterThanOrEqual(0);
				}, 120_000);
			});
		}
	});
}
