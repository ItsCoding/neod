import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	HELPER_OPS,
	helperOpTimeoutMs,
	POWER_UNREADABLE_MESSAGE,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LIMITS } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import {
	createPowerModule,
	POWER_FILES,
	type PowerDeps,
	readSmallFile,
} from "./power.js";

let dir: string;
let powercap: string;
let devices: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-power-"));
	powercap = join(dir, "class", "powercap");
	devices = join(dir, "devices", "virtual", "powercap");
	mkdirSync(powercap, { recursive: true });
	mkdirSync(devices, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Domain {
	name?: string;
	energy?: string;
	range?: string;
}

/** A domain as a plain directory of the powercap directory (a test tree; real sysfs has links, see `linked`). */
function domain(entry: string, d: Domain = {}): string {
	const path = join(powercap, entry);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "name"), `${d.name ?? "package-0"}\n`);
	writeFileSync(join(path, "energy_uj"), `${d.energy ?? "12345678901"}\n`);
	writeFileSync(
		join(path, "max_energy_range_uj"),
		`${d.range ?? "65532610987"}\n`,
	);
	return path;
}

/** The layout of the real /sys: the class entry is a symbolic link to a directory of /sys/devices/virtual/powercap. */
function linked(entry: string, d: Domain = {}): void {
	const real = join(devices, "intel-rapl", entry);
	mkdirSync(real, { recursive: true });
	writeFileSync(join(real, "name"), `${d.name ?? "package-0"}\n`);
	writeFileSync(join(real, "energy_uj"), `${d.energy ?? "12345678901"}\n`);
	writeFileSync(
		join(real, "max_energy_range_uj"),
		`${d.range ?? "65532610987"}\n`,
	);
	symlinkSync(real, join(powercap, entry));
}

const make = (extra: Partial<PowerDeps> = {}) => {
	let t = 10_000;
	const clock = {
		advance: (ms: number) => {
			t += ms;
		},
	};
	const deps: PowerDeps = {
		powercapDir: powercap,
		devicesDir: devices,
		monotonic: () => t,
		readFile: readSmallFile,
		limits: LIMITS,
		...extra,
	};
	return { module: createPowerModule(deps), clock };
};
const read = (extra?: Partial<PowerDeps>) =>
	make(extra).module.ops["power.read"]({});

