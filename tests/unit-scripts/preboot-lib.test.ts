import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PrebootConfig } from "../../packages/shared/src/preboot.js";
import { TEST_BASH } from "./test-bash.js";

// install/preboot/lib.sh: the preboot config (/etc/neo/preboot.conf) reader and writer, the device it names, and the refusal of
// stray NEO_PREBOOT_* overrides. The tests source the library in a fresh bash and call one function.

const LIB = join(process.cwd(), "install/preboot/lib.sh");
const UUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-pb-lib-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(
	script: string,
	env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
	const r = spawnSync(TEST_BASH, ["-c", `set -u; . "${LIB}"; ${script}`], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			NEO_CONV_TESTING: "1",
			NEO_CONV_NOW: "1766300000",
			...env,
		},
	});
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const writeConf = (name: string, text: string): string => {
	const p = join(dir, name);
	writeFileSync(p, text);
	return p;
};

describe("pb_conf_write / pb_conf_get", () => {
	test("round trip, file mode 0644, one line, no leftovers", () => {
		const f = join(dir, "preboot.conf");
		const w = run(`pb_conf_write "${f}" ${UUID} fresh host`);
		expect(w.status, w.stderr).toBe(0);
		expect(statSync(f).mode & 0o777).toBe(0o644);
		expect(statSync(f).size).toBeLessThanOrEqual(1024);
		const text = readFileSync(f, "utf8");
		expect(text.trim().split("\n")).toHaveLength(1);
		for (const [key, want] of [
			["version", "1"],
			["partUuid", UUID],
			["mapper", "neo-root"],
			["layout", "fresh"],
			["sshPort", "2222"],
			["tailscale", "host"],
			["createdAt", "1766300000000"],
		] as const) {
			const g = run(`pb_conf_get "${f}" ${key}`);
			expect(g.status, `${key}: ${g.stderr}`).toBe(0);
			expect(g.stdout.trim()).toBe(want);
		}
		// the schema of the TS side accepts exactly what bash wrote
		expect(PrebootConfig.parse(JSON.parse(text))).toEqual({
			version: 1,
			partUuid: UUID,
			mapper: "neo-root",
			layout: "fresh",
			sshPort: 2222,
			tailscale: "host",
			createdAt: 1766300000000,
		});
		expect(readdirOf(dir)).toEqual(["preboot.conf"]);
	});

	test("the written line is the fixture the TS schema test pins", () => {
		const f = join(dir, "p.conf");
		run(`pb_conf_write "${f}" ${UUID} inplace off`);
		expect(readFileSync(f, "utf8")).toBe(
			`{ "version": 1, "partUuid": "${UUID}", "mapper": "neo-root", "layout": "inplace", "sshPort": 2222, "tailscale": "off", "createdAt": 1766300000000 }\n`,
		);
	});

	test.each([
		["a bad uuid", "not-a-uuid", "fresh", "host"],
		["an upper-case uuid", UUID.toUpperCase(), "fresh", "host"],
		["a uuid with a quote", `${UUID}"`, "fresh", "host"],
		["a bad layout", UUID, "other", "host"],
		["a bad tailscale mode", UUID, "fresh", "maybe"],
	])("pb_conf_write refuses %s and writes nothing", (_n, uuid, layout, ts) => {
		const f = join(dir, "x.conf");
		const w = run(`pb_conf_write "${f}" '${uuid}' '${layout}' '${ts}'`);
		expect(w.status).not.toBe(0);
		expect(readdirOf(dir)).toEqual([]);
	});

	test("pb_conf_get refuses a quote in a value, a nested object, a duplicate key and a missing key", () => {
		const quote = writeConf(
			"quote.conf",
			'{ "version": 1, "layout": "fr\\"esh" }\n',
		);
		const nested = writeConf(
			"nested.conf",
			'{ "version": 1, "layout": { "a": "b" } }\n',
		);
		const array = writeConf(
			"array.conf",
			'{ "version": 1, "layout": ["a"] }\n',
		);
		const dup = writeConf(
			"dup.conf",
			'{ "version": 1, "layout": "fresh", "layout": "inplace" }\n',
		);
		const space = writeConf(
			"space.conf",
			'{ "version": 1, "layout": "a b" }\n',
		);
		const ok = writeConf("ok.conf", '{ "version": 1, "layout": "fresh" }\n');
		for (const f of [quote, nested, array, dup, space]) {
			const g = run(`pb_conf_get "${f}" layout`);
			expect(g.status, f).not.toBe(0);
			expect(g.stdout).toBe("");
		}
		expect(run(`pb_conf_get "${ok}" layout`).stdout.trim()).toBe("fresh");
		expect(run(`pb_conf_get "${ok}" nothing`).status).not.toBe(0);
		expect(run(`pb_conf_get "${dir}/absent" layout`).status).not.toBe(0);
	});

	test("pb_conf_get refuses a file larger than 1 KiB", () => {
		const f = writeConf(
			"big.conf",
			`{ "version": 1, "layout": "fresh", "pad": "${"a".repeat(1100)}" }\n`,
		);
		expect(run(`pb_conf_get "${f}" layout`).status).not.toBe(0);
	});
});

