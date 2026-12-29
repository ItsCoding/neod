import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockUnits } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Cloudflared } from "./cloudflared.js";

const TOKEN = Buffer.from(
	JSON.stringify({ a: "acct", t: "tunnel", s: "x".repeat(40) }),
).toString("base64");
let dir: string;
let units: ReturnType<typeof createMockUnits>;
let cf: Cloudflared;

const answers: Record<string, { ok: boolean; text: string }> = {};
const fakeFetch = (async (url: string | URL) => {
	const path = new URL(String(url)).pathname;
	const a = answers[path];
	if (!a) throw new Error("connection refused");
	return new Response(a.text, { status: a.ok ? 200 : 503 });
}) as typeof fetch;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-cfd-"));
	units = createMockUnits();
	for (const key of Object.keys(answers)) delete answers[key];
	cf = new Cloudflared({
		units,
		tokenFile: join(dir, "cloudflared", "tunnel.token"),
		logFile: join(dir, "log", "cloudflared.log"),
		metrics: "http://127.0.0.1:20241",
		fetch: fakeFetch,
	});
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("the token file", () => {
	test("is written 0600 in a 0700 directory, atomically, and nothing else is left beside it", () => {
		cf.writeToken(TOKEN);
		const file = join(dir, "cloudflared", "tunnel.token");
		expect(readFileSync(file, "utf8")).toBe(TOKEN);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "cloudflared")).mode & 0o777).toBe(0o700);
		expect(readdirSync(join(dir, "cloudflared"))).toEqual(["tunnel.token"]);
		// a second write replaces it and keeps the mode
		cf.writeToken(`${TOKEN}AAAA`);
		expect(readFileSync(file, "utf8")).toBe(`${TOKEN}AAAA`);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("refuses anything that is not a token, so no argument or newline can reach the file", () => {
		for (const bad of [
			"",
			"short",
			`${TOKEN}\n--evil`,
			"a b".repeat(20),
			"x".repeat(5000),
		])
			expect(() => cf.writeToken(bad)).toThrow();
		expect(existsSync(join(dir, "cloudflared", "tunnel.token"))).toBe(false);
	});

	test("removeToken deletes it", () => {
		cf.writeToken(TOKEN);
		expect(cf.hasToken()).toBe(true);
		cf.removeToken();
		expect(cf.hasToken()).toBe(false);
		expect(existsSync(join(dir, "cloudflared", "tunnel.token"))).toBe(false);
		expect(() => cf.removeToken()).not.toThrow();
	});
});

describe("the unit", () => {
	test("restart and stop go through UnitControl for exactly neo-cloudflared.service", async () => {
		await cf.restart();
		await cf.stop();
		expect(units.calls).toEqual([
			{ verb: "restart", unit: "neo-cloudflared.service" },
			{ verb: "stop", unit: "neo-cloudflared.service" },
		]);
	});

	test("status: inactive, active but not ready, ready with a version", async () => {
		expect(await cf.status()).toEqual({
			active: false,
			ready: false,
			version: null,
		});
		await units.start("neo-cloudflared.service");
		expect(await cf.status()).toEqual({
			active: true,
			ready: false,
			version: null,
		});
		answers["/ready"] = {
			ok: true,
			text: '{"status":200,"readyConnections":4}',
		};
		answers["/metrics"] = {
			ok: true,
			text: '# TYPE build_info gauge\nbuild_info{goversion="go1.24",revision="x",version="2026.10.7"} 1\n',
		};
		expect(await cf.status()).toEqual({
			active: true,
			ready: true,
			version: "2026.10.7",
		});
		answers["/ready"] = { ok: false, text: "" };
		expect((await cf.status()).ready).toBe(false);
	});
});

describe("the log", () => {
	test("is the tail of the file, cleaned and cut; a missing file is empty", async () => {
		expect(await cf.logs(10)).toEqual([]);
		mkdirSync(join(dir, "log"));
		const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
		lines[49] = `evil\u001b[31m ${"y".repeat(900)}`;
		writeFileSync(join(dir, "log", "cloudflared.log"), `${lines.join("\n")}\n`);
		const tail = await cf.logs(3);
		expect(tail).toHaveLength(3);
		expect(tail[0]).toBe("line 47");
		expect(tail[2]?.length).toBeLessThanOrEqual(500);
		expect(tail[2]).not.toContain("\u001b");
	});

	test("a big file is read from its end only", async () => {
		mkdirSync(join(dir, "log"));
		const big = `${"filler line\n".repeat(60_000)}last line\n`;
		writeFileSync(join(dir, "log", "cloudflared.log"), big);
		const tail = await cf.logs(2);
		expect(tail.at(-1)).toBe("last line");
		expect(tail).toHaveLength(2);
	});
});
