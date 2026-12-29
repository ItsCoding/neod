import { createECDH, randomBytes } from "node:crypto";
import { NeoError, type SmtpInput } from "@neo/shared";
import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { loginDevice } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import {
	type NotifyEvent,
	NotifyService,
	SMTP_PASSWORD_SECRET,
	VAPID_SECRET,
} from "./service.js";
import { type SmtpConfig, SmtpError } from "./smtp.js";
import { NotifyStore } from "./store.js";
import { DEFAULT_VAPID_SUBJECT, type PushPost } from "./webpush.js";

const HOUR = 3_600_000;
const open: Array<() => void> = [];
afterEach(() => {
	for (const fn of open.splice(0)) fn();
});

interface Rig {
	db: ReturnType<typeof openDb>;
	now: { t: number };
	service: NotifyService;
	store: NotifyStore;
	secrets: SecretStore;
	mails: {
		config: SmtpConfig;
		subject: string;
		text: string;
		options?: { ehloName?: string } | undefined;
	}[];
	pushes: { url: string; headers: Record<string, string>; body: Buffer }[];
	mailFails: { error: Error | null };
	pushStatus: { code: number };
}

function rig(opts: { key?: boolean; noSubject?: boolean } = {}): Rig {
	const db = openDb(":memory:");
	open.push(() => db.$client.close());
	runMigrations(db);
	const now = { t: Date.UTC(2026, 11, 15, 10, 0, 0) };
	const clock = () => now.t;
	const secrets = new SecretStore(
		db,
		opts.key === false ? undefined : randomBytes(32),
		clock,
	);
	const store = new NotifyStore(db, clock);
	const mails: Rig["mails"] = [];
	const pushes: Rig["pushes"] = [];
	const mailFails: Rig["mailFails"] = { error: null };
	const pushStatus = { code: 201 };
	const post: PushPost = async (url, headers, body) => {
		pushes.push({ url: url.href, headers, body });
		return { status: pushStatus.code };
	};
	const service = new NotifyService({
		store,
		secrets,
		clock,
		baseUrl: () => "https://neo.example",
		...(opts.noSubject ? {} : { subject: () => "mailto:owner@example.org" }),
		ehloName: () => "neo-box.example.org",
		post,
		mail: async (config, message, options) => {
			if (mailFails.error) throw mailFails.error;
			mails.push({ config, ...message, options });
			return { refused: 0 };
		},
	});
	return {
		db,
		now,
		service,
		store,
		secrets,
		mails,
		pushes,
		mailFails,
		pushStatus,
	};
}

const smtp: SmtpInput = {
	host: "mail.example.org",
	port: 587,
	security: "starttls",
	user: "neo",
	from: "neo@example.org",
	to: ["owner@example.org"],
	password: "very-secret-pw",
};

const ua = createECDH("prime256v1");
ua.generateKeys();
const sub = (n: number) => ({
	endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
	p256dh: ua.getPublicKey().toString("base64url"),
	auth: Buffer.alloc(16, n).toString("base64url"),
	name: `Phone ${n}`,
});

const failed = (id: string): NotifyEvent => ({
	key: `backup.failed:${id}`,
	kind: "backup.failed",
	title: `The backup of ${id} failed`,
	body: "It did not finish.",
	href: `/backups/item/${id}`,
});