describe("pb_device", () => {
	const conf = (name = "preboot.conf") => {
		const f = join(dir, name);
		run(`pb_conf_write "${f}" ${UUID} fresh host`);
		return f;
	};

	test("prints the by-partuuid path of a block device", () => {
		const root = join(dir, "root");
		mkdirSync(join(root, "dev/disk/by-partuuid"), { recursive: true });
		writeFileSync(join(root, "dev/disk/by-partuuid", UUID), "");
		const r = run(`pb_device "${conf()}"`, {
			NEO_CONV_ROOT: root,
			NEO_PREBOOT_FILE_AS_DEVICE: "1",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.trim()).toBe(`${root}/dev/disk/by-partuuid/${UUID}`);
	});

	test("dies when the path is not a block device", () => {
		const root = join(dir, "root");
		mkdirSync(join(root, "dev/disk/by-partuuid"), { recursive: true });
		writeFileSync(join(root, "dev/disk/by-partuuid", UUID), "");
		const r = run(`pb_device "${conf()}"`, { NEO_CONV_ROOT: root });
		expect(r.status).not.toBe(0);
		expect(r.stdout).toBe("");
	});

	test("dies when the config names no valid partUuid", () => {
		const f = writeConf(
			"bad.conf",
			'{ "version": 1, "partUuid": "../../etc/passwd" }\n',
		);
		const r = run(`pb_device "${f}"`);
		expect(r.status).not.toBe(0);
	});
});

describe("pb_refuse_overrides", () => {
	test("dies on a NEO_PREBOOT_* variable without NEO_CONV_TESTING", () => {
		const r = run("pb_refuse_overrides", {
			NEO_CONV_TESTING: "",
			NEO_PREBOOT_ROOT: "/tmp/x",
		});
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("NEO_PREBOOT_ROOT");
	});
	test("passes with NEO_CONV_TESTING=1, and without any override", () => {
		expect(
			run("pb_refuse_overrides", { NEO_PREBOOT_ROOT: "/tmp/x" }).status,
		).toBe(0);
		expect(run("pb_refuse_overrides", { NEO_CONV_TESTING: "" }).status).toBe(0);
	});
});

describe("constants", () => {
	test("the paths of the plan", () => {
		const r = run(
			'printf "%s\\n" "$PB_CONF" "$PB_DIR" "$PB_RUN" "$PB_STATE" "$PB_MAPPER" "$PB_SSH_PORT" "$PB_ESP_JOURNAL"',
		);
		expect(r.stdout.trim().split("\n")).toEqual([
			"/etc/neo/preboot.conf",
			"/etc/neo/preboot",
			"/run/neo-preboot",
			"/var/lib/neo-preboot",
			"neo-root",
			"2222",
			"EFI/neod/inplace.json",
		]);
	});
});

function readdirOf(d: string): string[] {
	const r = spawnSync("ls", ["-A", d], { encoding: "utf8" });
	return r.stdout.split("\n").filter(Boolean);
}
