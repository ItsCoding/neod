import {
	AttentionItem,
	CHECK_UNREADABLE,
	type EncryptionStatus,
	STEP_RECORD_UNREADABLE,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { prebootAttention } from "./attention.js";
import { NOT_CONFIGURED, PrebootHost } from "./service.js";

const UUID = "0f1e2d3c-4b5a-4968-8777-6655443322ff";
const ok = (kernel: string) => ({
	kernel,
	ok: true,
	missing: [],
	builtAt: 1766300000000,
});
const bad = (kernel: string, missing: string[]) => ({
	kernel,
	ok: false,
	missing,
	builtAt: 1766300000000,
});
const status = (over: Partial<EncryptionStatus> = {}): EncryptionStatus => ({
	...NOT_CONFIGURED,
	configured: true,
	layout: "fresh",
	device: {
		partUuid: UUID,
		cipher: "aes-xts-plain64",
		keySize: 512,
		pbkdf: "argon2id",
		sectorSize: 4096,
		keyslots: [0, 1],
	},
	initramfs: [ok("6.12.1")],
	pinnedKernel: "6.12.1",
	recoveryKeyPresent: true,
	sshLogins: 1,
	tailscale: "host",
	...over,
});
const ids = (s: EncryptionStatus | null) =>
	prebootAttention(s).map((i) => i.id);

describe("prebootAttention", () => {
	test("nothing for a plain host, an unread status or a healthy encrypted host", () => {
		expect(prebootAttention(null)).toEqual([]);
		expect(prebootAttention(NOT_CONFIGURED)).toEqual([]);
		expect(prebootAttention(status())).toEqual([]);
	});

	test("an incomplete unlock environment is an error that says do not reboot and names what is missing", () => {
		const items = prebootAttention(
			status({
				initramfs: [
					ok("6.12.1"),
					bad("6.12.2", ["dropbear", "tls key", "nic driver", "x"]),
				],
				pinnedKernel: "6.12.2",
			}),
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "preboot-incomplete",
			level: "error",
		});
		expect(items[0]?.title).toBe(
			"The unlock environment is incomplete: do not reboot",
		);
		expect(items[0]?.detail).toContain("6.12.2");
		expect(items[0]?.detail).toContain(
			"dropbear; tls key; nic driver (+1 more)",
		);
		expect(items[0]?.detail).toContain("sudo neo-preboot refresh --now");
	});

	test("the items lead to the Encryption card and say where it is, without cutting the command off", () => {
		const [item] = prebootAttention(
			status({
				initramfs: [
					bad("6.12.2", ["a".repeat(120), "b".repeat(120), "c".repeat(120)]),
				],
				pinnedKernel: "6.12.2",
			}),
		);
		expect(item?.href).toBe("/settings/sign-in#encryption");
		expect(item?.detail).toContain(
			"the Encryption card (Settings > Sign-in security)",
		);
		expect(item?.detail).toMatch(/sudo neo-preboot refresh --now\.$/);
		expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("nothing assumed good: no pinned kernel, or none with a verdict, is the same error", () => {
		expect(ids(status({ pinnedKernel: null }))).toEqual(["preboot-incomplete"]);
		expect(ids(status({ pinnedKernel: "6.12.9" }))).toEqual([
			"preboot-incomplete",
		]);
		expect(ids(status({ initramfs: [] }))).toEqual(["preboot-incomplete"]);
	});

	test("a pass shows its percent and the time left; paused and failed say so; done shows nothing", () => {
		const re = (
			state: "running" | "paused" | "done" | "failed",
			done = 42,
			eta: number | null = 1500,
		) => ({
			state,
			bytesDone: done,
			bytesTotal: 100,
			rateBps: 1,
			etaSeconds: eta,
			at: 1,
		});
		const running = prebootAttention(status({ reencrypt: re("running") }));
		expect(running[0]).toMatchObject({
			id: "preboot-reencrypt",
			level: "warn",
		});
		expect(running[0]?.title).toBe(
			"Encrypting the system disk: 42 %, about 25 min left",
		);
		expect(
			prebootAttention(status({ reencrypt: re("running", 42, null) }))[0]
				?.title,
		).toBe("Encrypting the system disk: 42 %");
		expect(
			prebootAttention(status({ reencrypt: re("paused") }))[0]?.title,
		).toContain("paused at 42 %");
		expect(
			prebootAttention(status({ reencrypt: re("failed") }))[0],
		).toMatchObject({
			id: "preboot-reencrypt-failed",
			level: "error",
		});
		expect(ids(status({ reencrypt: re("done") }))).toEqual([]);
		// never 100 % while it still runs
		expect(
			prebootAttention(status({ reencrypt: re("running", 100, 0) }))[0]?.title,
		).toContain("99 %");
	});

	test("the recovery key that was not written down yet asks for it, and the item never carries a key", () => {
		const items = prebootAttention(status({ recoveryKeyUnseen: true }));
		expect(items.map((i) => i.id)).toEqual(["preboot-recovery-key-unseen"]);
		expect(items[0]?.title).toBe("Write down the recovery key");
		expect(items[0]?.detail).toContain("sudo neo-unlock recovery-kit");
	});

	test("in place, pass over, no recovery key: one error that names the command; not while the pass runs or the header says it does, and not on a fresh host", () => {
		const inplace = status({
			layout: "inplace",
			recoveryKeyPresent: false,
			inplaceStep: "encrypt-running",
		});
		const items = prebootAttention(inplace);
		expect(items.map((i) => i.id)).toEqual(["preboot-no-recovery-key"]);
		expect(items[0]).toMatchObject({
			level: "error",
			title: "The disk is encrypted but has no recovery key",
		});
		expect(items[0]?.detail).toContain("sudo neo-unlock passwd --recovery-key");
		expect(ids({ ...inplace, reencryptOnline: true })).toEqual([]);
		expect(ids({ ...inplace, recoveryKeyPresent: true })).toEqual([]);
		expect(
			ids({
				...inplace,
				reencrypt: {
					state: "running",
					bytesDone: 1,
					bytesTotal: 2,
					rateBps: 1,
					etaSeconds: null,
					at: 1,
				},
			}),
		).toEqual(["preboot-reencrypt"]);
		expect(ids({ ...inplace, layout: "fresh" })).toEqual([]);
		// a failed pass whose header no longer shows the pass is reported as what it is, plus the missing key
		expect(
			ids({
				...inplace,
				reencrypt: {
					state: "failed",
					bytesDone: 1,
					bytesTotal: 2,
					rateBps: 0,
					etaSeconds: null,
					at: 1,
				},
			}),
		).toEqual(["preboot-reencrypt-failed", "preboot-no-recovery-key"]);
	});

	test("in place, no readable header: no 'no recovery key' error (nobody knows whether the pass is over)", () => {
		expect(
			ids(
				status({
					layout: "inplace",
					device: null,
					recoveryKeyPresent: false,
					inplaceStep: "encrypt-running",
				}),
			),
		).toEqual([]);
	});

	test("in place: an armed request, a refusal with its reason, an unfinished boot split", () => {
		const armed = prebootAttention(
			status({ layout: "inplace", inplaceStep: "encrypt-requested" }),
		);
		expect(armed.map((i) => i.id)).toEqual(["preboot-request-armed"]);
		expect(armed[0]?.level).toBe("warn");
		expect(armed[0]?.detail).toContain("waits for a new password");
		const refused = prebootAttention(
			status({
				layout: "inplace",
				inplaceStep: "split-refused",
				inplaceReason: "the file system needs a check",
			}),
		);
		expect(refused.map((i) => i.id)).toEqual(["preboot-inplace-refused"]);
		expect(refused[0]?.detail).toContain("the file system needs a check");
		expect(
			ids(status({ layout: "inplace", inplaceStep: "encrypt-refused" })),
		).toEqual(["preboot-inplace-refused"]);
		const split = prebootAttention(
			status({
				layout: "inplace",
				inplaceStep: "split-finished",
				initramfs: [
					ok("6.12.1"),
					bad("boot-split", ["boot split not finished: the image failed"]),
				],
			}),
		);
		expect(split.map((i) => i.id)).toEqual(["preboot-boot-split"]);
		expect(split[0]?.level).toBe("error");
		expect(split[0]?.detail).toContain("boot split not finished");
		expect(split[0]?.detail).toContain("sudo neo-preboot inplace finish");
		// a finished encryption says none of this
		expect(
			ids(status({ layout: "inplace", inplaceStep: "encrypt-finished" })),
		).toEqual([]);
	});

	test("before a preboot.conf exists (configured false) the armed request, the refusal and the unfinished split still show; nothing else does", () => {
		const plain = (over: Partial<EncryptionStatus>) => ({
			...NOT_CONFIGURED,
			...over,
		});
		// the split asks for no password: its own item, with its own words (M-c)
		expect(ids(plain({ inplaceStep: "split-requested" }))).toEqual([
			"preboot-split-armed",
		]);
		const splitItem = prebootAttention(
			plain({ inplaceStep: "split-requested" }),
		);
		expect(splitItem[0]?.detail).toContain("needs no password");
		expect(splitItem[0]?.detail).not.toContain("waits for a new password");
		expect(ids(plain({ inplaceStep: "encrypt-requested" }))).toEqual([
			"preboot-request-armed",
		]);
		const refused = prebootAttention(
			plain({
				inplaceStep: "split-refused",
				inplaceReason: "The boot partition is too small",
			}),
		);
		expect(refused.map((i) => i.id)).toEqual(["preboot-inplace-refused"]);
		expect(refused[0]?.detail).toContain("The boot partition is too small");
		const split = prebootAttention(
			plain({
				initramfs: [bad("boot-split", ["the new /boot is not mounted"])],
			}),
		);
		expect(split).toHaveLength(1);
		expect(split[0]).toMatchObject({
			id: "preboot-boot-split",
			level: "error",
		});
		expect(split[0]?.detail).toContain("sudo neo-preboot inplace finish");
		// no kernel verdict, no recovery key, no "incomplete" for a host that is not encrypted
		expect(ids(plain({ initramfs: [bad("6.12.1", ["x"])] }))).toEqual([]);
		expect(ids(plain({ inplaceStep: "encrypt-running" }))).toEqual([]);
	});

	test("an empty or torn step record on a plain host: Home names the file and a remedy that is true, not 'inplace finish' (M4 fix 2, Minor 3)", () => {
		for (const why of [STEP_RECORD_UNREADABLE, CHECK_UNREADABLE]) {
			const items = prebootAttention({
				...NOT_CONFIGURED,
				initramfs: [bad("boot-split", [why])],
			});
			expect(items).toHaveLength(1);
			expect(items[0]).toMatchObject({
				id: "preboot-boot-split",
				level: "error",
			});
			expect(items[0]?.title).toContain("cannot be read");
			expect(items[0]?.detail).toContain(why);
			expect(items[0]?.detail).toContain("remove it with sudo rm");
			expect(items[0]?.detail).not.toContain("inplace finish");
		}
	});

	test("a broken config is one error and nothing else is said", () => {
		const items = prebootAttention({
			...NOT_CONFIGURED,
			configured: true,
			broken: "preboot.conf is not valid",
		});
		expect(items.map((i) => i.id)).toEqual(["preboot-config-broken"]);
		expect(items[0]?.level).toBe("error");
	});

	test("every item passes the Home schema", () => {
		const all = prebootAttention(
			status({
				pinnedKernel: null,
				recoveryKeyUnseen: true,
				reencrypt: {
					state: "running",
					bytesDone: 1,
					bytesTotal: 3,
					rateBps: 1,
					etaSeconds: 90_000,
					at: 1,
				},
			}),
		);
		expect(all).toHaveLength(3);
		for (const i of all)
			expect(AttentionItem.safeParse(i).success, i.id).toBe(true);
	});
});

describe("PrebootHost", () => {
	const make = (
		over: { enabled?: boolean; answer?: unknown; now?: () => number } = {},
	) => {
		const calls: string[] = [];
		const clock = { t: 1000 };
		const host = new PrebootHost({
			helper: {
				call: (async (op: string) => {
					calls.push(op);
					if (over.answer instanceof Error) throw over.answer;
					return over.answer ?? status();
				}) as never,
			},
			enabled: over.enabled ?? true,
			now: over.now ?? (() => clock.t),
			log: { warn: () => {} },
		});
		return { host, calls, clock };
	};

	test("a host that is not encrypted is never asked and has no items", async () => {
		const { host, calls } = make({ enabled: false });
		expect(await host.status()).toEqual(NOT_CONFIGURED);
		expect(host.attention()).toEqual([]);
		host.start();
		expect(calls).toEqual([]);
	});

	test("a real host without a preboot.conf watches: it is asked and its pre-conf steps reach Home", async () => {
		const answer = {
			...NOT_CONFIGURED,
			inplaceStep: "split-refused",
			inplaceReason: "The boot partition is too small",
		};
		const calls: string[] = [];
		const host = new PrebootHost({
			helper: {
				call: (async (op: string) => {
					calls.push(op);
					return answer;
				}) as never,
			},
			enabled: () => false,
			watch: true,
			now: () => 1,
		});
		expect(host.enabled).toBe(false);
		await host.status();
		expect(calls).toEqual(["preboot.status"]);
		expect(host.attention().map((i) => i.id)).toEqual([
			"preboot-inplace-refused",
		]);
		expect(host.rebootWaits()).toBe(false);
	});

	test("a preboot.conf that appears while it runs makes the host encrypted without a restart", async () => {
		const state = { conf: false };
		const calls: string[] = [];
		const host = new PrebootHost({
			helper: {
				call: (async (op: string) => {
					calls.push(op);
					return state.conf ? status() : NOT_CONFIGURED;
				}) as never,
			},
			enabled: () => state.conf,
			now: () => 1,
		});
		expect(host.enabled).toBe(false);
		expect(await host.status()).toEqual(NOT_CONFIGURED);
		expect(calls).toEqual([]);
		state.conf = true;
		expect(host.enabled).toBe(true);
		expect((await host.status({ fresh: true })).configured).toBe(true);
		expect(calls).toEqual(["preboot.status"]);
	});

	test("rebootWaits: an armed request and an unfinished split hold the reboot, nothing else does", async () => {
		const waits = async (over: Partial<EncryptionStatus>) => {
			const { host } = make({ answer: { ...NOT_CONFIGURED, ...over } });
			await host.status();
			return host.rebootWaits();
		};
		expect(await waits({})).toBe(false);
		expect(await waits({ inplaceStep: "encrypt-requested" })).toBe(true);
		expect(await waits({ inplaceStep: "split-requested" })).toBe(true);
		expect(await waits({ inplaceStep: "split-refused" })).toBe(false);
		expect(await waits({ initramfs: [bad("boot-split", ["x"])] })).toBe(true);
		expect(await waits({ initramfs: [ok("boot-split")] })).toBe(false);
		expect(make().host.rebootWaits()).toBe(false);
	});

	test("an answer is reused for ten seconds, a fresh read can be asked for, readers in flight share one call", async () => {
		const { host, calls, clock } = make();
		await Promise.all([host.status(), host.status()]);
		expect(calls).toEqual(["preboot.status"]);
		await host.status();
		expect(calls).toHaveLength(1);
		clock.t += 10_001;
		await host.status();
		expect(calls).toHaveLength(2);
		await host.status({ fresh: true });
		expect(calls).toHaveLength(3);
	});

	test("after invalidate() the next read asks the helper again, and Home keeps its items until it answers", async () => {
		const { host, calls } = make({
			answer: status({ recoveryKeyUnseen: true }),
		});
		await host.status();
		host.invalidate();
		expect(host.attention().map((i) => i.id)).toEqual([
			"preboot-recovery-key-unseen",
		]);
		await host.status();
		expect(calls).toHaveLength(2);
		await host.status();
		expect(calls).toHaveLength(2);
	});

	test("an answer that does not match the schema is an UNAVAILABLE error, and items come from the last good answer", async () => {
		const good = make({ answer: status({ recoveryKeyUnseen: true }) });
		await good.host.status();
		expect(good.host.attention().map((i) => i.id)).toEqual([
			"preboot-recovery-key-unseen",
		]);
		const bad = make({ answer: { configured: true, extra: 1 } });
		await expect(bad.host.status()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(bad.host.attention()).toEqual([]);
		expect(bad.host.cached()).toBeNull();
	});

	test("attempts: the text of the helper, null when there is none, an error when the answer is not the shape", async () => {
		expect(await make({ answer: { text: "{}" } }).host.attempts()).toBe("{}");
		expect(await make({ answer: { text: null } }).host.attempts()).toBeNull();
		await expect(
			make({ answer: { nope: 1 } }).host.attempts(),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("start reads the status at once and again on the timer; stop ends the timer", async () => {
		const timers: (() => void)[] = [];
		const cleared: unknown[] = [];
		const calls: string[] = [];
		const host = new PrebootHost({
			helper: {
				call: (async (op: string) => {
					calls.push(op);
					return status();
				}) as never,
			},
			enabled: true,
			now: () => 1,
			setRepeat: (fn) => {
				timers.push(fn);
				return timers.length;
			},
			clearRepeat: (t) => cleared.push(t),
		});
		host.start();
		host.start();
		await new Promise((r) => setTimeout(r, 5));
		expect(calls).toEqual(["preboot.status"]);
		timers[0]?.();
		await new Promise((r) => setTimeout(r, 5));
		expect(calls).toHaveLength(2);
		host.stop();
		expect(cleared).toEqual([1]);
	});
});

describe("the poll on a host where nothing is configured or armed (review m7)", () => {
	test("reads every ten minutes; every minute once something is under way", async () => {
		let now = 0;
		let answer: EncryptionStatus = NOT_CONFIGURED;
		const calls: string[] = [];
		const timers: (() => void)[] = [];
		const host = new PrebootHost({
			helper: {
				call: (async (op: string) => {
					calls.push(op);
					return answer;
				}) as never,
			},
			enabled: false,
			watch: true,
			now: () => now,
			setRepeat: (fn) => {
				timers.push(fn);
				return timers.length;
			},
		});
		const minute = async () => {
			now += 60_000;
			timers[0]?.();
			await new Promise((r) => setTimeout(r, 5));
		};
		host.start();
		await new Promise((r) => setTimeout(r, 5));
		for (let i = 0; i < 9; i += 1) await minute();
		expect(calls).toHaveLength(1);
		answer = { ...NOT_CONFIGURED, inplaceStep: "encrypt-requested" };
		await minute();
		expect(calls).toHaveLength(2);
		await minute();
		expect(calls).toHaveLength(3);
	});
});

describe("a failed build of the unlock environment on Home (E9)", () => {
	const failed = bad("unlock-build", ["an authorized ssh key"]);

	test("is an error that names what was missing, although the pinned image passes", () => {
		const items = prebootAttention(
			status({ initramfs: [ok("6.12.1"), failed] }),
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "preboot-build-failed",
			level: "error",
			title: "The unlock environment is not rebuilt: do not reboot",
		});
		expect(items[0]?.detail).toContain("an authorized ssh key");
		expect(items[0]?.detail).toContain("sudo neo-preboot refresh --now");
		expect(items[0]?.detail).not.toContain("outdated");
	});

	test("with the pinned image incomplete too, one item: the incomplete one", () => {
		expect(
			ids(status({ initramfs: [bad("6.12.1", ["dropbear"]), failed] })),
		).toEqual(["preboot-incomplete"]);
	});
});

describe("an image that is only outdated on Home (E9)", () => {
	const stale = bad("6.12.1", [
		"not rebuilt since its inputs changed: it may still hold what was taken away ?a removed ssh key?",
	]);

	test("with the failed build known, one item: the build that failed", () => {
		const items = prebootAttention(
			status({
				initramfs: [stale, bad("unlock-build", ["an authorized ssh key"])],
			}),
		);
		expect(items.map((i) => i.id)).toEqual(["preboot-build-failed"]);
		// right after the reason, where no cut can drop it
		expect(items[0]?.detail).toContain(
			"Reason: an authorized ssh key. The image that boots next is outdated and may still hold what was taken away (such as a removed ssh key). A reboot is held back",
		);
	});

	test("without one, it says outdated, not incomplete", () => {
		const items = prebootAttention(status({ initramfs: [stale] }));
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "preboot-incomplete",
			level: "error",
			title: "The unlock environment is outdated: do not reboot",
		});
		expect(items[0]?.detail).toContain("removed ssh key");
		expect(items[0]?.detail).toContain("sudo neo-preboot refresh --now");
		expect(items[0]?.detail).not.toContain("keyboard");
	});
});