describe("settings and secrets", () => {
	test("the SMTP password is sealed and never in the view, the log or the store", async () => {
		const r = rig();
		const view = r.service.setSmtp(smtp);
		expect(view.smtp?.passwordSet).toBe(true);
		expect(JSON.stringify(view)).not.toContain("very-secret-pw");
		expect(JSON.stringify(r.store.smtp())).not.toContain("very-secret-pw");
		expect(r.secrets.get(SMTP_PASSWORD_SECRET)?.reveal()).toBe(
			"very-secret-pw",
		);
		await r.service.send(failed("a"));
		expect(JSON.stringify(r.service.log())).not.toContain("very-secret-pw");
		// the client gets it to use it
		expect(r.mails[0]?.config.password).toBe("very-secret-pw");
	});

	test("saving again without a password keeps the stored one; clearPassword removes it", () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const { password: _p, ...again } = smtp;
		expect(
			r.service.setSmtp({ ...again, to: ["other@example.org"] }).smtp
				?.passwordSet,
		).toBe(true);
		// another server (or port, security, user) never gets the stored password: it has to be typed again
		for (const moved of [
			{ host: "mail.evil.example" },
			{ port: 465 },
			{ security: "tls" as const },
			{ user: "someone-else" },
		])
			expect(() => r.service.setSmtp({ ...again, ...moved })).toThrow(
				/enter the password again/,
			);
		expect(r.secrets.has(SMTP_PASSWORD_SECRET)).toBe(true);
		expect(
			r.service.setSmtp({
				...again,
				host: "mail2.example.org",
				password: "new-pw",
			}).smtp?.host,
		).toBe("mail2.example.org");
		expect(r.secrets.get(SMTP_PASSWORD_SECRET)?.reveal()).toBe("new-pw");
		expect(r.store.smtp()?.user).toBe("neo");
		expect(() => r.service.setSmtp({ ...again, clearPassword: true })).toThrow(
			NeoError,
		);
		const view = r.service.setSmtp({ ...again, user: "", clearPassword: true });
		expect(view.smtp?.passwordSet).toBe(false);
		expect(r.secrets.has(SMTP_PASSWORD_SECRET)).toBe(false);
	});

	test("a user needs a password; without the data key nothing is stored", () => {
		const r = rig();
		const { password: _p, ...none } = smtp;
		expect(() => r.service.setSmtp(none)).toThrow(/password/);
		const noKey = rig({ key: false });
		expect(() => noKey.service.setSmtp(smtp)).toThrow(NeoError);
		expect(noKey.service.view().secretsAvailable).toBe(false);
	});

	test("the VAPID key is made once, sealed, and only its public half is returned", async () => {
		const r = rig();
		const a = await r.service.vapidPublicKey();
		const b = await r.service.vapidPublicKey();
		expect(a).toBe(b);
		expect(a).toHaveLength(87);
		const sealed = r.secrets.get(VAPID_SECRET)?.reveal() ?? "";
		const d = (JSON.parse(sealed) as { d: string }).d;
		expect(d.length).toBeGreaterThan(20);
		expect(JSON.stringify(r.service.view())).not.toContain(d);
		const again = rig();
		expect(
			await Promise.all([
				again.service.vapidPublicKey(),
				again.service.vapidPublicKey(),
			]),
		).toHaveLength(2);
	});
});