describe("power.read", () => {
	test("reads name, energy and range of the domains found by listing the directory", async () => {
		domain("intel-rapl:0", { name: "package-0", energy: "100", range: "1000" });
		domain("intel-rapl:0:0", { name: "core", energy: "40", range: "500" });
		expect(await read()).toEqual({
			domains: [
				{ name: "package-0", energyUj: 100, rangeUj: 1000 },
				{ name: "core", energyUj: 40, rangeUj: 500 },
			],
		});
	});

	test("follows the links of the real /sys layout into /sys/devices/virtual/powercap", async () => {
		linked("intel-rapl:0");
		linked("intel-rapl:0:0", { name: "core", energy: "5" });
		const answer = await read();
		expect(answer.domains.map((d) => d.name)).toEqual(["package-0", "core"]);
		expect(answer.domains[1]?.energyUj).toBe(5);
	});

	test("ignores the control type entry, a third level, and names that only look similar", async () => {
		domain("intel-rapl:0", { name: "package-0" });
		for (const entry of [
			"intel-rapl",
			"intel-rapl:0:0:0",
			"intel-rapl:",
			"intel-rapl:a",
			"intel-rapl:0 ",
			"intel-rapl:0\n",
			"xintel-rapl:0",
			".intel-rapl:0",
			"intel-rapl:-1",
			"intel-rapl:0:",
			"INTEL-RAPL:7",
			"intel-rapl:٣",
		])
			domain(entry, { name: `bad-${JSON.stringify(entry).length}` });
		expect((await read()).domains.map((d) => d.name)).toEqual(["package-0"]);
	});

	test("a link that leaves the powercap directories is ignored", async () => {
		const outside = join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "name"), "evil\n");
		writeFileSync(join(outside, "energy_uj"), "1\n");
		writeFileSync(join(outside, "max_energy_range_uj"), "2\n");
		symlinkSync(outside, join(powercap, "intel-rapl:0"));
		symlinkSync("/etc", join(powercap, "intel-rapl:1"));
		symlinkSync("../../outside", join(powercap, "intel-rapl:2"));
		domain("intel-rapl:3", { name: "package-3" });
		expect((await read()).domains.map((d) => d.name)).toEqual(["package-3"]);
	});

	test("a link to a directory under the devices directory is accepted, one next to it is not", async () => {
		const sibling = join(dir, "devices", "virtual", "powercap-evil");
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(sibling, "name"), "evil\n");
		writeFileSync(join(sibling, "energy_uj"), "1\n");
		writeFileSync(join(sibling, "max_energy_range_uj"), "2\n");
		symlinkSync(sibling, join(powercap, "intel-rapl:0"));
		linked("intel-rapl:1", { name: "package-1" });
		expect((await read()).domains.map((d) => d.name)).toEqual(["package-1"]);
	});

	test("a file that is a link is not followed", async () => {
		domain("intel-rapl:0");
		const secret = join(dir, "secret");
		writeFileSync(secret, "999\n");
		rmSync(join(powercap, "intel-rapl:0", "energy_uj"));
		symlinkSync(secret, join(powercap, "intel-rapl:0", "energy_uj"));
		domain("intel-rapl:1", { name: "package-1" });
		expect((await read()).domains.map((d) => d.name)).toEqual(["package-1"]);
	});

	test("a domain whose energy_uj cannot be read is skipped, the others are returned", async () => {
		domain("intel-rapl:0");
		rmSync(join(powercap, "intel-rapl:0", "energy_uj"));
		domain("intel-rapl:1", { name: "package-1" });
		expect((await read()).domains.map((d) => d.name)).toEqual(["package-1"]);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a domain whose energy_uj is not readable by the helper is skipped",
		async () => {
			domain("intel-rapl:0");
			chmodSync(join(powercap, "intel-rapl:0", "energy_uj"), 0o000);
			domain("intel-rapl:1", { name: "package-1" });
			expect((await read()).domains.map((d) => d.name)).toEqual(["package-1"]);
		},
	);

	test.each([
		["a negative energy", { energy: "-5" }],
		["a fractional energy", { energy: "1.5" }],
		["a text energy", { energy: "lots" }],
		["an empty energy", { energy: "" }],
		["a hex energy", { energy: "0x10" }],
		["an energy of 19 digits", { energy: "1".repeat(19) }],
		["a range of zero", { range: "0" }],
		["a negative range", { range: "-1" }],
		["a text range", { range: "wide" }],
		["an energy above its range", { energy: "2000", range: "1000" }],
		["an empty name", { name: "" }],
		["a name of control characters", { name: "\u0001\u0002" }],
	])("a domain with %s is skipped", async (_label, d) => {
		domain("intel-rapl:0", d);
		domain("intel-rapl:1", { name: "package-1" });
		expect((await read()).domains.map((x) => x.name)).toEqual(["package-1"]);
	});

	test("domains that exist but none of which can be read is UNAVAILABLE with a fixed text, not an empty list", async () => {
		linked("intel-rapl:0");
		linked("intel-rapl:0:0", { name: "core" });
		const outcome = await read({ readFile: async () => null }).catch(
			(e: unknown) => e,
		);
		expect(outcome).toMatchObject({ code: "UNAVAILABLE" });
		expect((outcome as Error).message).toBe(POWER_UNREADABLE_MESSAGE);
		// no path in what the caller learns
		expect(String((outcome as Error).message)).not.toMatch(
			/\/|energy_uj|intel-rapl/,
		);
	});

	test.skipIf(process.getuid?.() === 0)(
		"every energy_uj closed to the helper (mode 0000) is UNAVAILABLE, the same as a failed open",
		async () => {
			domain("intel-rapl:0");
			chmodSync(join(powercap, "intel-rapl:0", "energy_uj"), 0o000);
			const outcome = await read().catch((e: unknown) => e);
			expect(outcome).toMatchObject({ code: "UNAVAILABLE" });
			expect((outcome as Error).message).toBe(POWER_UNREADABLE_MESSAGE);
		},
	);

	test("one readable domain among unreadable ones still answers", async () => {
		linked("intel-rapl:0");
		linked("intel-rapl:0:0", { name: "core", energy: "7" });
		const answer = await read({
			readFile: async (path, max) =>
				path.includes("intel-rapl:0:0") ? readSmallFile(path, max) : null,
		});
		expect(answer.domains.map((d) => d.name)).toEqual(["core"]);
	});

	test("no powercap directory, and entries that all lead outside the powercap directories, give an empty list (no RAPL is not a failure)", async () => {
		symlinkSync("/etc", join(powercap, "intel-rapl:0"));
		expect(await read()).toEqual({ domains: [] });
	});

	test("a counter above 2^53 is skipped, not rounded", async () => {
		domain("intel-rapl:0", {
			energy: "9007199254740993",
			range: "9007199254740999",
		});
		domain("intel-rapl:1", { name: "package-1" });
		expect((await read()).domains.map((d) => d.name)).toEqual(["package-1"]);
	});

	test("no powercap directory gives an empty list, not an error", async () => {
		rmSync(powercap, { recursive: true });
		expect(await read()).toEqual({ domains: [] });
	});

	test("a directory with no domains gives an empty list", async () => {
		expect(await read()).toEqual({ domains: [] });
	});

	test("at most 8 domains, the first by name", async () => {
		for (let i = 0; i < 12; i += 1)
			domain(`intel-rapl:${i}`, { name: `p${i}` });
		const names = (await read()).domains.map((d) => d.name);
		expect(names).toHaveLength(8);
		expect(names).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
	});

	test("a long name is cut to 40 characters and cleaned of control characters", async () => {
		domain("intel-rapl:0", { name: `a\u001b[2Jb${"x".repeat(100)}` });
		const [d] = (await read()).domains;
		expect(d?.name.length).toBeLessThanOrEqual(40);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
		expect(d?.name).not.toMatch(/[\u0000-\u001f]/);
	});

	test("a huge file is read at 64 bytes only", async () => {
		domain("intel-rapl:0", { name: "p", energy: `1${"0".repeat(20_000)}` });
		const reads: number[] = [];
		// the only domain cannot be read as a number, so the answer is the "could not read" refusal (see below)
		const outcome = await read({
			readFile: async (path, max) => {
				reads.push(max);
				return readSmallFile(path, max);
			},
		}).catch((error: unknown) => error);
		expect(outcome).toMatchObject({ code: "UNAVAILABLE" });
		expect(Math.max(...reads)).toBeLessThanOrEqual(64);
		expect(
			await readSmallFile(join(powercap, "intel-rapl:0", "energy_uj"), 64),
		).toHaveLength(64);
	});

	test("the files opened are exactly name, energy_uj and max_energy_range_uj of the listed domains", async () => {
		domain("intel-rapl:0");
		domain("intel-rapl:0:0", { name: "core" });
		domain("intel-rapl:0:0:0", { name: "never" });
		domain("intel-rapl", { name: "never" });
		linked("intel-rapl:1", { name: "package-1" });
		writeFileSync(join(powercap, "intel-rapl:0", "enabled"), "1\n");
		writeFileSync(
			join(powercap, "intel-rapl:0", "constraint_0_name"),
			"long_term\n",
		);
		const opened: string[] = [];
		await read({
			readFile: async (path, max) => {
				opened.push(path);
				return readSmallFile(path, max);
			},
		});
		expect([...new Set(opened.map((p) => basename(p)))].sort()).toEqual(
			["energy_uj", "max_energy_range_uj", "name"].sort(),
		);
		// three files for each of the three listed domains, nothing more
		expect(opened).toHaveLength(9);
		// every opened path is a file of one listed domain, below one of the two powercap directories
		for (const path of opened)
			expect(path, path).toMatch(
				/\/powercap\/(?:intel-rapl\/)?intel-rapl:\d+(?::\d+)?\/(?:name|energy_uj|max_energy_range_uj)$/,
			);
		expect([...POWER_FILES].sort()).toEqual([
			"energy_uj",
			"max_energy_range_uj",
			"name",
		]);
	});

	test("a second call within one second is UNAVAILABLE, a call after one second works", async () => {
		domain("intel-rapl:0");
		const { module, clock } = make();
		const call = module.ops["power.read"];
		expect((await call({})).domains).toHaveLength(1);
		clock.advance(999);
		await expect(call({})).rejects.toMatchObject({ code: "UNAVAILABLE" });
		clock.advance(1);
		expect((await call({})).domains).toHaveLength(1);
	});

	test("a refused call does not push the next one back", async () => {
		domain("intel-rapl:0");
		const { module, clock } = make();
		const call = module.ops["power.read"];
		await call({});
		clock.advance(900);
		await expect(call({})).rejects.toMatchObject({ code: "UNAVAILABLE" });
		clock.advance(100);
		await expect(call({})).resolves.toBeDefined();
	});

	test("the module answers nothing but power.read and writes no unit", () => {
		const { module } = make();
		expect(Object.keys(module.ops)).toEqual(["power.read"]);
		expect(module.unitNames).toEqual([]);
	});
});

