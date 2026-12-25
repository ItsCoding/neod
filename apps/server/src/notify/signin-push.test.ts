import {
	createDecipheriv,
	createECDH,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import { createHost } from "@neo/host";
import { NOT_APPROVED_BROWSER, PRESET, type SmtpInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { sessionOn } from "../../test/signin.js";
import { writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "../routers/index.js";
import { SecretStore } from "../secrets/store.js";
import { NotifyService } from "./service.js";
import { NotifyStore } from "./store.js";
import type { PushPost } from "./webpush.js";

// Push messages about a waiting browser: to approved devices only, five an hour, never the code. And the tie between a push
// subscription and the device that turned it on.

const T0 = Date.UTC(2026, 11, 25, 14, 32, 0);
const HOUR = 3_600_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** The browser's side of a subscription: its keys, and how it reads what it is sent. */
function subscriber(n: number) {
	const ua = createECDH("prime256v1");
	ua.generateKeys();
	const secret = Buffer.alloc(16, n);
	const derive = (ikm: Buffer, salt: Buffer, info: Buffer, size: number) =>
		Buffer.from(hkdfSync("sha256", ikm, salt, info, size));
	return {
		keys: {
			endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
			p256dh: ua.getPublicKey().toString("base64url"),
			auth: secret.toString("base64url"),
		},
		read(body: Buffer): unknown {
			const salt = body.subarray(0, 16);
			const asPublic = body.subarray(21, 21 + body.readUInt8(20));
			const record = body.subarray(21 + asPublic.length);
			const ikm = derive(
				ua.computeSecret(asPublic),
				secret,
				Buffer.concat([
					Buffer.from("WebPush: info\0"),
					ua.getPublicKey(),
					asPublic,
				]),
				32,
			);
			const decipher = createDecipheriv(
				"aes-128-gcm",
				derive(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
				derive(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
			);
			decipher.setAuthTag(record.subarray(record.length - 16));
			const plain = Buffer.concat([
				decipher.update(record.subarray(0, record.length - 16)),
				decipher.final(),
			]);
			// the last record ends with the delimiter 2
			return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
		},
	};
}

const smtp: SmtpInput = {
	host: "mail.example.com",
	port: 587,
	security: "starttls",
	user: "",
	from: "neo@example.com",
	to: ["user@example.com"],
};

function rig() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => {
		db.$client.close();
	});
	const now = { t: T0 };
	const clock = () => now.t;
	const auth = createAuth(db, { now: clock });
	db.$client.exec(
		"insert into owner (id, password_hash, created_at) values ('owner', 'x', 1)",
	);
	const sent: {
		url: string;
		headers: Record<string, string>;
		body: Buffer;
	}[] = [];
	const mails: unknown[] = [];
	const post: PushPost = async (url, headers, body) => {
		sent.push({ url: url.href, headers, body });
		return { status: 201 };
	};
	const secrets = new SecretStore(db, randomBytes(32), clock);
	const notify = new NotifyService({
		store: new NotifyStore(db, clock),
		secrets,
		clock,
		post,
		mail: async (...args) => {
			mails.push(args);
			return { refused: 0 };
		},
	});
	/** An approved browser of the owner with its panel caller. */
	const browser = (network: "lan" | "tailscale" = "lan") => {
		const made = sessionOn(db, network, now.t);
		const session = auth.validate(made.cookie, network);
		if (!session) throw new Error("no session");
		const ctx = {
			session,
			ip: "192.168.1.20",
			network,
			deps: { db, auth, clock },
			services: { notify },
			csrf: { valid: () => true },
			csrfHeader: "token",
		} as unknown as Context;
		return {
			id: session.deviceId,
			ctx,
			call: appRouter.createCaller(ctx),
		};
	};
	/** A browser subscribes to push from an approved device. */
	const subscribed = async (n: number) => {
		const device = browser();
		const push = subscriber(n);
		// as the app does before it subscribes
		await notify.vapidPublicKey();
		await device.call.notifications.subscribe({
			...push.keys,
			name: `Phone ${n}`,
		});
		return { device, push };
	};
	/** A subscription from before subscriptions had a device. */
	const fromBefore = async (n: number) => {
		await notify.vapidPublicKey();
		const push = subscriber(n);
		notify.subscribe({ ...push.keys, name: `Phone ${n}` });
		return push;
	};
	const ask = (n = 1) =>
		auth.devices.startApproval({
			deviceName: "Chrome on Windows",
			network: "lan",
			ip: `192.168.1.${100 + n}`,
			via: "button",
			devices: true,
			method: "password",
		});
	const tell = async (id: string) => {
		const request = auth.devices.waiting().find((r) => r.id === id);
		if (!request) throw new Error("not waiting");
		await notify.browserWaiting(
			request,
			() => auth.devices.claimPush(id),
			"UTC",
		);
	};
	return {
		db,
		auth,
		now,
		notify,
		sent,
		mails,
		browser,
		subscribed,
		fromBefore,
		ask,
		tell,
	};
}

const urls = (sent: { url: string }[]) => sent.map((s) => s.url).sort();

describe("the message about a waiting browser", () => {
	test("goes to approved devices only, briefly and urgently, and says who waits, never the code", async () => {
		const t = rig();
		const mine = await t.subscribed(1);
		const gone = await t.subscribed(2);
		// revoked without its subscription going, as a restored database has it
		t.db.$client
			.prepare("update login_device set revoked_at = 1 where id = ?")
			.run(gone.device.id);
		await t.fromBefore(3);
		t.notify.setSmtp(smtp);
		const asked = t.ask();
		await t.tell(asked.id);

		expect(urls(t.sent)).toEqual([mine.push.keys.endpoint]);
		const [message] = t.sent;
		if (!message) throw new Error("nothing sent");
		expect(message.headers.TTL).toBe("300");
		expect(message.headers.Urgency).toBe("high");
		expect(mine.push.read(message.body)).toEqual({
			title: "A new browser is waiting",
			body: "Chrome on Windows, home network, 14:32. Tap to answer.",
			href: `/?approve=${asked.id}`,
			tag: `signin.browser:${asked.id}`,
		});
		expect(t.mails).toEqual([]);
		expect(
			JSON.stringify([mine.push.read(message.body), t.notify.log()]),
		).not.toContain(asked.code);
	});

	test("other messages still reach a subscription from before, not one of a revoked device", async () => {
		const t = rig();
		const mine = await t.subscribed(1);
		const gone = await t.subscribed(2);
		t.db.$client
			.prepare("update login_device set revoked_at = 1 where id = ?")
			.run(gone.device.id);
		const before = await t.fromBefore(3);
		await t.notify.send({
			key: "backup.failed:stack-1",
			kind: "backup.failed",
			title: "The backup failed",
			body: "It did not finish.",
			href: "/backups",
		});
		expect(urls(t.sent)).toEqual(
			[mine.push.keys.endpoint, before.keys.endpoint].sort(),
		);
		t.sent.length = 0;
		await t.notify.testPush();
		expect(t.sent).toHaveLength(2);
	});

	test("at most five an hour, counted apart from the other messages; later browsers still show", async () => {
		const t = rig();
		const mine = await t.subscribed(1);
		for (let n = 1; n <= 7; n += 1) {
			const asked = t.ask(n);
			await t.tell(asked.id);
			expect(t.auth.devices.waiting()).toHaveLength(1);
			t.auth.devices.refuse({
				id: asked.id,
				deviceId: mine.device.id,
				ip: "192.168.1.20",
			});
		}
		expect(t.sent).toHaveLength(5);
		const store = new NotifyStore(t.db, () => t.now.t);
		expect(store.attemptsSince("push", t.now.t - HOUR, "other")).toBe(0);
		expect(store.attemptsSince("push", t.now.t - HOUR)).toBe(5);
		t.now.t += HOUR + 1000;
		await t.tell(t.ask(8).id);
		expect(t.sent).toHaveLength(6);
	});

	test("with nobody to tell, the hour's five are not used up", async () => {
		const t = rig();
		const asked = t.ask();
		await t.tell(asked.id);
		expect(t.auth.devices.claimPush(asked.id)).toBe(true);
	});

	test("the server sends it as soon as a browser starts to wait where devices are offered", async () => {
		const t = rig();
		const app = await createApp({
			db: t.db,
			auth: t.auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => t.now.t,
			config: {
				origins: ["https://neo.test"],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
			services: { notify: t.notify },
		});
		cleanup.push(() => app.close());
		const mine = await t.subscribed(1);
		t.auth.devices.startApproval({
			deviceName: "Browser",
			network: "tailscale",
			ip: "100.64.0.9",
			via: "cli",
			method: "password",
		});
		const asked = t.ask();
		await vi.waitFor(() => expect(t.sent).toHaveLength(1));
		const [message] = t.sent;
		if (!message) throw new Error("nothing sent");
		expect(mine.push.read(message.body)).toMatchObject({
			tag: `signin.browser:${asked.id}`,
		});
	});
});

describe("a subscription and its device", () => {
	const rowOf = (t: ReturnType<typeof rig>, endpoint: string) =>
		t.db.$client
			.prepare("select device_id from push_subscription where endpoint = ?")
			.get(endpoint) as { device_id: string | null } | undefined;

	test("belongs to the device that turned it on, and goes when that device is revoked", async () => {
		const t = rig();
		const mine = await t.subscribed(1);
		const other = await t.subscribed(2);
		expect(rowOf(t, mine.push.keys.endpoint)?.device_id).toBe(mine.device.id);
		t.auth.devices.revoke(mine.device.id);
		expect(rowOf(t, mine.push.keys.endpoint)).toBeUndefined();
		expect(rowOf(t, other.push.keys.endpoint)).toBeDefined();
	});

	test("one from before gets the message once the browser claims it, also from view only Tailscale", async () => {
		const t = rig();
		const policy = structuredClone(PRESET);
		policy.levels.settings.tailscale = "view";
		writePolicy(t.db, policy, "owner", T0);
		const before = await t.fromBefore(1);
		await t.tell(t.ask(1).id);
		expect(t.sent).toEqual([]);
		const phone = t.browser("tailscale");
		expect(await phone.call.notifications.claim(before.keys)).toEqual({
			known: true,
		});
		await t.tell(t.ask(2).id);
		expect(urls(t.sent)).toEqual([before.keys.endpoint]);
	});

	test("a claim needs the subscription's own keys, and never makes a subscription", async () => {
		const t = rig();
		const before = await t.fromBefore(1);
		const phone = t.browser();
		const other = subscriber(2).keys;
		for (const keys of [
			other,
			{ ...before.keys, auth: other.auth },
			{ ...before.keys, p256dh: other.p256dh },
		])
			expect(await phone.call.notifications.claim(keys)).toEqual({
				known: false,
			});
		expect(rowOf(t, before.keys.endpoint)?.device_id).toBeNull();
		expect(rowOf(t, other.endpoint)).toBeUndefined();
	});

	test("is claimed by an approved browser only", async () => {
		const t = rig();
		const before = await t.fromBefore(1);
		const phone = t.browser();
		const call = (over: Record<string, unknown>) =>
			appRouter.createCaller({ ...phone.ctx, ...over } as Context);
		await expect(
			call({ assistant: { chatId: "c1" } }).notifications.claim(before.keys),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		t.auth.devices.revoke(phone.id);
		await expect(
			call({
				deps: {
					db: t.db,
					auth: { ...t.auth, isActive: () => true },
					clock: () => t.now.t,
				},
			}).notifications.claim(before.keys),
		).rejects.toThrow(NOT_APPROVED_BROWSER);
		expect(rowOf(t, before.keys.endpoint)?.device_id).toBeNull();
	});
});
