import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_UNREADABLE, STEP_RECORD_UNREADABLE } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	isPrebootHost,
	REBOOT_ARMED_NOTE,
	REBOOT_INCOMPLETE,
	REBOOT_NOTE,
	REBOOT_SPLIT,
	REBOOT_SPLIT_ARMED_NOTE,
	rebootBlocker,
	rebootBlockerFromStatus,
	rebootNotes,
	rebootNotesFromStatus,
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

	test("before a preboot.conf exists: an unfinished split of /boot blocks, a clean or armed host is not blocked", async () => {
		const plain = (over: Record<string, unknown>) =>
			({ status: async () => ({ ...NOT_CONFIGURED, ...over }) }) as never;
		const split = {
			initramfs: [
				{ kernel: "boot-split", ok: false, missing: ["x"], builtAt: 1 },
			],
		};
		expect(await rebootBlockerFromStatus(plain(split))).toBe(REBOOT_SPLIT);
		expect(
			await rebootBlockerFromStatus(
				plain({
					initramfs: [
						{ kernel: "boot-split", ok: true, missing: [], builtAt: 1 },
					],
				}),
			),
		).toBeNull();
		// an armed request is for the owner to decide (the panel's own reboot), not a block: auto-update holds back by itself
		expect(
			await rebootBlockerFromStatus(
				plain({ inplaceStep: "encrypt-requested" }),
			),
		).toBeNull();
		expect(REBOOT_SPLIT).toContain("neo-preboot inplace finish");
	});

	test("an empty or torn step record blocks the panel's reboot, and the text names the file instead of sending to 'inplace finish' (M4 fix 2, Minor 3)", async () => {
		for (const why of [STEP_RECORD_UNREADABLE, CHECK_UNREADABLE]) {
			const unreadable = {
				initramfs: [
					{ kernel: "boot-split", ok: false, missing: [why], builtAt: 1 },
				],
			};
			const blocked = await rebootBlockerFromStatus({
				status: async () => ({ ...NOT_CONFIGURED, ...unreadable }),
			} as never);
			expect(blocked).toContain(why.charAt(0).toUpperCase() + why.slice(1));
			expect(blocked).toContain("remove it with sudo rm");
			expect(blocked).not.toContain("inplace finish");
			expect(blocked).not.toBe(REBOOT_SPLIT);
			// the last answer counts when the helper does not answer
			const last = await rebootBlockerFromStatus({
				status: async () => {
					throw new Error("down");
				},
				enabled: false,
				cached: () => ({ ...NOT_CONFIGURED, ...unreadable }),
			} as never);
			expect(last).toBe(blocked);
		}
	});

	test("an unfinished split blocks an encrypted host too", async () => {
		expect(
			await rebootBlockerFromStatus(
				st({
					initramfs: [
						ok,
						{ kernel: "boot-split", ok: false, missing: ["x"], builtAt: 1 },
					],
				}),
			),
		).toBe(REBOOT_SPLIT);
	});

	test("a host without a preboot.conf is not blocked by a status that cannot be read; the last answer still counts", async () => {
		const down = async () => {
			throw new Error("helper down");
		};
		expect(
			await rebootBlockerFromStatus({ status: down, enabled: false }),
		).toBeNull();
		expect(
			await rebootBlockerFromStatus({
				status: down,
				enabled: false,
				cached: () => ({
					...NOT_CONFIGURED,
					initramfs: [
						{ kernel: "boot-split", ok: false, missing: ["x"], builtAt: 1 },
					],
				}),
			}),
		).toBe(REBOOT_SPLIT);
		expect(
			await rebootBlockerFromStatus({ status: down, enabled: true }),
		).toContain("could not be checked");
	});
});

describe("rebootNotesFromStatus", () => {
	test("an encrypted host waits for the password; an armed request says so; a plain host has no note", () => {
		expect(
			rebootNotesFromStatus({ cached: () => null, enabled: false }),
		).toEqual([]);
		expect(
			rebootNotesFromStatus({ cached: () => null, enabled: true }),
		).toEqual([REBOOT_NOTE]);
		expect(
			rebootNotesFromStatus({
				cached: () => ({ ...NOT_CONFIGURED, inplaceStep: "encrypt-requested" }),
				enabled: false,
			}),
		).toEqual([REBOOT_ARMED_NOTE]);
		expect(REBOOT_ARMED_NOTE).toContain("waits for a new password");
	});

	test("an armed split asks for no password and says so in its own words (M-c)", () => {
		const notes = rebootNotesFromStatus({
			cached: () => ({ ...NOT_CONFIGURED, inplaceStep: "split-requested" }),
			enabled: false,
		});
		expect(notes).toEqual([REBOOT_SPLIT_ARMED_NOTE]);
		expect(REBOOT_SPLIT_ARMED_NOTE).toContain("needs no password");
		expect(REBOOT_SPLIT_ARMED_NOTE).not.toContain("waits for a new password");
		expect(REBOOT_SPLIT_ARMED_NOTE).not.toContain("unlock page");
	});
});

describe("a failed build of the unlock environment holds the reboot back although the kept image passes (E9)", () => {
	const failed = {
		kernel: "unlock-build",
		ok: false,
		missing: ["an authorized ssh key"],
		builtAt: 1766300000000,
	};
	const expected =
		"The unlock environment is not rebuilt (an authorized ssh key), so a reboot is held back. If something failed, repair it, then run sudo neo-preboot refresh --now";

	test("from the files", async () => {
		const p = await host({
			pinned: "6.12.1",
			check: [verdict("6.12.1", true), failed],
		});
		expect(await rebootBlocker(p)).toBe(expected);
	});

	test("from the status", async () => {
		expect(
			await rebootBlockerFromStatus({
				status: async () => ({
					...NOT_CONFIGURED,
					configured: true,
					pinnedKernel: "6.12.1",
					initramfs: [verdict("6.12.1", true), failed],
				}),
			}),
		).toBe(expected);
	});

	test("an incomplete image of the pinned kernel is the worse news and is said first", async () => {
		const p = await host({
			pinned: "6.12.1",
			check: [verdict("6.12.1", false), failed],
		});
		expect(await rebootBlocker(p)).toBe(REBOOT_INCOMPLETE);
	});
});
