import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, helperOpTimeoutMs } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { BOX_KEY_FILES, createBoxModule } from "./box.js";
import type { ChildCall } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";

let dir: string;
let envFile: string;
let sshDir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-box-helper-"));
	envFile = join(dir, "neo.env");
	sshDir = join(dir, "ssh");
	mkdirSync(sshDir);
	for (const name of BOX_KEY_FILES) writeFileSync(join(sshDir, name), "key\n");
	writeFileSync(join(sshDir, "other.txt"), "keep\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const asWorker = () =>
	writeFileSync(envFile, "NEO_HOST=real\nNEO_ROLE=worker\n");
const asPanel = () => writeFileSync(envFile, "NEO_HOST=real\nNEO_PORT=8080\n");

function module(extra: { code?: number; now?: () => number } = {}) {
	const calls: ChildCall[] = [];
	const m = createBoxModule({
		envFile,
		sshDir,
		ownerUid: process.getuid?.() ?? 0,
		systemctl: "/usr/bin/systemctl",
		now: extra.now,
		run: async (call) => {
			calls.push(call);
			return { code: extra.code ?? 0, stdout: "" };
		},
	});
	return { ops: m.ops, calls };
}

describe("box.release", () => {
	test("deletes the two key files of a worker and nothing else", async () => {
		asWorker();
		await expect(module().ops["box.release"]({})).resolves.toEqual({
			ok: true,
		});
		for (const name of BOX_KEY_FILES)
			expect(existsSync(join(sshDir, name))).toBe(false);
		expect(existsSync(join(sshDir, "other.txt"))).toBe(true);
	});

	test("is fine when a file is already gone, and when called twice", async () => {
		asWorker();
		rmSync(join(sshDir, "terminal.keys"));
		const { ops } = module();
		await ops["box.release"]({});
		await expect(ops["box.release"]({})).resolves.toEqual({ ok: true });
	});

	test("is refused on a panel, and nothing is deleted", async () => {
		asPanel();
		await expect(module().ops["box.release"]({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const name of BOX_KEY_FILES)
			expect(existsSync(join(sshDir, name))).toBe(true);
	});

	test("is refused when neo.env is missing or only mentions the role in a comment", async () => {
		await expect(module().ops["box.release"]({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		writeFileSync(envFile, "# NEO_ROLE=worker\nNEO_ROLE=worker2\n");
		await expect(module().ops["box.release"]({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	test("refuses a folder that is a link, and one with another owner", async () => {
		asWorker();
		const real = join(dir, "real");
		mkdirSync(real);
		const link = join(dir, "link");
		symlinkSync(real, link);
		const viaLink = createBoxModule({
			envFile,
			sshDir: link,
			ownerUid: process.getuid?.() ?? 0,
		});
		await expect(viaLink.ops["box.release"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		const other = createBoxModule({
			envFile,
			sshDir,
			ownerUid: (process.getuid?.() ?? 0) + 1,
		});
		await expect(other.ops["box.release"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(existsSync(join(sshDir, "agent.keys"))).toBe(true);
	});

	test("a key file that is a link is removed as a link, its target stays", async () => {
		asWorker();
		const target = join(dir, "target.txt");
		writeFileSync(target, "precious\n");
		rmSync(join(sshDir, "agent.keys"));
		symlinkSync(target, join(sshDir, "agent.keys"));
		await module().ops["box.release"]({});
		expect(existsSync(target)).toBe(true);
		expect(existsSync(join(sshDir, "agent.keys"))).toBe(false);
	});
});

describe("system.poweroff", () => {
	test("asks systemd for one switch-off, with a fixed command", async () => {
		asWorker();
		const { ops, calls } = module();
		await expect(ops["system.poweroff"]({})).resolves.toEqual({ ok: true });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.file).toBe("/usr/bin/systemctl");
		expect(calls[0]?.args).toEqual([
			"--no-pager",
			"--no-ask-password",
			"--no-block",
			"poweroff",
		]);
	});

	test("is refused on a panel and runs nothing", async () => {
		asPanel();
		const { ops, calls } = module();
		await expect(ops["system.poweroff"]({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(calls).toEqual([]);
	});

	test("a second request within a minute is refused", async () => {
		asWorker();
		let t = 1_000_000;
		const { ops, calls } = module({ now: () => t });
		await ops["system.poweroff"]({});
		t += 30_000;
		await expect(ops["system.poweroff"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(calls).toHaveLength(1);
		t += 31_000;
		await expect(ops["system.poweroff"]({})).resolves.toEqual({ ok: true });
	});

	test("says so when systemd refuses", async () => {
		asWorker();
		await expect(
			module({ code: 1 }).ops["system.poweroff"]({}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("registered in the helper", () => {
	test("both operations are answered by createOps and take no arguments", async () => {
		asWorker();
		const handlers = createOps({
			...defaultOpsDeps(() => "test"),
			box: { envFile, sshDir, ownerUid: process.getuid?.() ?? 0 },
		});
		await expect(runOp(handlers, "box.release", {})).resolves.toMatchObject({
			result: { ok: true },
		});
		await expect(
			runOp(handlers, "box.release", { path: "/etc" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(helperOpTimeoutMs("system.poweroff")).toBeGreaterThan(0);
		expect(HELPER_OPS["box.release"]).toBeDefined();
	});
});