describe("devices", () => {
	test("subscribe refuses an endpoint off the allowlist and keys that are not P-256", () => {
		const r = rig();
		expect(() =>
			r.service.subscribe({ ...sub(1), endpoint: "https://evil.example/x" }),
		).toThrow(NeoError);
		expect(() =>
			r.service.subscribe({ ...sub(1), endpoint: "https://127.0.0.1/x" }),
		).toThrow(NeoError);
		expect(() =>
			r.service.subscribe({ ...sub(1), p256dh: "A".repeat(87) }),
		).toThrow(/keys/);
		expect(r.service.view().push.devices).toHaveLength(0);
	});

	test("subscribe, subscribe again (same device), rename, remove; the view never shows the endpoint", () => {
		const r = rig();
		const d = r.service.subscribe(sub(1));
		expect(d.service).toBe("fcm.googleapis.com");
		r.service.subscribe({ ...sub(1), name: "Renamed by browser" });
		expect(r.service.view().push.devices).toHaveLength(1);
		r.service.renameDevice(d.id, "Kitchen phone");
		expect(r.service.view().push.devices[0]?.name).toBe("Kitchen phone");
		expect(JSON.stringify(r.service.view())).not.toContain("device-1");
		r.service.unsubscribe({ endpoint: sub(1).endpoint });
		expect(r.service.view().push.devices).toHaveLength(0);
		expect(() => r.service.renameDevice("nope", "x")).toThrow(NeoError);
	});

	test("the view counts whom a push would reach now: not a device that was signed out", () => {
		const r = rig();
		for (const id of ["a", "b"])
			r.db
				.insert(loginDevice)
				.values({
					id,
					tokenHash: id,
					name: id,
					createdAt: r.now.t,
					approvedAt: r.now.t,
					approvedVia: "cli",
				})
				.run();
		r.service.subscribe(sub(1), "a");
		r.service.subscribe(sub(2), "b");
		expect(r.service.view().push.reachable).toBe(2);
		r.db
			.update(loginDevice)
			.set({ revokedAt: r.now.t })
			.where(eq(loginDevice.id, "a"))
			.run();
		expect(r.service.view().push.devices).toHaveLength(2);
		expect(r.service.view().push.reachable).toBe(1);
	});

	test("the view counts no reach where the push key cannot be opened", () => {
		const r = rig({ key: false });
		r.service.subscribe(sub(1));
		expect(r.service.view().push.reachable).toBe(0);
	});

	test("at most 20 devices", () => {
		const r = rig();
		for (let i = 1; i <= 20; i++) r.service.subscribe(sub(i));
		expect(() => r.service.subscribe(sub(21))).toThrow(/At most/);
		// a known device can still update itself
		expect(() => r.service.subscribe(sub(3))).not.toThrow();
	});
});

