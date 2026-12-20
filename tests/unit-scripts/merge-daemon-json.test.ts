import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const dockerDir = join(import.meta.dirname, "..", "..", "install", "docker");
const script = join(dockerDir, "merge-daemon-json.mjs");
const neoJson = join(dockerDir, "daemon.neo.json");

let dir = "";
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-merge-daemon-"));
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

const FLAGS = [
	"--pool",
	"172.20.0.0/14",
	"--proxy",
	"172.30.0.0/16",
	"--lan",
	"172.29.0.0/16",
];

let counter = 0;
function merge(existing: string | null, flags = FLAGS) {
	const file = join(dir, `daemon-${++counter}.json`);
	if (existing !== null) writeFileSync(file, existing);
	const r = spawnSync(process.execPath, [script, file, neoJson, ...flags], {
		encoding: "utf8",
	});
	return {
		status: r.status,
		out: r.stdout.trim(),
		err: r.stderr.trim(),
		file,
		json: () =>
			JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>,
	};
}

describe("merge-daemon-json", () => {
	test("a missing file is created with neod's keys and the pool filled in", () => {
		const r = merge(null);
		expect(r.status).toBe(0);
		expect(r.out).toBe("changed");
		expect(r.json()).toEqual({
			"log-driver": "local",
			"log-opts": { "max-size": "20m", "max-file": "5" },
			"default-address-pools": [{ base: "172.20.0.0/14", size: 24 }],
		});
		expect(statSync(r.file).mode & 0o777).toBe(0o644);
	});

	test("missing keys are added and the owner's keys are kept", () => {
		const r = merge('{ "debug": true, "log-driver": "json-file" }');
		expect(r.status).toBe(0);
		expect(r.out).toBe("changed");
		const json = r.json();
		expect(json.debug).toBe(true);
		expect(json["log-driver"]).toBe("json-file");
		expect(json["log-opts"]).toEqual({ "max-size": "20m", "max-file": "5" });
		expect(json["default-address-pools"]).toEqual([
			{ base: "172.20.0.0/14", size: 24 },
		]);
	});

	test("a file that already has every key is not written", () => {
		const first = merge(null);
		const before = statSync(first.file).mtimeMs;
		const r = spawnSync(
			process.execPath,
			[script, first.file, neoJson, ...FLAGS],
			{
				encoding: "utf8",
			},
		);
		expect(r.stdout.trim()).toBe("unchanged");
		expect(statSync(first.file).mtimeMs).toBe(before);
		expect(existsSync(`${first.file}.neo-new`)).toBe(false);
	});

	test("an owner's pool is kept, not replaced by neod's", () => {
		const r = merge(
			'{ "default-address-pools": [{ "base": "10.200.0.0/16", "size": 24 }] }',
		);
		expect(r.status).toBe(0);
		expect(r.json()["default-address-pools"]).toEqual([
			{ base: "10.200.0.0/16", size: 24 },
		]);
	});

	test.each([
		['{ "iptables": false }', '"iptables": false'],
		['{ "firewall-backend": "nftables" }', '"firewall-backend": "nftables"'],
		['{ "bip": "172.30.0.1/24" }', '"bip": "172.30.0.1/24"'],
		['{ "bip": "172.29.5.1/24" }', "172.29.0.0/16"],
		[
			'{ "default-address-pools": [{ "base": "172.30.8.0/21", "size": 24 }] }',
			'"default-address-pools" entry "172.30.8.0/21"',
		],
	])("the conflict %s exits 4 and names the key", (content, fragment) => {
		const r = merge(content);
		expect(r.status).toBe(4);
		expect(r.err).toContain(fragment);
		// Nothing was changed.
		expect(readFileSync(r.file, "utf8")).toBe(content);
	});

	test("an iptables firewall backend and a bip elsewhere are fine", () => {
		const r = merge(
			'{ "firewall-backend": "iptables", "bip": "172.18.0.1/16", "iptables": true }',
		);
		expect(r.status).toBe(0);
	});

	test("invalid JSON exits 4 and is left alone", () => {
		const r = merge("{ not json");
		expect(r.status).toBe(4);
		expect(r.err).toContain("not valid JSON");
		expect(readFileSync(r.file, "utf8")).toBe("{ not json");
	});

	test("an array at the top level exits 4", () => {
		expect(merge("[]").status).toBe(4);
	});

	test("missing flags are a usage error", () => {
		const r = merge("{}", ["--pool", "172.20.0.0/14"]);
		expect(r.status).toBe(2);
	});
});
