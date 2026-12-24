import { describe, expect, test } from "vitest";
import { LockoutWatch } from "../statelock/lockout.js";
import { prebootLockoutCheck } from "./lockout.js";
import { NOT_CONFIGURED } from "./service.js";

const ok = { kernel: "6.12.1", ok: true, missing: [], builtAt: 1 };
const host = (over: Partial<typeof NOT_CONFIGURED>) => ({
	status: async () => ({
		...NOT_CONFIGURED,
		configured: true,
		pinnedKernel: "6.12.1",
		initramfs: [ok],
		sshLogins: 1,
		...over,
	}),
});

describe("prebootLockoutCheck", () => {
	test("a checked image and an ssh key: no problem", async () => {
		expect(await prebootLockoutCheck(host({}))()).toEqual({ problems: [] });
	});
	test("an image that did not pass, or none pinned, is a problem that names the fix", async () => {
		for (const over of [
			{ initramfs: [{ ...ok, ok: false, missing: ["dropbear"] }] },
			{ pinnedKernel: null },
			{ initramfs: [] },
		]) {
			const { problems } = await prebootLockoutCheck(host(over))();
			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain("sudo neo-preboot refresh --now");
		}
	});
	test("no ssh key in the image is a problem of its own", async () => {
		const { problems } = await prebootLockoutCheck(host({ sshLogins: 0 }))();
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("ssh");
		expect(problems[0]).toContain("neo-preboot prepare");
	});
	test("both problems are listed; a broken config says do not reboot and nothing else", async () => {
		expect(
			(await prebootLockoutCheck(host({ pinnedKernel: null, sshLogins: 0 }))())
				.problems,
		).toHaveLength(2);
		const broken = await prebootLockoutCheck(host({ broken: "x" }))();
		expect(broken.problems).toHaveLength(1);
		expect(broken.problems[0]).toContain("do not reboot");
	});
});

describe("the same Home item, through the LockoutWatch", () => {
	const watch = (
		check: ReturnType<typeof prebootLockoutCheck>,
		login: string | undefined,
	) => {
		const asked: string[] = [];
		const w = new LockoutWatch({
			check: async (args) => {
				asked.push(JSON.stringify(args));
				return check();
			},
			login: () => login,
			needsLogin: false,
			addresses: async () => {
				throw new Error("not asked on a preboot host");
			},
			log: { warn: () => {} },
			setTimer: () => 0,
			setRepeat: () => 0,
		});
		return { w, asked };
	};

	test("runs without a login user or addresses, and shows the item only while a problem stands", async () => {
		const bad = watch(prebootLockoutCheck(host({ sshLogins: 0 })), undefined);
		await bad.w.run();
		const items = bad.w.attention();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: "state-lock-lockout", level: "warn" });
		expect(items[0]?.detail).toContain("ssh key");
		expect(bad.asked).toEqual([JSON.stringify({ login: "", addresses: [] })]);
		const good = watch(prebootLockoutCheck(host({})), undefined);
		await good.w.run();
		expect(good.w.attention()).toEqual([]);
	});

	test("without needsLogin=false the bind lock's rule still needs the login user", async () => {
		const w = new LockoutWatch({
			check: async () => ({ problems: [] }),
			login: () => undefined,
			addresses: async () => [],
			log: { warn: () => {} },
			setTimer: () => 0,
			setRepeat: () => 0,
		});
		await w.run();
		expect(w.attention()[0]?.detail).toContain("no login user is known");
	});
});

describe("a failed build of the unlock environment in the lockout check (E9)", () => {
	test("is a problem that names what was missing", async () => {
		const { problems } = await prebootLockoutCheck(
			host({
				initramfs: [
					ok,
					{
						kernel: "unlock-build",
						ok: false,
						missing: ["an authorized ssh key"],
						builtAt: 1,
					},
				],
			}),
		)();
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("an authorized ssh key");
		expect(problems[0]).toContain("sudo neo-preboot refresh --now");
		expect(problems[0]).not.toContain("outdated");
	});
});

describe("an image that is only outdated in the lockout check (E9)", () => {
	const stale = {
		...ok,
		ok: false,
		missing: ["not rebuilt since its inputs changed: it may still hold it"],
	};

	test("with the failed build known, one problem: the build that failed", async () => {
		const { problems } = await prebootLockoutCheck(
			host({
				initramfs: [
					stale,
					{
						kernel: "unlock-build",
						ok: false,
						missing: ["an authorized ssh key"],
						builtAt: 1,
					},
				],
			}),
		)();
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("not rebuilt (an authorized ssh key)");
		expect(problems[0]).toContain(
			"The image that boots next is outdated and may still hold what was taken away (such as a removed ssh key)",
		);
	});

	test("without one, it says outdated, not incomplete", async () => {
		const { problems } = await prebootLockoutCheck(
			host({ initramfs: [stale] }),
		)();
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("is outdated");
		expect(problems[0]).not.toContain("keyboard");
	});
});
