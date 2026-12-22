import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	isEncryptedHost,
	prebootConfPresent,
	readPrebootConfig,
} from "./config.js";

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-preboot-host-"));
});
afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const GOOD = {
	version: 1,
	partUuid: "0f1e2d3c-4b5a-4968-8777-6655443322ff",
	mapper: "neo-root",
	layout: "fresh",
	sshPort: 2222,
	tailscale: "host",
	createdAt: 1766300000000,
};
const STATE = {
	version: 1,
	partUuid: "0b8f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b",
	mapper: "neo-state",
	mountPoint: "/srv/neo-state",
};

async function put(name: string, content: unknown): Promise<string> {
	const p = join(dir, name);
	await writeFile(
		p,
		typeof content === "string" ? content : JSON.stringify(content),
	);
	return p;
}
const absent = (name: string) => join(dir, `absent-${name}`);

describe("readPrebootConfig", () => {
	test("reads a valid file", async () => {
		expect(await readPrebootConfig(await put("good.conf", GOOD))).toEqual(GOOD);
	});
	test("an absent file is null, not an error", async () => {
		expect(await readPrebootConfig(absent("a"))).toBeNull();
	});
	test("a file that is not JSON throws INVALID", async () => {
		await expect(
			readPrebootConfig(await put("bad.conf", "{nope")),
		).rejects.toMatchObject({ code: "INVALID" });
	});
	test("an invalid shape (wrong mapper, extra key) throws INVALID", async () => {
		await expect(
			readPrebootConfig(
				await put("mapper.conf", { ...GOOD, mapper: "neo-state" }),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			readPrebootConfig(await put("extra.conf", { ...GOOD, key: "x" })),
		).rejects.toMatchObject({ code: "INVALID" });
	});
	test("a path that cannot be read as a file throws INVALID (a folder)", async () => {
		await expect(readPrebootConfig(dir)).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});

describe("isEncryptedHost", () => {
	test("a plain host is not encrypted", async () => {
		expect(
			await isEncryptedHost({
				statePath: absent("s1"),
				prebootPath: absent("p1"),
			}),
		).toBe(false);
	});
	test("the bind lock alone counts", async () => {
		expect(
			await isEncryptedHost({
				statePath: await put("state.conf", STATE),
				prebootPath: absent("p2"),
			}),
		).toBe(true);
	});
	test("preboot alone counts", async () => {
		expect(
			await isEncryptedHost({
				statePath: absent("s3"),
				prebootPath: await put("pre.conf", GOOD),
			}),
		).toBe(true);
	});
	test("a broken preboot config counts as encrypted and tells why", async () => {
		const heard: string[] = [];
		expect(
			await isEncryptedHost({
				statePath: absent("s4"),
				prebootPath: await put("broken-pre.conf", "{"),
				onError: (e) => heard.push(e.message),
			}),
		).toBe(true);
		expect(heard).toHaveLength(1);
		expect(heard[0]).toContain("not valid JSON");
	});
	test("a broken state lock config counts as encrypted", async () => {
		expect(
			await isEncryptedHost({
				statePath: await put("broken-state.conf", "[]"),
				prebootPath: absent("p5"),
			}),
		).toBe(true);
	});
});

describe("prebootConfPresent", () => {
	test("absent is false; a valid, a broken and an empty file are there (fail closed); it follows the file while the process runs", async () => {
		const path = absent("live");
		expect(prebootConfPresent(path)).toBe(false);
		await writeFile(path, JSON.stringify(GOOD));
		expect(prebootConfPresent(path)).toBe(true);
		await rm(path);
		expect(prebootConfPresent(path)).toBe(false);
		expect(prebootConfPresent(await put("broken-live.conf", "{nope"))).toBe(
			true,
		);
		expect(prebootConfPresent(await put("empty-live.conf", ""))).toBe(true);
		// a path that cannot be looked at (a file where a folder should be) is not "no such file": still counts as there
		expect(
			prebootConfPresent(join(await put("a-file", "x"), "preboot.conf")),
		).toBe(true);
	});
});
