import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_UNREADABLE, STEP_RECORD_UNREADABLE } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	isPrebootHost,
	OUTDATED_IMAGE_REASON,
	REBOOT_ARMED_NOTE,
	REBOOT_INCOMPLETE,
	REBOOT_NOTE,
	REBOOT_OUTDATED,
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

describe("an image that is only outdated (E9)", () => {
	// check.json as part E9 of the proof left it, the ssh keys taken away
	const KERNEL = "6.12.122+deb13-amd64";
	const E9_CHECK = `[{"kernel":"6.12.122+deb13-amd64","ok":false,"missing":["not rebuilt since its inputs changed: it may still hold what was taken away ?a removed ssh key?"],"builtAt":1798116112000},{"kernel":"unlock-build","ok":false,"missing":["an authorized ssh key"],"builtAt":1798116686000}]`;
	const notRebuilt =
		"The unlock environment is not rebuilt (an authorized ssh key), so a reboot is held back. If something failed, repair it, then run sudo neo-preboot refresh --now";
	// a power cut boots the outdated image whatever the button says: the removed key must not go unsaid
	const expected = `${notRebuilt}. The image that boots next is outdated and may still hold what was taken away (such as a removed ssh key)`;
	const fromStatus = (
		pinnedKernel: string | null,
		initramfs: ReturnType<typeof verdict>[],
	) =>
		rebootBlockerFromStatus({
			status: async () => ({
				...NOT_CONFIGURED,
				configured: true,
				pinnedKernel,
				initramfs,
			}),
		});

	test("with the failed build known, its sentence names the cause (files and status)", async () => {
		const p = await host({ pinned: KERNEL, rawCheck: E9_CHECK });
		expect(await rebootBlocker(p)).toBe(expected);
		expect(await fromStatus(KERNEL, JSON.parse(E9_CHECK))).toBe(expected);
	});

	test("without a failed build it is called outdated, not incomplete", async () => {
		const [stale] = JSON.parse(E9_CHECK);
		const p = await host({ pinned: KERNEL, check: [stale] });
		expect(await rebootBlocker(p)).toBe(REBOOT_OUTDATED);
		expect(await fromStatus(KERNEL, [stale])).toBe(REBOOT_OUTDATED);
		expect(REBOOT_OUTDATED).toContain("sudo neo-preboot refresh --now");
		expect(REBOOT_OUTDATED).not.toContain("incomplete");
	});

	test("every combination is refused exactly when it was before, with the sentence that fits", async () => {
		const outdated = `${OUTDATED_IMAGE_REASON}: it may still hold what was taken away`;
		const images: [string, { ok: boolean; missing: string[] } | null][] = [
			["absent", null],
			["ok", { ok: true, missing: [] }],
			["no reason", { ok: false, missing: [] }],
			["part missing", { ok: false, missing: ["dropbear"] }],
			["outdated", { ok: false, missing: [outdated] }],
			["outdated first", { ok: false, missing: [outdated, "dropbear"] }],
			["outdated last", { ok: false, missing: ["dropbear", outdated] }],
		];
		const builds = [
			[],
			[
				{
					kernel: "unlock-build",
					ok: false,
					missing: ["why"],
					builtAt: 1,
				},
			],
			[{ kernel: "unlock-build", ok: true, missing: [], builtAt: 1 }],
		];
		for (const pinned of [null, "", KERNEL])
			for (const [name, image] of images)
				for (const build of builds) {
					const checks = [
						...(image ? [{ kernel: KERNEL, ...image, builtAt: 1 }] : []),
						...build,
					];
					const known = pinned === KERNEL;
					const failed = build[0]?.ok === false;
					// the rule before: the pinned kernel's image is ok and no build failed
					const refused = !(known && image?.ok === true) || failed;
					let want: string | null = null;
					if (refused) {
						if (known && name === "outdated")
							want = failed
								? expected.replace("an authorized ssh key", "why")
								: REBOOT_OUTDATED;
						else if (known && name === "ok")
							want = notRebuilt.replace("an authorized ssh key", "why");
						else want = REBOOT_INCOMPLETE;
					}
					const label = `${pinned} / ${name} / ${JSON.stringify(build)}`;
					const p = await host({ pinned, check: checks });
					expect(await rebootBlocker(p), label).toBe(want);
					expect(await fromStatus(pinned, checks), label).toBe(want);
				}
	});

	test("the reason is the one neo-preboot writes, and it reaches check.json unchanged", async () => {
		const script = await readFile(
			new URL("../../../../install/preboot/neo-preboot", import.meta.url),
			"utf8",
		);
		const body = script.slice(script.indexOf("\nstale_problem() {"));
		const printed = body
			.slice(0, body.indexOf("\n}"))
			.match(/printf '([^']*)\\n'/);
		expect(printed?.[1]?.startsWith(OUTDATED_IMAGE_REASON)).toBe(true);
		// json_str turns every other character into `?`
		expect(OUTDATED_IMAGE_REASON).toMatch(/^[A-Za-z0-9._/+:@%,= -]{1,120}$/);
	});
});
