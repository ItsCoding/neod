import {
	PowerReadResult,
	ProcFilesResult,
	ProcSampleResult,
	ProcSocketsResult,
	ProcTopResult,
	QemuImgInfo,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HelperClient } from "../ports.js";

export interface HelperContractFixture {
	/** A helper that answers. */
	helper: HelperClient;
	/** A machine whose QEMU log exists, and one that has none. */
	knownDomain: string;
	unknownDomain: string;
	/** A disk image of the machine pool, and a name that is not there. */
	knownVolume: string;
	unknownVolume: string;
}

/** Run against every HelperClient adapter; `down` makes a client whose helper is not running. */
export function runHelperContract(
	label: string,
	fixture: () => Promise<HelperContractFixture> | HelperContractFixture,
	down: () => HelperClient,
): void {
	describe(`HelperClient contract (${label})`, () => {
		test("ping answers the version", async () => {
			const { helper } = await fixture();
			const out = await helper.call("helper.ping", {});
			expect(out.version).toBeTypeOf("string");
			expect(out.version.length).toBeGreaterThan(0);
			expect(await helper.available()).toBe(true);
		});

		test("log tail of an unknown machine is NOT_FOUND", async () => {
			const { helper, unknownDomain } = await fixture();
			await expect(
				helper.call("qemu.log.tail", { domain: unknownDomain, lines: 10 }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		});

		test("log tail of a machine returns at most the lines asked for", async () => {
			const { helper, knownDomain } = await fixture();
			const out = await helper.call("qemu.log.tail", {
				domain: knownDomain,
				lines: 2,
			});
			expect(out.lines.length).toBeGreaterThan(0);
			expect(out.lines.length).toBeLessThanOrEqual(2);
			expect(out.truncated).toBeTypeOf("boolean");
		});

		test.each([
			"../x",
			"a/b",
			"-rf",
			"a\nb",
			"a".repeat(201),
			"x{file./etc/shadow}",
		])("hostile domain %j is INVALID", async (domain) => {
			const { helper } = await fixture();
			await expect(
				helper.call("qemu.log.tail", { domain, lines: 5 }),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test("image info of an unknown volume is NOT_FOUND, of a known one has the header facts", async () => {
			const { helper, knownVolume, unknownVolume } = await fixture();
			await expect(
				helper.call("qemu-img.info", {
					pool: "neo-vms",
					volume: unknownVolume,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			const info = await helper.call("qemu-img.info", {
				pool: "neo-vms",
				volume: knownVolume,
			});
			expect(QemuImgInfo.safeParse(info).success).toBe(true);
		});

		test("a helper that is not running is UNAVAILABLE, and available() says false", async () => {
			const gone = down();
			expect(await gone.available()).toBe(false);
			await expect(gone.call("helper.ping", {})).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
		});
	});
}

/**
 * The mount operations of the helper (4.2a) that need no NFS server: writing, listing, status of a share that is not
 * mounted, removing, and the refusals. `name` is a share name the fixture may use and that does not exist yet.
 */
export function runHelperMountContract(
	label: string,
	fixture: () =>
		| Promise<{ helper: HelperClient; name: string }>
		| { helper: HelperClient; name: string },
	/** A real helper behind a `docker exec` relay needs seconds per call. */
	timeoutMs = 5000,
): void {
	describe(`HelperClient mount contract (${label})`, {
		timeout: timeoutMs,
	}, () => {
		const spec = (name: string) => ({
			name,
			server: "192.0.2.10",
			export: "/volume1/neo",
			version: "3" as const,
			readOnly: false,
		});

		test("write, list, status and remove a share that is never mounted", async () => {
			const { helper, name } = await fixture();
			await helper.call("mount.remove", { name });
			expect(await helper.call("mount.write", { spec: spec(name) })).toEqual({
				ok: true,
			});
			try {
				const listed = await helper.call("mount.list", {});
				expect(listed.find((s) => s.name === name)).toEqual(spec(name));
				const status = await helper.call("mount.status", { name });
				expect(status.name).toBe(name);
				expect(["unmounted", "mounted", "failed"]).toContain(status.state);
				// Writing again changes nothing the caller can see.
				await helper.call("mount.write", { spec: spec(name) });
				expect(
					(await helper.call("mount.list", {})).filter((s) => s.name === name),
				).toHaveLength(1);
			} finally {
				await helper.call("mount.remove", { name });
			}
			expect(
				(await helper.call("mount.list", {})).some((s) => s.name === name),
			).toBe(false);
			expect((await helper.call("mount.status", { name })).state).toBe(
				"missing",
			);
		});

		test("starting or stopping a share that was never written is NOT_FOUND", async () => {
			const { helper, name } = await fixture();
			await helper.call("mount.remove", { name });
			await expect(helper.call("mount.start", { name })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			await expect(helper.call("mount.stop", { name })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		});

		test("removing a share that is not there is fine", async () => {
			const { helper, name } = await fixture();
			expect(await helper.call("mount.remove", { name })).toEqual({ ok: true });
		});

		test.each([
			["a server with a comma", { server: "a,suid" }],
			["a server with a newline", { server: "a\nb" }],
			["an export with ..", { export: "/a/../b" }],
			["a name with a path", { name: "../x" }],
			["a name with a dash", { name: "a-b" }],
			["a version 2", { version: "2" }],
			["a user option", { options: "suid" }],
		])("a hostile spec is INVALID: %s", async (_label, patch) => {
			const { helper, name } = await fixture();
			await expect(
				helper.call("mount.write", {
					spec: { ...spec(name), ...patch } as never,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		});
	});
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * `proc.top` (the Processes tab): the same shape, order, bounds and refusals from every adapter. The real helper answers
 * with the processes of the machine it runs on, so nothing here names a process.
 */
export function runHelperProcContract(
	label: string,
	fixture: () => Promise<{ helper: HelperClient }> | { helper: HelperClient },
	/** A real helper behind a `docker exec` relay needs seconds per call (and the sample window is 400 ms). */
	timeoutMs = 5000,
): void {
	describe(`HelperClient proc.top contract (${label})`, {
		timeout: timeoutMs,
	}, () => {
		test("answers with at most `limit` rows that match the schema, largest first by the asked sort", async () => {
			const { helper } = await fixture();
			for (const sort of ["cpu", "mem"] as const) {
				const out = await helper.call("proc.top", { sort, limit: 5 });
				expect(ProcTopResult.safeParse(out).success).toBe(true);
				expect(out.sort).toBe(sort);
				expect(out.processes.length).toBeGreaterThan(0);
				expect(out.processes.length).toBeLessThanOrEqual(5);
				const key = (p: (typeof out.processes)[number]) =>
					sort === "cpu" ? p.cpuPct : p.rssBytes;
				for (let i = 1; i < out.processes.length; i += 1)
					expect(key(out.processes[i - 1] as never)).toBeGreaterThanOrEqual(
						key(out.processes[i] as never),
					);
			}
		});

		test("a limit of 1 gives one row", async () => {
			const { helper } = await fixture();
			expect(
				(await helper.call("proc.top", { sort: "mem", limit: 1 })).processes,
			).toHaveLength(1);
		});

		test.each([
			["a limit of 0", { sort: "cpu", limit: 0 }],
			["a limit of 101", { sort: "cpu", limit: 101 }],
			["a fractional limit", { sort: "cpu", limit: 1.5 }],
			["another sort", { sort: "pid", limit: 5 }],
			["an extra key", { sort: "cpu", limit: 5, pid: 1 }],
			["a command in the sort", { sort: "cpu; id", limit: 5 }],
		])("%s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("proc.top", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test("no row shows control characters or more than 200 characters of a command", async () => {
			const { helper } = await fixture();
			const out = await helper.call("proc.top", { sort: "cpu", limit: 100 });
			for (const p of out.processes) {
				expect(p.command.length).toBeLessThanOrEqual(200);
				expect(CONTROL.test(`${p.name}${p.command}${p.user}`)).toBe(false);
			}
		});

		test("proc.sample: the counters of every process once, PID 1 with its bytes, no details unasked", async () => {
			const { helper } = await fixture();
			const out = await helper.call("proc.sample", { describe: [] });
			expect(ProcSampleResult.safeParse(out).success).toBe(true);
			expect(out.details).toEqual([]);
			const pids = out.processes.map((p) => p.pid);
			expect(new Set(pids).size).toBe(pids.length);
			const init = out.processes.find((p) => p.pid === 1);
			expect(init).toMatchObject({ ppid: 0, kernel: false, ended: false });
			// on a real host this is another user's `io`: only CAP_SYS_PTRACE lets the helper read it
			expect(init?.io).not.toBeNull();
			for (const p of out.processes) expect(CONTROL.test(p.name)).toBe(false);
		});

		test("proc.sample: details of the asked processes only, none for a number nobody has", async () => {
			const { helper } = await fixture();
			const out = await helper.call("proc.sample", {
				describe: [1, 999_999_999],
			});
			expect(out.details).toHaveLength(1);
			const init = out.processes.find((p) => p.pid === 1);
			expect(out.details[0]).toMatchObject({
				pid: 1,
				startTime: init?.startTime,
				user: "root",
			});
			const command = out.details[0]?.command ?? "";
			expect(command.length).toBeGreaterThan(0);
			expect(command.length).toBeLessThanOrEqual(200);
			expect(CONTROL.test(command)).toBe(false);
		});

		test.each([
			["no list", {}],
			["pid 0", { describe: [0] }],
			["257 pids", { describe: Array.from({ length: 257 }, (_, i) => i + 1) }],
			["a path as a pid", { describe: ["1/environ"] }],
			["an extra key", { describe: [], path: "/etc/shadow" }],
		])("proc.sample with %s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("proc.sample", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test("proc.files: one entry per asked share in order, no device for one that is not there", async () => {
			const { helper } = await fixture();
			const out = await helper.call("proc.files", {
				shares: ["nothing", "none"],
			});
			expect(ProcFilesResult.safeParse(out).success).toBe(true);
			expect(out.shares).toEqual([
				{ name: "nothing", device: null, source: null },
				{ name: "none", device: null, source: null },
			]);
			expect(out.holders).toEqual([]);
		});

		test.each([
			["no list", {}],
			["no share", { shares: [] }],
			["21 shares", { shares: Array.from({ length: 21 }, (_, i) => `s${i}`) }],
			["a path as a name", { shares: ["../etc"] }],
			["an extra key", { shares: ["nas"], pid: 1 }],
		])("proc.files with %s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("proc.files", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test("proc.sockets: nothing for a number no process holds", async () => {
			const { helper } = await fixture();
			const out = await helper.call("proc.sockets", {
				inodes: [4_294_967_295],
			});
			expect(ProcSocketsResult.safeParse(out).success).toBe(true);
			expect(out.found).toEqual([]);
		});

		test.each([
			["no list", {}],
			["no number", { inodes: [] }],
			[
				"2,049 numbers",
				{ inodes: Array.from({ length: 2049 }, (_, i) => i + 1) },
			],
			["a path as a number", { inodes: ["/proc/1/fd/3"] }],
			["an extra key", { inodes: [1], pid: 1 }],
		])("proc.sockets with %s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("proc.sockets", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});
	});
}

/**
 * `power.read` (the RAPL counters for the Hardware tab): the same shape, bounds and refusals from every adapter. Each call of
 * `fixture` is a helper that has not answered yet (the real one allows one call a second), so a test can make its first call at
 * once. The real helper answers an empty list on a machine without RAPL, so nothing here needs a domain to exist.
 */
export function runHelperPowerContract(
	label: string,
	fixture: () => Promise<{ helper: HelperClient }> | { helper: HelperClient },
	timeoutMs = 10_000,
): void {
	describe(`HelperClient power.read contract (${label})`, {
		timeout: timeoutMs,
	}, () => {
		test("answers at most 8 domains that match the schema", async () => {
			const { helper } = await fixture();
			const out = await helper.call("power.read", {});
			expect(PowerReadResult.safeParse(out).success).toBe(true);
			expect(out.domains.length).toBeLessThanOrEqual(8);
			for (const d of out.domains) {
				expect(d.name.length).toBeLessThanOrEqual(40);
				expect(d.energyUj).toBeLessThanOrEqual(d.rangeUj);
			}
		});

		test.each([
			["a path", { path: "/sys/class/powercap/intel-rapl:0/energy_uj" }],
			["a domain", { domain: "intel-rapl:0" }],
			["a file", { file: "energy_uj" }],
		])("%s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("power.read", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test("the energy of a domain does not go down between two calls spaced 1.1 seconds", async () => {
			const { helper } = await fixture();
			const first = await helper.call("power.read", {});
			await new Promise((resolve) => setTimeout(resolve, 1100));
			const second = await helper.call("power.read", {});
			for (const d of second.domains) {
				const before = first.domains.find((x) => x.name === d.name);
				if (before && d.energyUj < before.energyUj)
					// the counter wrapped: allowed only when it was close to its range
					expect(before.energyUj).toBeGreaterThan(before.rangeUj / 2);
			}
		});
	});
}

const BUNDLE_RUN = "6f1c1d0e-5b7a-4c1e-9d55-0a1b2c3d4e5f";

/**
 * The auto-update operations of the host (`apt.upgrade.list`, `apt.needrestart.*`, `autoupdate.bundle.*`): the refusals of
 * hostile arguments are the same from every adapter, and they happen before anything is read or written. What an accepted call
 * does is the business of each adapter's own tests (the real helper needs a host with apt).
 */
export function runHelperAutoUpdateContract(
	label: string,
	fixture: () => Promise<{ helper: HelperClient }> | { helper: HelperClient },
): void {
	describe(`HelperClient auto-update contract (${label})`, () => {
		test.each([
			["an empty list", { packages: [] }],
			["a duplicate", { packages: ["curl", "curl"] }],
			["an option", { packages: ["-y"] }],
			["a blank in a name", { packages: ["curl bash"] }],
			["a shell word", { packages: ["curl;id"] }],
			["a wildcard", { packages: ["lib*"] }],
			["a path", { packages: ["../etc/passwd"] }],
			["an extra key", { packages: ["curl"], force: true }],
			["no list", {}],
			["a string instead of a list", { packages: "curl" }],
			[
				"too many names",
				{ packages: Array.from({ length: 2001 }, (_, i) => `p${i}`) },
			],
		])("apt.upgrade.list with %s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("apt.upgrade.list", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test.each([
			["apt.needrestart.list", { now: true }],
			["apt.needrestart.restart", { services: ["x"] }],
		] as const)("%s takes no arguments", async (op, args) => {
			const { helper } = await fixture();
			await expect(helper.call(op, args as never)).rejects.toMatchObject({
				code: "INVALID",
			});
		});

		test.each([
			"",
			"..",
			"../x",
			"x",
			BUNDLE_RUN.toUpperCase(),
			`${BUNDLE_RUN}/..`,
			"6f1c1d0e5b7a4c1e9d550a1b2c3d4e5f",
		])(
			"autoupdate.bundle.create with the run id %j is INVALID",
			async (runId) => {
				const { helper } = await fixture();
				await expect(
					helper.call("autoupdate.bundle.create", { runId } as never),
				).rejects.toMatchObject({ code: "INVALID" });
			},
		);

		test.each([
			["a name that is not a uuid", { keep: ["x"] }],
			["a path", { keep: ["../x"] }],
			["no list", {}],
			["an extra key", { keep: [], all: true }],
		])("autoupdate.bundle.prune with %s is INVALID", async (_label, args) => {
			const { helper } = await fixture();
			await expect(
				helper.call("autoupdate.bundle.prune", args as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});
	});
}

/**
 * `disk.scan` (the Disk app): the refusals are the same from every adapter and happen before anything is walked. What a good
 * scan returns is the business of each adapter's own tests (the real helper walks the machine it runs on).
 */
export function runHelperDiskContract(
	label: string,
	fixture: () => Promise<{ helper: HelperClient }> | { helper: HelperClient },
): void {
	describe(`HelperClient disk.scan contract (${label})`, () => {
		const ok = { root: "/srv", maxMs: 60_000, allowedNas: [] as string[] };

		test.each([
			["a relative root", { root: "srv" }],
			["a root with ..", { root: "/srv/../etc" }],
			["a trailing slash", { root: "/srv/" }],
			["a doubled slash", { root: "/srv//x" }],
			["a root of control characters", { root: "/srv/a\nb" }],
			["no time", { maxMs: undefined }],
			["a zero time", { maxMs: 0 }],
			["a time over the NAS cap", { maxMs: 2 * 3_600_000 + 1 }],
			["a relative NAS path", { allowedNas: ["mnt/neo"] }],
			["a NAS path with ..", { allowedNas: ["/mnt/../etc"] }],
			["an extra key", { follow: true }],
			["a command", { cmd: "du -s /" }],
		])("%s is INVALID", async (_label, patch) => {
			const { helper } = await fixture();
			await expect(
				helper.call("disk.scan", { ...ok, ...patch } as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test.each(["/proc", "/sys", "/dev", "/run"])(
			"%s is refused",
			async (root) => {
				const { helper } = await fixture();
				await expect(
					helper.call("disk.scan", { ...ok, root }),
				).rejects.toMatchObject({
					code: expect.stringMatching(/^(INVALID|FORBIDDEN)$/),
				});
			},
		);

		test("a folder that is not a mount point is INVALID", async () => {
			const { helper } = await fixture();
			await expect(
				helper.call("disk.scan", { ...ok, root: "/definitely/not/a/mount" }),
			).rejects.toMatchObject({ code: "INVALID" });
		});
	});
}
