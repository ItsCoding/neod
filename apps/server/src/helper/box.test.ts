import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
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

describe("box.terminal.set", () => {
	const LINE =
		'restrict,pty,port-forwarding,from="192.168.1.10" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyExampleKeyExampleKeyExample00 neo-box-terminal';
	const HEADER = "# Written by the neo installer\n";
	const live = () => join(sshDir, "terminal.keys");
	const stash = () => join(sshDir, "terminal.keys.off");
	const withKey = () => writeFileSync(live(), `${HEADER}${LINE}\n`);

	test("off moves the key line out of terminal.keys into a file sshd does not read", async () => {
		asWorker();
		withKey();
		await expect(
			module().ops["box.terminal.set"]({ enabled: false }),
		).resolves.toEqual({ ok: true });
		expect(readFileSync(live(), "utf8")).toBe(HEADER);
		expect(readFileSync(stash(), "utf8")).toBe(`${LINE}\n`);
		expect(statSync(stash()).mode & 0o777).toBe(0o600);
	});

	test("on moves it back, and the stash is gone", async () => {
		asWorker();
		withKey();
		const { ops } = module();
		await ops["box.terminal.set"]({ enabled: false });
		await expect(ops["box.terminal.set"]({ enabled: true })).resolves.toEqual({
			ok: true,
		});
		expect(readFileSync(live(), "utf8")).toBe(`${HEADER}${LINE}\n`);
		expect(existsSync(stash())).toBe(false);
		expect(statSync(live()).mode & 0o777).toBe(0o644);
	});

	test("both directions are idempotent", async () => {
		asWorker();
		withKey();
		const { ops } = module();
		await ops["box.terminal.set"]({ enabled: true });
		expect(readFileSync(live(), "utf8")).toBe(`${HEADER}${LINE}\n`);
		await ops["box.terminal.set"]({ enabled: false });
		await ops["box.terminal.set"]({ enabled: false });
		expect(readFileSync(stash(), "utf8")).toBe(`${LINE}\n`);
		expect(readFileSync(live(), "utf8")).toBe(HEADER);
	});

	test("an off and an on at the same time never lose the key, in either order, and leave no temporary file", async () => {
		asWorker();
		for (const order of [
			[false, true],
			[true, false],
		]) {
			for (let round = 0; round < 15; round++) {
				withKey();
				rmSync(stash(), { force: true });
				const { ops } = module();
				await Promise.allSettled(
					order.map((enabled) => ops["box.terminal.set"]({ enabled })),
				);
				const inLive = readFileSync(live(), "utf8").includes(LINE);
				const inStash =
					existsSync(stash()) && readFileSync(stash(), "utf8").includes(LINE);
				expect(inLive || inStash, `order ${order} round ${round}`).toBe(true);
				// the last call decides where it is, and it is never in both once both finished
				expect(inLive && inStash, `order ${order} round ${round}`).toBe(false);
				expect(inLive, `order ${order} round ${round}`).toBe(
					order[order.length - 1],
				);
				expect(readdirSync(sshDir).filter((n) => n.includes(".new"))).toEqual(
					[],
				);
			}
		}
	});

	test("on with no key anywhere says so and changes nothing", async () => {
		asWorker();
		writeFileSync(live(), HEADER);
		await expect(
			module().ops["box.terminal.set"]({ enabled: true }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readFileSync(live(), "utf8")).toBe(HEADER);
		expect(existsSync(stash())).toBe(false);
	});

	test("takes no key from the caller: a key in the arguments is refused", async () => {
		asWorker();
		withKey();
		const handlers = createOps({
			...defaultOpsDeps(() => "test"),
			box: { envFile, sshDir, ownerUid: process.getuid?.() ?? 0 },
		});
		await expect(
			runOp(handlers, "box.terminal.set", { enabled: true, key: LINE }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			runOp(handlers, "box.terminal.set", { enabled: false }),
		).resolves.toMatchObject({ result: { ok: true } });
		expect(readFileSync(live(), "utf8")).toBe(HEADER);
	});

	test("is refused on a panel and touches nothing", async () => {
		asPanel();
		withKey();
		await expect(
			module().ops["box.terminal.set"]({ enabled: false }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(readFileSync(live(), "utf8")).toBe(`${HEADER}${LINE}\n`);
	});

	test("refuses a key file that is a link, and a folder with another owner", async () => {
		asWorker();
		const target = join(dir, "target.txt");
		writeFileSync(target, `${HEADER}${LINE}\n`);
		rmSync(live());
		symlinkSync(target, live());
		await expect(
			module().ops["box.terminal.set"]({ enabled: false }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readFileSync(target, "utf8")).toBe(`${HEADER}${LINE}\n`);
		rmSync(live());
		withKey();
		const other = createBoxModule({
			envFile,
			sshDir,
			ownerUid: (process.getuid?.() ?? 0) + 1,
		});
		await expect(
			other.ops["box.terminal.set"]({ enabled: false }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a line that is not a key line never lands in the stash as a key", async () => {
		asWorker();
		writeFileSync(
			live(),
			`${HEADER}${LINE}\n${LINE.repeat(2).replace(/\n/g, " ")}\n`,
		);
		await expect(
			module().ops["box.terminal.set"]({ enabled: false }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(stash())).toBe(false);
	});

	test("release removes the stash too", async () => {
		asWorker();
		withKey();
		const { ops } = module();
		await ops["box.terminal.set"]({ enabled: false });
		await ops["box.release"]({});
		expect(existsSync(stash())).toBe(false);
		expect(existsSync(live())).toBe(false);
	});
});
