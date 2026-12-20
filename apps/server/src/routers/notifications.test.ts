import { createECDH, randomBytes } from "node:crypto";
import type { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createTokenService } from "../api-tokens/service.js";
import { tokenContext } from "../api-tokens/session.js";
import { createAuth, type Session } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { NotifyService } from "../notify/service.js";
import { NotifyStore } from "../notify/store.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

let db: ReturnType<typeof openDb>;
let ctx: Context;
let session: Session;
let sent: { text: string; password: string | undefined }[];

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	session = login.session;
	sent = [];
	const clock = () => T0;
	const notify = new NotifyService({
		store: new NotifyStore(db, clock),
		secrets: new SecretStore(db, randomBytes(32), clock),
		clock,
		mail: async (config, message) => {
			sent.push({ text: message.text, password: config.password });
			return { refused: 0 };
		},
		post: async () => ({ status: 201 }),
	});
	const csrf = createCsrf(db, T0);
	ctx = {
		deps: { db, auth, clock, config: { features: ["home"] } },
		csrf,
		services: { notify },
		session,
		ip: "10.0.0.5",
		network: "lan",
		peer: "127.0.0.1",
		csrfHeader: csrf.token(session.id),
	} as unknown as Context;
});
afterEach(() => db.$client.close());

const caller = (context: Context = ctx) => appRouter.createCaller(context);
const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};

const smtp = {
	host: "mail.example.org",
	port: 587,
	security: "starttls" as const,
	user: "neo",
	from: "neo@example.org",
	to: ["owner@example.org"],
	password: "router-secret-pw",
};
const ua = createECDH("prime256v1");
ua.generateKeys();
const sub = {
	endpoint: "https://fcm.googleapis.com/fcm/send/abc",
	p256dh: ua.getPublicKey().toString("base64url"),
	auth: Buffer.alloc(16, 3).toString("base64url"),
	name: "Phone",
};

describe("notifications router", () => {
	test("e-mail: set, get, test; nothing returns the password", async () => {
		const set = await caller().notifications.setSmtp(smtp);
		expect(set.smtp?.passwordSet).toBe(true);
		const got = await caller().notifications.get();
		expect(JSON.stringify(got)).not.toContain("router-secret-pw");
		expect(await caller().notifications.testEmail()).toMatchObject({
			ok: true,
		});
		expect(sent[0]?.password).toBe("router-secret-pw");
		expect(JSON.stringify(await caller().notifications.log())).not.toContain(
			"router-secret-pw",
		);
		const rows = db.select().from(audit).all();
		expect(JSON.stringify(rows)).not.toContain("router-secret-pw");
		expect(rows.some((r) => r.action === "notifications.smtp.set")).toBe(true);
	});

	test("an address with a line break and a seventh recipient are refused at the door", async () => {
		const bad = await errorOf(() =>
			caller().notifications.setSmtp({
				...smtp,
				to: ["a@example.org\r\nBcc: x@y.z"],
			}),
		);
		expect(bad.code).toBe("BAD_REQUEST");
		const many = await errorOf(() =>
			caller().notifications.setSmtp({
				...smtp,
				to: Array.from({ length: 6 }, (_, i) => `a${i}@example.org`),
			}),
		);
		expect(many.code).toBe("BAD_REQUEST");
	});

	test("push: public key, subscribe, rename, test, unsubscribe; an endpoint off the allowlist is refused", async () => {
		const { key } = await caller().notifications.vapidPublicKey();
		expect(key).toHaveLength(87);
		const device = await caller().notifications.subscribe(sub);
		expect(device.service).toBe("fcm.googleapis.com");
		expect(
			(
				await caller().notifications.renameDevice({
					id: device.id,
					name: "Mine",
				})
			).name,
		).toBe("Mine");
		expect(
			await caller().notifications.testPush({ id: device.id }),
		).toMatchObject({
			ok: true,
		});
		expect(await caller().notifications.testPush()).toMatchObject({ ok: true });
		const bad = await errorOf(() =>
			caller().notifications.subscribe({
				...sub,
				endpoint: "https://evil.example/x",
			}),
		);
		expect(bad.code).toBe("BAD_REQUEST");
		const http = await errorOf(() =>
			caller().notifications.subscribe({
				...sub,
				endpoint: "http://fcm.googleapis.com/x",
			}),
		);
		expect(http.code).toBe("BAD_REQUEST");
		await caller().notifications.unsubscribe({ endpoint: sub.endpoint });
		expect((await caller().notifications.get()).push.devices).toEqual([]);
	});

	test("event switches", async () => {
		const view = await caller().notifications.events.set({
			event: "backup.never",
			enabled: false,
		});
		expect(view.events["backup.never"]).toBe(false);
		expect(view.events["backup.failed"]).toBe(true);
	});

	test("an API token and an Assistant run cannot reach it; without a session nothing works", async () => {
		const tokens = createTokenService(db, () => T0);
		const made = tokens.create({
			name: "laptop",
			ceiling: "always",
			allowShell: true,
			lifetime: "90d",
		});
		const token = tokenContext(
			{ ...ctx, services: { ...ctx.services, apiTokens: tokens } },
			{ id: made.id, name: "laptop" },
		);
		for (const run of [
			() => caller(token).notifications.get(),
			() => caller(token).notifications.setSmtp(smtp),
			() => caller(token).notifications.vapidPublicKey(),
		])
			expect((await errorOf(run)).code).toBe("FORBIDDEN");
		const assistant = {
			...ctx,
			assistant: { chatId: "c1" },
		} as unknown as Context;
		expect(
			(await errorOf(() => caller(assistant).notifications.setSmtp(smtp))).code,
		).toBe("FORBIDDEN");
		const anon = { ...ctx, session: undefined } as unknown as Context;
		expect((await errorOf(() => caller(anon).notifications.get())).code).toBe(
			"UNAUTHORIZED",
		);
	});
});