describe("the operation in the allow-list", () => {
	test("is registered with the shared schemas and a short timer", () => {
		expect(HELPER_OPS["power.read"].timeoutMs).toBe(5000);
		expect(helperOpTimeoutMs("power.read")).toBeLessThanOrEqual(10_000);
		expect(HELPER_OPS["power.read"].args.safeParse({}).success).toBe(true);
	});

	const ops = () => {
		domain("intel-rapl:0");
		return createOps({
			...defaultOpsDeps(() => "1.2.3"),
			power: {
				powercapDir: powercap,
				devicesDir: devices,
				monotonic: () => 5,
				readFile: readSmallFile,
				limits: LIMITS,
			},
		});
	};

	test("answers the shape of the schema", async () => {
		const answer = await runOp(ops(), "power.read", {});
		expect(answer.result).toEqual({
			domains: [
				{ name: "package-0", energyUj: 12345678901, rangeUj: 65532610987 },
			],
		});
	});

	test("and without arguments at all", async () => {
		await expect(runOp(ops(), "power.read", undefined)).resolves.toBeDefined();
	});

	test.each([
		["a path", { path: "/etc/shadow" }],
		["a domain", { domain: "intel-rapl:0" }],
		["a file name", { file: "energy_uj" }],
		["a count", { limit: 3 }],
		["a string", "intel-rapl:0"],
		["an array", []],
	])(
		"refuses %s as INVALID and never reaches the files",
		async (_label, args) => {
			let opened = 0;
			const handlers = createOps({
				...defaultOpsDeps(() => "1.2.3"),
				power: {
					powercapDir: powercap,
					devicesDir: devices,
					monotonic: () => 5,
					readFile: async (p, m) => {
						opened += 1;
						return readSmallFile(p, m);
					},
					limits: LIMITS,
				},
			});
			await expect(runOp(handlers, "power.read", args)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(opened).toBe(0);
		},
	);

	test("the module is built once from its deps: no argument of the operation exists", () => {
		expect(Object.keys(HELPER_OPS["power.read"].args.shape)).toEqual([]);
	});
});