describe("send", () => {
	test("e-mail: subject, body with a link, one log row", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const out = await r.service.send(failed("photos"));
		expect(out).toEqual({ idle: false, delivered: 1, failed: 0, held: 0 });
		expect(r.mails[0]?.subject).toBe("[neod] The backup of photos failed");
		expect(r.mails[0]?.text).toContain(
			"Open in neod: https://neo.example/backups/item/photos",
		);
		expect(r.service.log()).toMatchObject([
			{ eventKey: "backup.failed:photos", channel: "email", result: "sent" },
		]);
	});

	test("e-mail: the server is greeted with this host's name, not localhost", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		await r.service.send(failed("photos"));
		expect(r.mails[0]?.options?.ehloName).toBe("neo-box.example.org");
	});

	test("push: one encrypted request per device, payload only in the encrypted body", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		r.service.subscribe(sub(2));
		const out = await r.service.send(failed("a"));
		expect(out.delivered).toBe(1);
		expect(r.pushes).toHaveLength(2);
		expect(r.pushes[0]?.body.toString("utf8")).not.toContain("failed");
		const rows = r.service.log();
		expect(
			rows.filter((x) => x.channel === "push" && x.result === "sent"),
		).toHaveLength(2);
	});

	test("only push: a heads-up goes to the devices and never to the mail, and the event's switch still counts", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.setSmtp(smtp);
		r.service.subscribe(sub(1));
		const heads: NotifyEvent = {
			key: "icloud.starting:icloud",
			kind: "icloud.starting",
			title: "iCloud backup starts in 1 minute",
			body: "Apple will ask you to confirm the sign-in. That request is from neod.",
			href: "/backups/item/icloud",
		};
		const out = await r.service.send(heads, { only: "push" });
		expect(out).toEqual({ idle: false, delivered: 1, failed: 0, held: 0 });
		expect(r.mails).toHaveLength(0);
		expect(r.pushes).toHaveLength(1);
		r.service.setEvent("icloud.starting", false);
		const off = await r.service.send(heads, { only: "push" });
		expect(off.idle).toBe(true);
		expect(r.pushes).toHaveLength(1);
	});

	test("a push that went out counts as sent even when noting it in the database fails", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		vi.spyOn(r.store, "log").mockImplementation(() => {
			throw new Error("SQLITE_BUSY");
		});
		const out = await r.service.send(failed("a"), { only: "push" });
		expect(out).toEqual({ idle: false, delivered: 1, failed: 0, held: 0 });
		expect(r.pushes).toHaveLength(1);
	});

	test("approval pushes have a budget of their own: 25 of them leave the backup alert alone, and past 60 they are not sent", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		const approval = (n: number): NotifyEvent => ({
			key: `claude.approval:term${n}`,
			kind: "claude.approval",
			title: "Session needs approval",
			body: "ls",
			href: "/terminal/x?view=chat",
		});
		for (let n = 0; n < 25; n += 1) {
			r.now.t += 1_000;
			expect(await r.service.send(approval(n), { only: "push" })).toMatchObject(
				{ delivered: 1, held: 0 },
			);
		}
		// the shared budget of 20 is untouched: a backup failure still goes out, and 20 of them do too
		for (let n = 0; n < 20; n += 1) {
			r.now.t += 1_000;
			expect(
				await r.service.send(failed(`b${n}`), { only: "push" }),
				`backup alert ${n}`,
			).toMatchObject({ delivered: 1, held: 0 });
		}
		// 35 more approvals reach 60; the next one is not sent, says so (never "waits") and the next backup alert is still held by
		// its own limit only
		for (let n = 25; n < 60; n += 1) {
			r.now.t += 1_000;
			await r.service.send(approval(n), { only: "push" });
		}
		r.now.t += 1_000;
		expect(await r.service.send(approval(60), { only: "push" })).toMatchObject({
			delivered: 0,
			held: 1,
		});
		const row = r.service
			.log()
			.find((x) => x.eventKey === "claude.approval:term60");
		expect(row?.result).toBe("rate-limited");
		expect(row?.error).toBe(
			"More than 60 messages in an hour; this one was not sent.",
		);
		// an hour later they go again
		r.now.t += HOUR;
		expect(await r.service.send(approval(61), { only: "push" })).toMatchObject({
			delivered: 1,
		});
	});

	test("a message about a download is off until it is switched on, and has a budget guests cannot use up for others", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		const download = (n: number): NotifyEvent => ({
			key: `drop.downloaded:link${n}`,
			kind: "drop.downloaded",
			title: "Downloaded from your link",
			body: "photo.jpg was downloaded.",
			href: "/drop/links",
		});
		expect(r.service.eventOn("drop.downloaded")).toBe(false);
		expect(r.service.eventOn("backup.failed")).toBe(true);
		expect((await r.service.send(download(0), { only: "push" })).idle).toBe(
			true,
		);
		// another switch does not turn it on
		r.service.setEvent("backup.never", false);
		expect(r.service.eventOn("drop.downloaded")).toBe(false);
		r.service.setEvent("drop.downloaded", true);
		for (let n = 0; n < 20; n += 1) {
			r.now.t += 1_000;
			expect(await r.service.send(download(n), { only: "push" })).toMatchObject(
				{ delivered: 1, held: 0 },
			);
		}
		r.now.t += 1_000;
		expect(await r.service.send(download(20), { only: "push" })).toMatchObject({
			delivered: 0,
			held: 1,
		});
		expect(await r.service.send(failed("c1"), { only: "push" })).toMatchObject({
			delivered: 1,
			held: 0,
		});
	});

	test("waiting, finished and failed pushes have a Claude budget of their own: 20 of them leave the backup alert alone, the 21st is not sent, and never later", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		const claude = (n: number): NotifyEvent => ({
			key: `claude.finished:term${n}`,
			kind: "claude.finished",
			title: "Claude Code finished",
			body: "done",
			href: "/terminal/x?view=chat",
		});
		for (let n = 0; n < 20; n += 1) {
			r.now.t += 1_000;
			expect(await r.service.send(claude(n), { only: "push" })).toMatchObject({
				delivered: 1,
				held: 0,
			});
		}
		// the shared budget is untouched, and so is the approval budget
		for (let n = 0; n < 20; n += 1) {
			r.now.t += 1_000;
			expect(
				await r.service.send(failed(`c${n}`), { only: "push" }),
				`backup alert ${n}`,
			).toMatchObject({ delivered: 1, held: 0 });
		}
		r.now.t += 1_000;
		expect(await r.service.send(claude(20), { only: "push" })).toMatchObject({
			delivered: 0,
			held: 1,
		});
		const row = r.service
			.log()
			.find((x) => x.eventKey === "claude.finished:term20");
		expect(row?.result).toBe("rate-limited");
		expect(row?.error).toBe(
			"More than 20 messages in an hour; this one was not sent.",
		);
		// an hour later they go again
		r.now.t += HOUR;
		expect(await r.service.send(claude(21), { only: "push" })).toMatchObject({
			delivered: 1,
		});
	});

	test("a heads-up held back by the hourly limit says it was not sent, each time; other messages still say they wait", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		const heads: NotifyEvent = {
			key: "icloud.starting:icloud",
			kind: "icloud.starting",
			title: "t",
			body: "b",
			href: "/backups/item/icloud",
		};
		for (let n = 0; n < 20; n += 1)
			r.store.log({
				eventKey: `x${n}`,
				channel: "push",
				at: r.now.t,
				result: "sent",
				error: null,
			});
		expect(await r.service.send(heads, { only: "push" })).toMatchObject({
			held: 1,
			delivered: 0,
		});
		await r.service.send(heads, { only: "push" });
		await r.service.send(failed("a"), { only: "push" });
		const held = r.service
			.log()
			.filter((row) => row.result === "rate-limited")
			.map((row) => `${row.eventKey}: ${row.error}`);
		expect(held.filter((row) => row.startsWith("icloud.starting"))).toEqual([
			"icloud.starting:icloud: More than 20 messages in an hour; this one was not sent.",
			"icloud.starting:icloud: More than 20 messages in an hour; this one was not sent.",
		]);
		expect(held.find((row) => row.startsWith("backup.failed"))).toContain(
			"this one waits",
		);
	});

	test("only push without a device is idle: nobody could be told", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const out = await r.service.send(failed("a"), { only: "push" });
		expect(out).toEqual({ idle: true, delivered: 0, failed: 0, held: 0 });
		expect(r.mails).toHaveLength(0);
	});

	test("a failing channel is logged with a fixed sentence and does not stop the other", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		r.mailFails.error = new SmtpError(
			"auth",
			"The server did not accept the login (535)",
			535,
		);
		const out = await r.service.send(failed("a"));
		expect(out).toMatchObject({ delivered: 1, failed: 1 });
		const mailRow = r.service.log().find((x) => x.channel === "email");
		expect(mailRow).toMatchObject({
			result: "failed",
			error: "The server did not accept the login (535)",
		});
		// an unexpected error never leaks its text
		r.mailFails.error = new Error("boom with very-secret-pw inside");
		await r.service.send(failed("b"));
		expect(JSON.stringify(r.service.log())).not.toContain("very-secret-pw");
	});

	test("without a subject, the push names DEFAULT_VAPID_SUBJECT", async () => {
		const r = rig({ noSubject: true });
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		await r.service.send(failed("a"));
		const token =
			/^vapid t=([^,]+)/.exec(r.pushes[0]?.headers.Authorization ?? "")?.[1] ??
			"";
		expect(decodeJwt(token).sub).toBe(DEFAULT_VAPID_SUBJECT);
	});

	test("a 410 removes the device and logs it; a 500 keeps it and records the error", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		r.pushStatus.code = 500;
		await r.service.send(failed("a"));
		expect(r.service.view().push.devices[0]?.lastError).toBe(
			"The push service answered 500.",
		);
		r.pushStatus.code = 410;
		await r.service.send(failed("b"));
		expect(r.service.view().push.devices).toHaveLength(0);
		expect(r.service.log().some((x) => x.result === "removed")).toBe(true);
	});

	test("a switched-off event sends nothing", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		r.service.setEvent("backup.failed", false);
		const out = await r.service.send(failed("a"));
		expect(out.idle).toBe(true);
		expect(r.mails).toHaveLength(0);
		expect(r.service.view().events["backup.overdue"]).toBe(true);
	});

	test("a click target that is not a path of this panel falls back to /", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		await r.service.send({ ...failed("a"), href: "https://evil.example/" });
		expect(r.mails[0]?.text).toContain("Open in neod: https://neo.example/");
		expect(r.mails[0]?.text).not.toContain("evil");
	});

	test("at most 20 messages per channel and hour; the 21st is held back and logged once", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		for (let i = 0; i < 20; i++) {
			r.now.t += 1000;
			expect((await r.service.send(failed(`i${i}`))).delivered).toBe(1);
		}
		r.now.t += 1000;
		const held = await r.service.send(failed("late"));
		expect(held).toMatchObject({ delivered: 0, held: 1 });
		await r.service.send(failed("late"));
		expect(r.mails).toHaveLength(20);
		expect(
			r.service.log().filter((x) => x.result === "rate-limited"),
		).toHaveLength(1);
		// the hour passes
		r.now.t += HOUR;
		expect((await r.service.send(failed("late"))).delivered).toBe(1);
	});

	test("the tests of a channel are not counted against the limit", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		for (let i = 0; i < 25; i++) {
			r.now.t += 1000;
			expect((await r.service.testEmail()).ok).toBe(true);
		}
		r.now.t += 1000;
		expect((await r.service.send(failed("a"))).delivered).toBe(1);
	});
});

