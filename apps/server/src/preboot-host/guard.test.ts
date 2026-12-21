import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	isPrebootHost,
	REBOOT_INCOMPLETE,
	REBOOT_NOTE,
	rebootBlocker,
	rebootBlockerFromStatus,
	rebootNotes,
} from "./guard.js";
import { NOT_CONFIGURED } from "./service.js";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-guard-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

let n = 0;
const paths = () => {
	n++;
	return {
		dir: join(dir, `h${n}`),
		conf: join(dir, `h${n}`, "preboot.conf"),
		check: join(dir, `h${n}`, "check.json"),
		pinned: join(dir, `h${n}`, "pinned"),
	};
};
const verdict = (kernel: string, ok: boolean) => ({
	kernel,
	ok,
	missing: ok ? [] : ["dropbear"],
	builtAt: 1766300000000,
});
async function host(over: {
	pinned?: string | null;
	check?: unknown;
	rawCheck?: string;
}) {
	const p = paths();
	await mkdir(p.dir);
	await writeFile(p.conf, "{}");
	if (over.pinned !== null && over.pinned !== undefined)
		await writeFile(p.pinned, `${over.pinned}\n`);
	if (over.rawCheck !== undefined) await writeFile(p.check, over.rawCheck);
	else if (over.check !== undefined)
		await writeFile(p.check, JSON.stringify(over.check));
	return p;
}

describe("rebootBlocker", () => {
	test("a plain host (no preboot.conf) is never blocked, even with a failing check.json lying around", async () => {
		const p = paths();
		await mkdir(p.dir);
		await writeFile(p.check, JSON.stringify([verdict("6.12.1", false)]));
		await writeFile(p.pinned, "6.12.1\n");
		expect(await rebootBlocker(p)).toBeNull();
		expect(await isPrebootHost(p)).toBe(false);
		expect(await rebootNotes(p)).toEqual([]);
	});

	test("the pinned kernel is ok: no blocker, even when another kernel's image is bad", async () => {
		const p = await host({
			pinned: "6.12.1",
			check: [verdict("6.12.1", true), verdict("6.12.2", false)],
		});
		expect(await rebootBlocker(p)).toBeNull();
	});

	test("the pinned kernel is not ok: blocked, with the command to run", async () => {
		const p = await host({
			pinned: "6.12.2",
			check: [verdict("6.12.1", true), verdict("6.12.2", false)],
		});
		const why = await rebootBlocker(p);
		expect(why).toBe(REBOOT_INCOMPLETE);
		expect(why).toContain("sudo neo-preboot refresh --now");
		expect(why).toContain("keyboard");
	});

	test("nothing is assumed good: no pinned file, no check.json, no verdict for the pinned kernel, a broken file", async () => {
		expect(
			await rebootBlocker(
				await host({ pinned: null, check: [verdict("a", true)] }),
			),
		).toBe(REBOOT_INCOMPLETE);
		expect(await rebootBlocker(await host({ pinned: "a" }))).toBe(
			REBOOT_INCOMPLETE,
		);
		expect(
			await rebootBlocker(
				await host({ pinned: "b", check: [verdict("a", true)] }),
			),
		).toBe(REBOOT_INCOMPLETE);
		expect(
			await rebootBlocker(await host({ pinned: "a", rawCheck: "{" })),
		).toBe(REBOOT_INCOMPLETE);
		expect(
			await rebootBlocker(
				await host({ pinned: "a", check: [{ kernel: "a" }] }),
			),
		).toBe(REBOOT_INCOMPLETE);
		expect(await rebootBlocker(await host({ pinned: "  ", check: [] }))).toBe(
			REBOOT_INCOMPLETE,
		);
	});

	test("a preboot.conf that is broken still makes a preboot host: the guard applies", async () => {
		const p = await host({ pinned: "a", check: [verdict("a", true)] });
		await writeFile(p.conf, "not json at all");
		expect(await rebootBlocker(p)).toBeNull();
		await writeFile(p.check, JSON.stringify([verdict("a", false)]));
		expect(await rebootBlocker(p)).toBe(REBOOT_INCOMPLETE);
	});
});

describe("rebootNotes", () => {
	test("a preboot host is told what the reboot leads to", async () => {
		expect(await rebootNotes(await host({}))).toEqual([REBOOT_NOTE]);
		expect(REBOOT_NOTE).toContain("waits for the password");
		expect(REBOOT_NOTE).toContain("2222");
	});
});

describe("rebootBlockerFromStatus", () => {
	const ok = { kernel: "6.12.1", ok: true, missing: [], builtAt: 1 };
	const st = (over: Record<string, unknown>) =>
		({
			status: async () => ({
				...NOT_CONFIGURED,
				configured: true,
				pinnedKernel: "6.12.1",
				initramfs: [ok],
				...over,
			}),
		}) as never;

	test("a plain host and a checked image pass; everything else blocks", async () => {
		expect(
			await rebootBlockerFromStatus({ status: async () => NOT_CONFIGURED }),
		).toBeNull();
		expect(await rebootBlockerFromStatus(st({}))).toBeNull();
		expect(
			await rebootBlockerFromStatus(st({ initramfs: [{ ...ok, ok: false }] })),
		).toBe(REBOOT_INCOMPLETE);
		expect(await rebootBlockerFromStatus(st({ pinnedKernel: null }))).toBe(
			REBOOT_INCOMPLETE,
		);
		expect(await rebootBlockerFromStatus(st({ broken: "x" }))).toBe(
			REBOOT_INCOMPLETE,
		);
	});
	test("a status that cannot be read blocks, with its own words", async () => {
		const why = await rebootBlockerFromStatus({
			status: async () => {
				throw new Error("helper down");
			},
		});
		expect(why).toContain("could not be checked");
		expect(why).not.toContain("helper down");
	});
});