describe("testEmail and testPush", () => {
	test("say what happened in fixed sentences", async () => {
		const r = rig();
		expect((await r.service.testEmail()).ok).toBe(false);
		r.service.setSmtp(smtp);
		expect(await r.service.testEmail()).toMatchObject({ ok: true });
		r.mailFails.error = new SmtpError(
			"timeout",
			"The server did not answer in time.",
		);
		expect(await r.service.testEmail()).toEqual({
			ok: false,
			message: "The server did not answer in time.",
		});
		expect((await r.service.testPush()).ok).toBe(false);
		await r.service.vapidPublicKey();
		const d = r.service.subscribe(sub(1));
		expect(await r.service.testPush(d.id)).toMatchObject({ ok: true });
		expect(r.service.log().every((x) => x.eventKey === "test")).toBe(true);
	});
});

describe("reconcile", () => {
	test("one message when a condition begins, none while it lasts, a reminder after 24 hours, a new one after it ended", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const a = failed("a");
		await r.service.reconcile([a]);
		expect(r.mails).toHaveLength(1);
		r.now.t += 5 * 60_000;
		await r.service.reconcile([a]);
		r.now.t += 6 * HOUR;
		await r.service.reconcile([a]);
		expect(r.mails).toHaveLength(1);
		r.now.t += 18 * HOUR;
		await r.service.reconcile([a]);
		expect(r.mails).toHaveLength(2);
		expect(r.mails[1]?.subject).toBe("[neod] Reminder: The backup of a failed");
		// ended, then failing again: new
		await r.service.reconcile([]);
		await r.service.reconcile([a]);
		expect(r.mails).toHaveLength(3);
		expect(r.mails[2]?.subject).toBe("[neod] The backup of a failed");
	});

	test("each watcher ends only its own conditions", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const disk: NotifyEvent = {
			key: "disk.missing:disk1",
			kind: "disk.missing",
			title: "The disk Films is missing",
			body: "Nothing is written elsewhere.",
			href: "/disk/drives",
		};
		await r.service.reconcile([failed("a")], { prefix: "backup." });
		await r.service.reconcile([disk], { prefix: "disk." });
		await r.service.reconcile([failed("a")], { prefix: "backup." });
		await r.service.reconcile([disk], { prefix: "disk." });
		expect(r.mails).toHaveLength(2);
		await r.service.reconcile([], { prefix: "disk." });
		await r.service.reconcile([failed("a")], { prefix: "backup." });
		expect(r.mails).toHaveLength(2);
	});

	test("an event for e-mail alone sends no push, and may remind later than a day", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		const wear: NotifyEvent = {
			key: "disk.wear:a",
			kind: "disk.wear",
			title: "A drive shows wear",
			body: "Check it.",
			href: "/disk/drives",
			only: "email",
			remindMs: 7 * 24 * HOUR,
		};
		await r.service.reconcile([wear]);
		expect(r.mails).toHaveLength(1);
		expect(r.service.log().map((x) => x.channel)).toEqual(["email"]);
		r.now.t += 25 * HOUR;
		await r.service.reconcile([wear]);
		expect(r.mails).toHaveLength(1);
		r.now.t += 6 * 24 * HOUR;
		await r.service.reconcile([wear]);
		expect(r.mails).toHaveLength(2);
	});

	test("each condition has its own message", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		await r.service.reconcile([failed("a"), failed("b")]);
		await r.service.reconcile([failed("a"), failed("b")]);
		expect(r.mails).toHaveLength(2);
	});

	test("with no channel set up the condition is noted, so setting e-mail up later does not announce old news", async () => {
		const r = rig();
		await r.service.reconcile([failed("a")]);
		r.service.setSmtp(smtp);
		await r.service.reconcile([failed("a")]);
		expect(r.mails).toHaveLength(0);
		expect(r.store.states().get("backup.failed:a")?.lastSentAt).not.toBeNull();
	});

	test("a message nobody got is tried again after 15 minutes, three times at most, then waits for the reminder", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		r.mailFails.error = new SmtpError(
			"connect",
			"The server could not be reached.",
		);
		const a = failed("a");
		await r.service.reconcile([a]);
		await r.service.reconcile([a]);
		r.now.t += 14 * 60_000;
		await r.service.reconcile([a]);
		expect(r.service.log()).toHaveLength(1);
		r.now.t += 2 * 60_000;
		await r.service.reconcile([a]);
		expect(r.service.log()).toHaveLength(2);
		r.now.t += 16 * 60_000;
		await r.service.reconcile([a]);
		r.now.t += 16 * 60_000;
		await r.service.reconcile([a]);
		expect(r.service.log()).toHaveLength(4);
		r.now.t += 16 * 60_000;
		await r.service.reconcile([a]);
		expect(r.service.log()).toHaveLength(4);
		// the server is back; the reminder comes after 24 hours
		r.mailFails.error = null;
		r.now.t += 24 * HOUR;
		await r.service.reconcile([a]);
		expect(r.mails).toHaveLength(1);
	});

	test("a flapping job: failed, ok, failed, ok ... is one message per failure, never more than 20 per hour", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const a = failed("a");
		for (let i = 0; i < 28; i++) {
			r.now.t += 60_000;
			await r.service.reconcile([a]);
			r.now.t += 60_000;
			await r.service.reconcile([]);
		}
		expect(r.mails).toHaveLength(20);
		expect(
			r.service.log().filter((x) => x.result === "rate-limited").length,
		).toBeLessThanOrEqual(1);
	});

	test("held-back messages go out once the hour allows it", async () => {
		const r = rig();
		r.service.setSmtp(smtp);
		const many = Array.from({ length: 22 }, (_, i) => failed(`m${i}`));
		await r.service.reconcile(many);
		expect(r.mails).toHaveLength(20);
		r.now.t += HOUR + 1000;
		await r.service.reconcile(many);
		expect(r.mails).toHaveLength(22);
	});
});

describe("the reminders of Notes", () => {
	test("have a count of their own, are never held back here and take nothing from backups", async () => {
		const r = rig();
		await r.service.vapidPublicKey();
		r.service.subscribe(sub(1));
		const reminder = (n: number): NotifyEvent => ({
			key: `notes.reminder:d:e${n}`,
			kind: "notes.reminder",
			title: "Call",
			body: "Due now · To-dos",
			href: "/notes/d?entry=e",
		});
		for (let n = 0; n < 40; n++)
			expect((await r.service.send(reminder(n), { only: "push" })).held).toBe(
				0,
			);
		expect(r.service.notesSentSince(r.now.t - HOUR)).toBe(40);
		expect(r.service.notesSentSince(r.now.t + 1)).toBe(0);
		expect((await r.service.send(failed("a"))).delivered).toBe(1);
	});
});
