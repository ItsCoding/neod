import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DropEvent, NeoError, type RoomEvent } from "@neo/shared";
import type { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn as signInAs } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import { tokenContext } from "../api-tokens/session.js";
import { createAuth, type Session } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { audit } from "../db/schema.js";
import { DropAddresses } from "../drop/addresses.js";
import { DropLinks } from "../drop/links.js";
import { DropRooms } from "../drop/rooms.js";
import { type DropHarness, makeDrop, pieces } from "../drop/test-support.js";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { SecretStore } from "../secrets/store.js";
import { readDropSettings, writeDropSettings } from "../settings/drop.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

let h: DropHarness;
let auth: ReturnType<typeof createAuth>;
let tokens: TokenService;
let base: Context;
let clock: { now: number };
let rooms: DropRooms;

async function signIn(agent: string): Promise<Context> {
	const login = await signInAs(auth, PASSWORD, "10.0.0.5", agent, false);
	if (!("session" in login)) throw new Error("expected a session");
	const session: Session = login.session;
	return {
		...base,
		session,
		userAgent: agent,
		csrfHeader: base.csrf.token(session.id),
	} as Context;
}

beforeEach(async () => {
	h = makeDrop();
	h.now.value = T0;
	clock = { now: T0 };
	auth = createAuth(h.db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(h.db, T0), PASSWORD);
	tokens = createTokenService(h.db, () => clock.now);
	// The harness's own rooms follow its own clock and settings; these follow the router's (and listen alone).
	h.rooms.stop();
	rooms = new DropRooms({
		db: h.db,
		items: h.items,
		uploads: h.uploads,
		events: h.events,
		settings: () => readDropSettings(h.db),
		clock: () => clock.now,
	});
	// The devices of the harness follow the real sessions.
	(
		h.devices as unknown as { deps: { isActive: (id: string) => boolean } }
	).deps.isActive = (id) => auth.isActive(id);
	const csrf = createCsrf(h.db, T0);
	base = {
		deps: {
			db: h.db,
			auth,
			clock: () => clock.now,
			config: { features: ["home"] },
		},
		csrf,
		services: {
			apiTokens: tokens,
			drop: {
				events: h.events,
				storage: h.storage,
				uploads: h.uploads,
				items: h.items,
				devices: h.devices,
				rooms,
				links: new DropLinks({
					db: h.db,
					items: h.items,
					uploads: h.uploads,
					settings: () => readDropSettings(h.db),
					clock: () => clock.now,
				}),
			},
		},
		ip: "10.0.0.5",
		network: "lan",
		peer: "127.0.0.1",
	} as unknown as Context;
});
afterEach(() => h.cleanup());

const call = (ctx: Context) => appRouter.createCaller(ctx);
const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};

describe("drop router", () => {
	test("needs a session", async () => {
		const out = { ...base, session: null } as Context;
		expect(
			(await errorOf(() => call(out).drop.items.list({ limit: 10 }))).code,
		).toBe("UNAUTHORIZED");
		expect((await errorOf(() => call(out).drop.me())).code).toBe(
			"UNAUTHORIZED",
		);
	});

	test("an API token session is refused by every procedure", async () => {
		const made = tokens.create({
			name: "claude",
			ceiling: "always",
			allowShell: false,
			lifetime: "90d",
		});
		// the owner is signed in somewhere (a token call needs that), so the refusal is the panel-only rule
		await signIn(MAC);
		const ctx = tokenContext(base, { id: made.id, name: "claude" });
		const refused = async (run: () => Promise<unknown>) => {
			const error = await errorOf(run);
			expect(error.code).toBe("FORBIDDEN");
			expect(error.message).toMatch(/panel/);
		};
		const c = call(ctx);
		await refused(() => c.drop.me());
		await refused(() => c.drop.items.list({ limit: 10 }));
		await refused(() => c.drop.items.addText({ text: "x" }));
		await refused(() => c.drop.items.keep({ id: "x" }));
		await refused(() => c.drop.items.remove({ id: "x" }));
		await refused(() => c.drop.items.handouts({ id: "x" }));
		await refused(() => c.drop.devices.list());
		await refused(() => c.drop.devices.rename({ id: "x", name: "y" }));
		await refused(() => c.drop.sendTo({ deviceId: "x", itemId: "y" }));
		await refused(() => c.drop.arrived({ itemId: "y" }));
		await refused(() => c.drop.settings.get());
		await refused(() => c.drop.usage());
		await refused(() => c.drop.watch());
		await refused(() => c.drop.links.list());
		await refused(() => c.drop.links.create({ kind: "upload", title: "x" }));
		await refused(() => c.drop.links.revoke({ id: "x" }));
		await refused(() => c.drop.links.address({ id: "x" }));
		await refused(() => c.drop.links.bundle({ itemIds: ["x", "y"] }));
		await refused(() => c.drop.links.ahead({ uploadId: "x" }));
		await refused(() => c.drop.links.forget({ id: "x" }));
		await refused(() => c.drop.rooms.forget({ id: "x" }));
		await refused(() => c.drop.links.update({ id: "x", title: "y" }));
		await refused(() => c.drop.rooms.update({ id: "x", title: "y" }));
		await refused(() => c.drop.rooms.address({ id: "x" }));
		await refused(() => c.drop.links.freezeStatus({ jobId: "x" }));
		await refused(() => c.drop.links.shareFromFiles({ path: "/home/me/a" }));
		await refused(() => c.drop.publishing.status());
		await refused(() => c.drop.publishing.publish({ label: "drop" }));
		await refused(() => c.drop.publishing.unpublish());
		await refused(() => c.drop.rooms.list());
		await refused(() =>
			c.drop.rooms.create({ title: "x", directAllowed: false }),
		);
		await refused(() => c.drop.rooms.close({ id: "x" }));
		await refused(() => c.drop.rooms.post({ roomId: "x", text: "y" }));
		await refused(() =>
			c.drop.rooms.signal({ roomId: "x", to: "y", data: "z" }),
		);
		await refused(() =>
			c.drop.rooms.direct({ roomId: "x", to: "y", name: "n", size: 1 }),
		);
		await refused(() => c.drop.rooms.watch({ id: "x" }));
	});

	test("me makes the device of the session from its user agent", async () => {
		const ctx = await signIn(IPHONE);
		const device = await call(ctx).drop.me();
		expect(device.name).toBe("iPhone");
		expect((await call(ctx).drop.me()).id).toBe(device.id);
		expect(await call(ctx).drop.devices.list()).toHaveLength(1);
	});

	test("text items are added, listed, kept and removed, each with an audit row that never holds the text", async () => {
		const ctx = await signIn(MAC);
		const view = await call(ctx).drop.items.addText({ text: "my secret note" });
		expect(view).toMatchObject({
			kind: "text",
			text: "my secret note",
			origin: { by: "owner" },
		});
		expect((await call(ctx).drop.items.list({ limit: 10 })).items).toHaveLength(
			1,
		);
		expect(
			(await call(ctx).drop.items.list({ limit: 10, query: "secret" })).items,
		).toHaveLength(1);
		await call(ctx).drop.items.keep({ id: view.id });
		await call(ctx).drop.items.remove({ id: view.id });
		expect((await call(ctx).drop.items.list({ limit: 10 })).items).toEqual([]);
		const rows = h.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toEqual(
			expect.arrayContaining(["drop.text", "drop.keep", "drop.remove"]),
		);
		expect(JSON.stringify(rows)).not.toContain("secret");
	});

	test("an oversize text is refused", async () => {
		const ctx = await signIn(MAC);
		const error = await errorOf(() =>
			call(ctx).drop.items.addText({ text: "x".repeat(70_000) }),
		);
		expect(error.code).toBe("BAD_REQUEST");
	});

	test("a mutation without the CSRF token is refused", async () => {
		const ctx = { ...(await signIn(MAC)), csrfHeader: "wrong" } as Context;
		expect(
			(await errorOf(() => call(ctx).drop.items.addText({ text: "x" }))).code,
		).toBe("FORBIDDEN");
	});

	test("rename validates the name and sendTo audits", async () => {
		const mac = await signIn(MAC);
		const phone = await signIn(IPHONE);
		const macDevice = await call(mac).drop.me();
		const phoneDevice = await call(phone).drop.me();
		expect(
			(await call(mac).drop.devices.rename({ id: macDevice.id, name: "Desk" }))
				.name,
		).toBe("Desk");
		expect(
			(
				await errorOf(() =>
					call(mac).drop.devices.rename({ id: macDevice.id, name: "" }),
				)
			).code,
		).toBe("BAD_REQUEST");
		const item = await call(mac).drop.items.addText({ text: "hi" });
		await call(mac).drop.sendTo({ deviceId: phoneDevice.id, itemId: item.id });
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("drop.send");
	});

	describe("settings", () => {
		test("get gives the defaults and set stores a change with an audit row", async () => {
			const ctx = await signIn(MAC);
			expect((await call(ctx).drop.settings.get()).quotaBytes).toBe(
				50 * 1024 ** 3,
			);
			const next = {
				target: { kind: "local" as const },
				quotaBytes: 10 * 1024 ** 3,
				defaultCapBytes: 1_000_000_000,
				defaultExpiryDays: 14,
			};
			const stored = await call(ctx).drop.settings.set(next);
			expect(stored).toMatchObject({ ...next, publicHostname: null });
			expect(await call(ctx).drop.settings.get()).toEqual(stored);
			expect(
				h.db
					.select()
					.from(audit)
					.all()
					.map((r) => r.action),
			).toContain("drop.settings");
		});

		test("a data disk: it has to be there, and one that is not encrypted has to be accepted", async () => {
			const ctx = await signIn(MAC);
			const idOf = (slot: string) => slot.slice(4).repeat(32);
			const disks: Record<
				string,
				{ diskId: string; name: string; encrypted: boolean }
			> = {
				disk1: { diskId: idOf("disk1"), name: "Photos", encrypted: false },
				disk2: { diskId: idOf("disk2"), name: "Films", encrypted: true },
			};
			let away = false;
			const data = {
				about: (slot: string) => disks[slot] ?? null,
				ensureMounted: async (slot: string) => {
					if (away)
						throw new NeoError(
							"UNAVAILABLE",
							`The disk ${disks[slot]?.name} is not connected`,
						);
					return `/srv/disks/${slot}`;
				},
			};
			const with_ = {
				...ctx,
				services: { ...ctx.services, disk: { data } },
			} as unknown as Context;
			const choose = (disk: string, acceptPlain?: true) =>
				call(with_).drop.settings.set({
					target: {
						kind: "disk",
						disk: disk as "disk1",
						diskId: idOf(disk),
					},
					...(acceptPlain ? { acceptPlain } : {}),
				});
			await expect(choose("disk3", true)).rejects.toThrow(/does not exist/);
			await expect(choose("disk1")).rejects.toThrow(/Photos is not encrypted/);
			away = true;
			await expect(choose("disk1", true)).rejects.toThrow(/not connected/);
			expect((await call(with_).drop.settings.get()).target).toEqual({
				kind: "local",
			});
			away = false;
			const stored = await choose("disk1", true);
			expect(stored.target).toMatchObject({ kind: "disk", disk: "disk1" });
			expect(stored).not.toHaveProperty("acceptPlain");
			expect(h.db.select().from(audit).all().at(-1)).toMatchObject({
				action: "drop.settings",
				target: "disk disk1",
				detail: { plainAccepted: true },
			});
			await choose("disk2");
			// what lies on a disk keeps Drop there, until neod forgets that disk
			await call(ctx).drop.items.addText({ text: "on the disk" });
			const home = { target: { kind: "local" as const } };
			await expect(call(with_).drop.settings.set(home)).rejects.toThrow(
				/Delete the items in Drop first/,
			);
			// a page that shows the disk before, or a new disk at the place Drop was put on
			disks.disk2 = {
				diskId: "c".repeat(32),
				name: "New",
				encrypted: false,
			};
			await expect(choose("disk2", true)).rejects.toThrow(/does not exist/);
			const anew = {
				kind: "disk" as const,
				disk: "disk2" as const,
				diskId: "c".repeat(32),
			};
			await expect(
				call(with_).drop.settings.set({ target: anew }),
			).rejects.toThrow(/New is not encrypted/);
			expect(
				(
					await call(with_).drop.settings.set({
						target: anew,
						acceptPlain: true,
					})
				).target,
			).toEqual(anew);
			delete disks.disk2;
			expect((await call(with_).drop.settings.set(home)).target).toEqual(
				home.target,
			);
		});

		test("set changes what it is given and leaves the rest as it is stored, also with two at once", async () => {
			const ctx = await signIn(MAC);
			await Promise.all([
				call(ctx).drop.settings.set({ defaultExpiryDays: 3 }),
				call(ctx).drop.settings.set({ quotaBytes: 10 * 1024 ** 3 }),
			]);
			expect(await call(ctx).drop.settings.get()).toEqual({
				target: { kind: "local" },
				quotaBytes: 10 * 1024 ** 3,
				defaultCapBytes: 2_000_000_000,
				defaultExpiryDays: 3,
				publicHostname: null,
			});
		});

		test("set refuses values outside the limits", async () => {
			const ctx = await signIn(MAC);
			const ok = {
				target: { kind: "local" as const },
				quotaBytes: 2 * 1024 ** 3,
				defaultCapBytes: 1_000_000_000,
				defaultExpiryDays: 7,
			};
			for (const bad of [
				{ ...ok, quotaBytes: 1024 ** 3 - 1 },
				{ ...ok, defaultExpiryDays: 31 },
				{
					...ok,
					target: { kind: "nas" as const, share: "media", subdir: "../x" },
				},
			]) {
				expect(
					(await errorOf(() => call(ctx).drop.settings.set(bad))).code,
				).toBe("BAD_REQUEST");
			}
		});

		test("a NAS share that does not exist is refused, and so is a move while items exist", async () => {
			const ctx = await signIn(MAC);
			const nas = {
				target: { kind: "nas" as const, share: "media", subdir: "drop" },
				quotaBytes: 2 * 1024 ** 3,
				defaultCapBytes: 1_000_000_000,
				defaultExpiryDays: 7,
			};
			// Without a storage service there is no NAS at all.
			expect((await errorOf(() => call(ctx).drop.settings.set(nas))).code).toBe(
				"SERVICE_UNAVAILABLE",
			);
			const withStorage = {
				...ctx,
				services: {
					...ctx.services,
					storage: { list: async () => [{ spec: { name: "backup" } }] },
				},
			} as unknown as Context;
			expect(
				(await errorOf(() => call(withStorage).drop.settings.set(nas))).code,
			).toBe("BAD_REQUEST");
			const known = { ...nas, target: { ...nas.target, share: "backup" } };
			await call(ctx).drop.items.addText({ text: "in the old place" });
			const moved = await errorOf(() =>
				call(withStorage).drop.settings.set(known),
			);
			expect(moved.code).toBe("CONFLICT");
			expect((await call(ctx).drop.settings.get()).target).toEqual({
				kind: "local",
			});
		});
	});

	test("usage tells used, quota and that the local folder is not encrypted", async () => {
		const ctx = await signIn(MAC);
		await call(ctx).drop.items.addText({ text: "12345" });
		expect(await call(ctx).drop.usage()).toEqual({
			usedBytes: 5,
			quotaBytes: 50 * 1024 ** 3,
			target: "local",
			unknownFolders: 0,
			encrypted: false,
			encryptionNote: "not encrypted (state lock off)",
		});
	});

	test("the address of an open link or room is given again; the audit says which, never the address", async () => {
		const ctx = await signIn(MAC);
		writeDropSettings(
			h.db,
			{ ...readDropSettings(h.db), publicHostname: "drop.example.test" },
			T0,
		);
		const addresses = new DropAddresses(
			new SecretStore(h.db, Buffer.alloc(32, 3)),
		);
		const links = new DropLinks({
			db: h.db,
			items: h.items,
			uploads: h.uploads,
			settings: () => readDropSettings(h.db),
			clock: () => clock.now,
			addresses,
		});
		const withAddresses = {
			...ctx,
			services: { ...ctx.services, drop: { ...ctx.services.drop, links } },
		} as unknown as Context;
		const made = await call(withAddresses).drop.links.create({
			kind: "upload",
			title: "Trip",
		});
		expect(
			await call(withAddresses).drop.links.address({ id: made.link.id }),
		).toEqual({ url: made.url });
		const token = made.url.slice(made.url.lastIndexOf("/") + 1);
		const rows = h.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain("drop.link.address");
		expect(JSON.stringify(rows)).not.toContain(token);
		expect(
			JSON.stringify(await call(withAddresses).drop.links.list()),
		).not.toContain(token);
	});

	test("an address is given to the owner's own page only: not an Assistant run, a token, a plugin or a box", async () => {
		const owner = await signIn(MAC);
		const token = (kind: "mcp" | "memory-device") => {
			const made = tokens.create({
				name: kind,
				ceiling: "always",
				allowShell: false,
				lifetime: "90d",
				kind,
			});
			return tokenContext(base, { id: made.id, name: kind });
		};
		const callers = {
			// the owner's session with the Assistant's mark, as its tools call
			assistant: { ...owner, assistant: { chatId: "c1" } } as Context,
			token: token("mcp"),
			// a computer's plugin signs in with a token of its own kind
			plugin: token("memory-device"),
		};
		for (const [who, ctx] of Object.entries(callers)) {
			for (const run of [
				() => call(ctx).drop.links.address({ id: "x" }),
				() => call(ctx).drop.rooms.address({ id: "x" }),
			]) {
				expect((await errorOf(run)).code, who).toBe("FORBIDDEN");
			}
		}
		// a second box has no session at all here
		const box = { ...base, session: null } as Context;
		for (const run of [
			() => call(box).drop.links.address({ id: "x" }),
			() => call(box).drop.rooms.address({ id: "x" }),
		]) {
			expect((await errorOf(run)).code).toBe("UNAUTHORIZED");
		}
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.endsWith(".address")),
		).toEqual([]);
	});

	test("items are handed to others by the owner's own page only: not an Assistant run", async () => {
		const owner = await signIn(MAC);
		writeDropSettings(
			h.db,
			{ ...readDropSettings(h.db), publicHostname: "drop.example.test" },
			T0,
		);
		const assistant = {
			...owner,
			assistant: { chatId: "c1" },
		} as Context;
		for (const run of [
			() => call(assistant).drop.links.bundle({ itemIds: ["x", "y"] }),
			() => call(assistant).drop.links.ahead({ uploadId: "x" }),
			() =>
				call(assistant).drop.rooms.create({
					title: "Party",
					directAllowed: false,
					itemIds: ["x"],
				}),
		]) {
			expect((await errorOf(run)).code).toBe("FORBIDDEN");
		}
		// a link for two items, and a room with them, each audited with how many went out
		const one = await call(owner).drop.items.addText({ text: "one" });
		const two = await call(owner).drop.items.addText({ text: "two" });
		await call(owner).drop.rooms.create({
			title: "Party",
			directAllowed: false,
			itemIds: [one.id, two.id],
		});
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.find((r) => r.action === "drop.room.create")?.detail,
		).toMatchObject({ items: 2 });
	});

	test("a change of a link or room is audited by what changed, never the password", async () => {
		const ctx = await signIn(MAC);
		writeDropSettings(
			h.db,
			{ ...readDropSettings(h.db), publicHostname: "drop.example.test" },
			T0,
		);
		const link = await call(ctx).drop.links.create({
			kind: "upload",
			title: "Trip",
		});
		await call(ctx).drop.links.update({
			id: link.link.id,
			password: "another long password",
			expiresDays: 3,
		});
		const room = await call(ctx).drop.rooms.create({
			title: "Party",
			directAllowed: false,
		});
		await call(ctx).drop.rooms.update({ id: room.room.id, password: null });
		const rows = h.db.select().from(audit).all();
		expect(
			rows.find((r) => r.action === "drop.link.update")?.detail,
		).toMatchObject({ linkId: link.link.id, password: "set", expiresDays: 3 });
		expect(
			rows.find((r) => r.action === "drop.room.update")?.detail,
		).toMatchObject({ roomId: room.room.id, password: "removed" });
		expect(JSON.stringify(rows)).not.toContain("another long password");
	});

	describe("watch", () => {
		/** A subscription read in the background: what it yielded, what ended it, and a way to stop it. */
		async function open(ctx: Context) {
			const abort = new AbortController();
			const stream = await appRouter
				.createCaller(ctx, { signal: abort.signal })
				.drop.watch();
			const seen: DropEvent[] = [];
			let ended: TRPCError | undefined;
			const reading = (async () => {
				try {
					for await (const event of stream) seen.push(event);
				} catch (error) {
					ended = error as TRPCError;
				}
			})();
			// The generator body runs from the first step on; let it subscribe before anything happens.
			await tick();
			return {
				seen,
				ended: () => ended,
				stop: async () => {
					abort.abort();
					await reading;
				},
			};
		}
		const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
		/** The kinds of events seen, without the notices about devices (a first call makes one). */
		const types = (events: DropEvent[]) =>
			events.map((e) => e.type).filter((type) => type !== "devices");

		test("item events reach every session", async () => {
			const mac = await signIn(MAC);
			const phone = await signIn(IPHONE);
			const a = await open(mac);
			const b = await open(phone);
			const view = await call(mac).drop.items.addText({ text: "hello" });
			await call(mac).drop.items.remove({ id: view.id });
			await tick();
			for (const w of [a, b]) {
				expect(types(w.seen)).toEqual(["item.added", "item.removed"]);
				expect(w.seen.find((e) => e.type === "item.added")).toMatchObject({
					item: { id: view.id },
				});
				expect(w.seen.at(-1)).toEqual({ type: "item.removed", id: view.id });
			}
			await a.stop();
			await b.stop();
		});

		test("sendTo reaches only the target device's session", async () => {
			const mac = await signIn(MAC);
			const phone = await signIn(IPHONE);
			const laptop = await signIn(MAC);
			const macDevice = await call(mac).drop.me();
			const phoneDevice = await call(phone).drop.me();
			await call(laptop).drop.me();
			const watchers = {
				mac: await open(mac),
				phone: await open(phone),
				laptop: await open(laptop),
			};
			const item = await call(mac).drop.items.addText({
				text: "for the phone",
			});
			await call(mac).drop.sendTo({
				deviceId: phoneDevice.id,
				itemId: item.id,
			});
			await tick();
			const sent = (w: { seen: DropEvent[] }) =>
				w.seen.filter((e) => e.type === "sendTo");
			expect(sent(watchers.phone)).toEqual([
				{
					type: "sendTo",
					item: expect.objectContaining({ id: item.id }),
					from: { deviceId: macDevice.id, name: "Mac" },
				},
			]);
			expect(sent(watchers.mac)).toEqual([]);
			expect(sent(watchers.laptop)).toEqual([]);
			for (const w of Object.values(watchers)) await w.stop();
		});

		test("what waits for a device is handed over when it opens neod, until it says it got it", async () => {
			const mac = await signIn(MAC);
			const phone = await signIn(IPHONE);
			const macDevice = await call(mac).drop.me();
			const phoneDevice = await call(phone).drop.me();
			const item = await call(mac).drop.items.addText({ text: "later" });
			await call(mac).drop.sendTo({
				deviceId: phoneDevice.id,
				itemId: item.id,
			});
			const sent = (w: { seen: DropEvent[] }) =>
				w.seen.filter((e) => e.type === "sendTo");
			const first = await open(phone);
			expect(sent(first)).toEqual([
				{
					type: "sendTo",
					item: expect.objectContaining({ id: item.id }),
					from: { deviceId: macDevice.id, name: "Mac" },
				},
			]);
			await first.stop();

			const watching = await open(mac);
			await call(phone).drop.arrived({ itemId: item.id });
			await tick();
			// the sender's pages are told
			expect(
				watching.seen.filter((e) => e.type === "item.changed").at(-1),
			).toMatchObject({
				item: { id: item.id, sends: [{ arrivedAt: T0 }] },
			});
			const second = await open(phone);
			expect(sent(second)).toEqual([]);
			await watching.stop();
			await second.stop();
		});

		test("arrived does nothing for another device, and records one audit row for the real one", async () => {
			const mac = await signIn(MAC);
			const phone = await signIn(IPHONE);
			await call(mac).drop.me();
			const phoneDevice = await call(phone).drop.me();
			const item = await call(mac).drop.items.addText({ text: "one" });
			await call(mac).drop.sendTo({
				deviceId: phoneDevice.id,
				itemId: item.id,
			});
			const receipts = () =>
				h.db
					.select()
					.from(audit)
					.all()
					.filter((r) => r.action === "drop.arrived").length;
			await call(mac).drop.arrived({ itemId: item.id });
			expect(receipts()).toBe(0);
			await call(phone).drop.arrived({ itemId: item.id });
			await call(phone).drop.arrived({ itemId: item.id });
			expect(receipts()).toBe(1);
		});

		test("many changes of links at once reach a page as one", async () => {
			const page = await open(await signIn(MAC));
			for (let i = 0; i < 100; i++) h.events.emit("links");
			await tick();
			expect(
				page.seen.filter((e) => e.type === "links").length,
			).toBeLessThanOrEqual(2);
			await page.stop();
		});

		test("a device is open while one of its pages watches", async () => {
			const mac = await signIn(MAC);
			const phone = await signIn(IPHONE);
			await call(mac).drop.me();
			await call(phone).drop.me();
			const phoneOpen = async () =>
				(await call(mac).drop.devices.list()).find((d) => d.name === "iPhone")
					?.open;
			expect(await phoneOpen()).toBe(false);
			const page = await open(phone);
			expect(await phoneOpen()).toBe(true);
			await page.stop();
			expect(await phoneOpen()).toBe(false);
		});

		test("stops with UNAUTHENTICATED after the session is revoked", async () => {
			const mac = await signIn(MAC);
			const other = await signIn(IPHONE);
			const w = await open(mac);
			await call(other).drop.items.addText({ text: "one" });
			await tick();
			expect(types(w.seen)).toEqual(["item.added"]);
			auth.revoke(mac.session?.id ?? "");
			// The next change arrives; the session is checked before it is yielded.
			await call(other).drop.items.addText({ text: "two" });
			await tick();
			expect(types(w.seen)).toEqual(["item.added"]);
			expect(w.ended()?.message).toBe("Sign in first");
		});
	});
});

describe("links", () => {
	const HOST = "drop.example.test";
	const publish = () => {
		writeDropSettings(
			h.db,
			{ ...readDropSettings(h.db), publicHostname: HOST },
			clock.now,
		);
	};
	const upload = { kind: "upload" as const, title: "Photos from the trip" };
	const auditRows = () =>
		h.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action.startsWith("drop.link"));

	test("one link for several files is audited with how many, without the token", async () => {
		publish();
		const ctx = await signIn(MAC);
		const add = (name: string) =>
			h.uploads.ingest(
				"owner",
				"owner",
				{ by: "owner", deviceId: "dev1" },
				{ name, body: pieces(Buffer.from("data")), maxBytes: 1024 },
			);
		const a = await add("a.txt");
		const b = await add("b.txt");
		const started = await call(ctx).drop.links.bundle({
			itemIds: [a.id, b.id],
			expiresDays: 3,
		});
		if (started.state !== "done") throw new Error("not done at once");
		const token = started.created.url.slice(
			started.created.url.lastIndexOf("/") + 1,
		);
		expect(auditRows()).toEqual([
			expect.objectContaining({
				action: "drop.link.create",
				target: "download a.txt and 1 more",
				detail: expect.objectContaining({ items: 2, password: false }),
			}),
		]);
		expect(JSON.stringify(auditRows())).not.toContain(token);
	});

	test("removing a file ends its own link, and tells before which links copy it", async () => {
		publish();
		const ctx = await signIn(MAC);
		const add = (name: string) =>
			h.uploads.ingest(
				"owner",
				"owner",
				{ by: "owner", deviceId: "dev1" },
				{ name, body: pieces(Buffer.from("data")), maxBytes: 1024 },
			);
		const a = await add("a.txt");
		const b = await add("b.txt");
		const own = await call(ctx).drop.links.create({
			kind: "download",
			itemId: a.id,
		});
		const copy = await call(ctx).drop.links.bundle({ itemIds: [a.id, b.id] });
		if (copy.state !== "done") throw new Error("not done at once");
		expect(await call(ctx).drop.items.handouts({ id: a.id })).toEqual({
			copies: [{ id: copy.created.link.id, title: "a.txt and 1 more" }],
			links: [{ id: own.link.id, title: "a.txt" }],
			rooms: [],
		});
		await call(ctx).drop.items.remove({ id: a.id });
		const states = new Map(
			(await call(ctx).drop.links.list()).map((l) => [l.id, l.state]),
		);
		expect(states.get(own.link.id)).toBe("revoked");
		expect(states.get(copy.created.link.id)).toBe("active");
	});

	test("removes nothing when more hands the file out than the page showed", async () => {
		publish();
		const ctx = await signIn(MAC);
		const add = (name: string) =>
			h.uploads.ingest(
				"owner",
				"owner",
				{ by: "owner", deviceId: "dev1" },
				{ name, body: pieces(Buffer.from("data")), maxBytes: 1024 },
			);
		const a = await add("a.txt");
		const b = await add("b.txt");
		// the page asked when nothing handed it out; a link of both was made since
		const copy = await call(ctx).drop.links.bundle({ itemIds: [a.id, b.id] });
		if (copy.state !== "done") throw new Error("not done at once");
		const answer = await call(ctx).drop.items.remove({
			id: a.id,
			seen: [],
			takeBack: [],
		});
		expect(answer).toEqual({
			ok: false,
			handouts: {
				copies: [{ id: copy.created.link.id, title: "a.txt and 1 more" }],
				links: [],
				rooms: [],
			},
		});
		expect(h.items.get(a.id)).toBeDefined();

		// shown now, and ticked: the link goes with the file
		expect(
			await call(ctx).drop.items.remove({
				id: a.id,
				seen: [copy.created.link.id],
				takeBack: [copy.created.link.id],
			}),
		).toEqual({ ok: true });
		expect(h.items.get(a.id)).toBeUndefined();
		expect(await call(ctx).drop.links.list()).toMatchObject([
			{ id: copy.created.link.id, state: "revoked" },
		]);
		// each link that ended has its own line
		expect(auditRows().map((r) => r.action)).toEqual([
			"drop.link.create",
			"drop.link.revoke",
		]);
	});

	test("takes back only copies of the item that is removed", async () => {
		publish();
		const ctx = await signIn(MAC);
		const add = (name: string) =>
			h.uploads.ingest(
				"owner",
				"owner",
				{ by: "owner", deviceId: "dev1" },
				{ name, body: pieces(Buffer.from("data")), maxBytes: 1024 },
			);
		const a = await add("a.txt");
		const b = await add("b.txt");
		const other = await call(ctx).drop.links.create({
			kind: "download",
			itemId: b.id,
		});
		await call(ctx).drop.items.remove({
			id: a.id,
			seen: [],
			takeBack: [other.link.id],
		});
		expect(await call(ctx).drop.links.list()).toMatchObject([
			{ id: other.link.id, state: "active" },
		]);
	});

	test("create, list and revoke, each audited without the token or the password", async () => {
		publish();
		const ctx = await signIn(MAC);
		const created = await call(ctx).drop.links.create({
			...upload,
			password: PASSWORD,
			expiresDays: 3,
		});
		const token = created.url.slice(created.url.lastIndexOf("/") + 1);
		expect(created.url).toBe(`https://${HOST}/l/${token}`);
		expect(created.link).toMatchObject({ kind: "upload", hasPassword: true });
		const listed = await call(ctx).drop.links.list();
		expect(listed.map((l) => l.id)).toEqual([created.link.id]);
		const revoked = await call(ctx).drop.links.revoke({ id: created.link.id });
		expect(revoked.state).toBe("revoked");
		const rows = auditRows();
		expect(rows.map((r) => r.action)).toEqual([
			"drop.link.create",
			"drop.link.revoke",
		]);
		expect(rows[0]).toMatchObject({
			target: "upload Photos from the trip",
			detail: expect.objectContaining({
				linkId: created.link.id,
				password: true,
			}),
		});
		expect(JSON.stringify(rows)).not.toContain(token);
		expect(JSON.stringify(rows)).not.toContain(PASSWORD);
	});

	test("without a published hostname there is nothing to make a link for", async () => {
		const ctx = await signIn(MAC);
		const error = await errorOf(() => call(ctx).drop.links.create(upload));
		expect(error.code).toBe("CONFLICT");
		expect(error.message).toMatch(/Publish a Drop hostname first/);
	});

	test("the options are checked", async () => {
		publish();
		const ctx = await signIn(MAC);
		for (const bad of [
			{ ...upload, expiresDays: 0 },
			{ ...upload, expiresDays: 31 },
			{ ...upload, password: "short" },
			{ ...upload, capBytes: 0 },
			{ kind: "upload" as const, title: "" },
			{ ...upload, extra: true },
		]) {
			expect(
				(await errorOf(() => call(ctx).drop.links.create(bad as never))).code,
			).toBe("BAD_REQUEST");
		}
		expect(await call(ctx).drop.links.list()).toEqual([]);
	});

	test("a link to an item of the history", async () => {
		publish();
		const ctx = await signIn(MAC);
		const device = await call(ctx).drop.me();
		const item = await h.uploads.ingest(
			"owner",
			"owner",
			{ by: "owner", deviceId: device.id },
			{
				name: "notes.pdf",
				body: (async function* () {
					yield Buffer.from("pdf");
				})(),
				maxBytes: 100,
			},
		);
		const created = await call(ctx).drop.links.create({
			kind: "download",
			itemId: item.id,
		});
		expect(created.link).toMatchObject({
			itemId: item.id,
			itemName: "notes.pdf",
		});
		const error = await errorOf(() =>
			call(ctx).drop.links.create({ kind: "download", itemId: "missing" }),
		);
		expect(error.code).toBe("NOT_FOUND");
	});

	describe("shareFromFiles", () => {
		let filesRoot: string;
		beforeEach(() => {
			filesRoot = mkdtempSync(join(tmpdir(), "neo-drop-share-"));
			writeFileSync(join(filesRoot, "report.txt"), "the report");
			mkdirSync(join(filesRoot, "docs"));
			writeFileSync(join(filesRoot, "docs", "a.txt"), "aaa");
			symlinkSync(join(filesRoot, "report.txt"), join(filesRoot, "docs", "ln"));
		});
		afterEach(() => rmSync(filesRoot, { recursive: true, force: true }));

		const withFiles = async (features: string[]) => {
			const ctx = await signIn(MAC);
			const service = new FilesService({
				user: "tester",
				maxUploadBytes: 1024,
				executor: createLocalExecutor({ root: filesRoot, user: "tester" }),
			});
			return {
				...ctx,
				deps: { ...ctx.deps, config: { ...ctx.deps.config, features } },
				services: { ...ctx.services, files: service },
				policy: { transportMode: () => "interim" },
				refusal: createRefusalAudit(h.db, () => clock.now),
				forwardedProto: undefined,
			} as unknown as Context;
		};

		test("a file becomes a frozen copy and a link, and the audit row names the path, not the token", async () => {
			publish();
			const ctx = await withFiles(["home", "terminal"]);
			const result = await call(ctx).drop.links.shareFromFiles({
				path: "/report.txt",
				expiresDays: 2,
			});
			if (result.state !== "done") throw new Error("not done");
			expect(result.created.link).toMatchObject({
				kind: "download",
				itemName: "report.txt",
			});
			// not in the history
			expect((await call(ctx).drop.items.list({ limit: 10 })).items).toEqual(
				[],
			);
			const rows = auditRows();
			expect(rows.at(-1)).toMatchObject({
				action: "drop.link.create",
				detail: expect.objectContaining({ skipped: 0 }),
			});
			const token = result.created.url.slice(
				result.created.url.lastIndexOf("/") + 1,
			);
			expect(JSON.stringify(h.db.select().from(audit).all())).not.toContain(
				token,
			);
		});

		test("a folder is shared as its zip and says what was left out", async () => {
			publish();
			const ctx = await withFiles(["home", "terminal"]);
			const result = await call(ctx).drop.links.shareFromFiles({
				path: "/docs",
			});
			if (result.state !== "done") throw new Error("not done");
			expect(result.created.link.itemName).toBe("docs.zip");
			expect(result.skipped).toBe(1);
		});

		test("needs the terminal (the Files gate) and a published hostname", async () => {
			publish();
			const noTerminal = await withFiles(["home"]);
			expect(
				(
					await errorOf(() =>
						call(noTerminal).drop.links.shareFromFiles({
							path: "/report.txt",
						}),
					)
				).code,
			).toBe("SERVICE_UNAVAILABLE");
		});

		test("needs Files on this network, like a download of the same file", async () => {
			publish();
			const ctx = await withFiles(["home", "terminal"]);
			const files = (level: "hidden" | "view") => {
				const policy = readPolicy(h.db);
				policy.levels.files.lan = level;
				writePolicy(h.db, policy, "owner1", clock.now);
			};
			files("hidden");
			expect(
				(
					await errorOf(() =>
						call(ctx).drop.links.shareFromFiles({ path: "/report.txt" }),
					)
				).code,
			).toBe("FORBIDDEN");
			expect((await call(ctx).drop.usage()).usedBytes).toBe(0);
			files("view");
			expect(
				await call(ctx).drop.links.shareFromFiles({ path: "/report.txt" }),
			).toMatchObject({ state: "done" });
		});

		test("without a hostname nothing is copied", async () => {
			const ctx = await withFiles(["home", "terminal"]);
			const error = await errorOf(() =>
				call(ctx).drop.links.shareFromFiles({
					path: "/report.txt",
				}),
			);
			expect(error.code).toBe("CONFLICT");
			expect((await call(ctx).drop.usage()).usedBytes).toBe(0);
		});
	});
});

describe("the public hostname", () => {
	const published: string[] = [];
	let cloudflareFails: Error | null;
	let hasTunnel: boolean;

	function withCloudflare(): Context {
		published.length = 0;
		cloudflareFails = null;
		hasTunnel = true;
		return {
			...base,
			services: {
				...base.services,
				cloudflare: {
					dropAvailability: () =>
						hasTunnel
							? { base: "example.test", reason: null }
							: { base: "example.test", reason: "Set up the tunnel" },
					publishDrop: async (label: string) => {
						if (cloudflareFails) throw cloudflareFails;
						published.push(`+${label}`);
						return `${label}.example.test`;
					},
					unpublishDrop: async () => {
						published.push("-");
					},
				},
			},
		} as unknown as Context;
	}
	const sign = async (agent: string, ctx: Context): Promise<Context> => {
		const login = await signInAs(auth, PASSWORD, "10.0.0.5", agent, false);
		if (!("session" in login)) throw new Error("expected a session");
		return {
			...ctx,
			session: login.session,
			userAgent: agent,
			csrfHeader: ctx.csrf.token(login.session.id),
		} as Context;
	};
	const rows = () =>
		h.db
			.select()
			.from(audit)
			.all()
			.filter(
				(r) =>
					r.action.startsWith("drop.publish") || r.action === "drop.unpublish",
			);

	test("status says the name, the domain it is made under and why one cannot be made", async () => {
		const ctx = await sign(MAC, withCloudflare());
		expect(await call(ctx).drop.publishing.status()).toEqual({
			hostname: null,
			base: "example.test",
			reason: null,
		});
		hasTunnel = false;
		expect((await call(ctx).drop.publishing.status()).reason).toBe(
			"Set up the tunnel",
		);
		// where Cloudflare is not wired in at all
		const bare = await sign(MAC, base);
		expect(await call(bare).drop.publishing.status()).toMatchObject({
			hostname: null,
			base: null,
		});
	});

	test("publish makes the name, stores it in the settings and audits it", async () => {
		const ctx = await sign(MAC, withCloudflare());
		expect(await call(ctx).drop.publishing.publish({ label: "drop" })).toEqual({
			hostname: "drop.example.test",
		});
		expect(published).toEqual(["+drop"]);
		expect(readDropSettings(h.db).publicHostname).toBe("drop.example.test");
		expect(rows().map((r) => [r.action, r.target])).toEqual([
			["drop.publish", "drop.example.test"],
		]);
		expect((await call(ctx).drop.publishing.status()).hostname).toBe(
			"drop.example.test",
		);
		// one name only
		const again = await errorOf(() =>
			call(ctx).drop.publishing.publish({ label: "other" }),
		);
		expect(again.code).toBe("CONFLICT");
		expect(published).toEqual(["+drop"]);
	});

	test("a refusal of Cloudflare leaves the settings alone and is not an audit row", async () => {
		const ctx = await sign(MAC, withCloudflare());
		cloudflareFails = new NeoError(
			"CONFLICT",
			"drop.example.test is already in use",
		);
		const error = await errorOf(() =>
			call(ctx).drop.publishing.publish({ label: "drop" }),
		);
		expect(error.message).toMatch(/already in use/);
		expect(readDropSettings(h.db).publicHostname).toBeNull();
		expect(rows()).toEqual([]);
	});

	test("a label that is not a DNS label is a bad request, and without Cloudflare there is nothing to publish with", async () => {
		const ctx = await sign(MAC, withCloudflare());
		for (const label of ["", "Drop", "a.b", "-x", "x".repeat(64)]) {
			expect(
				(await errorOf(() => call(ctx).drop.publishing.publish({ label })))
					.code,
			).toBe("BAD_REQUEST");
		}
		const bare = await sign(MAC, base);
		expect(
			(
				await errorOf(() =>
					call(bare).drop.publishing.publish({ label: "drop" }),
				)
			).code,
		).toBe("SERVICE_UNAVAILABLE");
	});

	test("unpublish removes the name and clears the setting, audited; links stay listed", async () => {
		const ctx = await sign(MAC, withCloudflare());
		await call(ctx).drop.publishing.publish({ label: "drop" });
		const made = await call(ctx).drop.links.create({
			kind: "upload",
			title: "Trip",
		});
		await call(ctx).drop.publishing.unpublish();
		expect(published).toEqual(["+drop", "-"]);
		expect(readDropSettings(h.db).publicHostname).toBeNull();
		expect(rows().map((r) => r.action)).toEqual([
			"drop.publish",
			"drop.unpublish",
		]);
		expect((await call(ctx).drop.links.list()).map((l) => l.id)).toEqual([
			made.link.id,
		]);
		// and no new link can be made until there is a name again
		expect(
			(
				await errorOf(() =>
					call(ctx).drop.links.create({ kind: "upload", title: "x" }),
				)
			).code,
		).toBe("CONFLICT");
	});
});

describe("rooms", () => {
	const HOST = "drop.example.test";
	const publish = () => {
		writeDropSettings(
			h.db,
			{ ...readDropSettings(h.db), publicHostname: HOST },
			clock.now,
		);
	};
	const input = { title: "Holiday", directAllowed: false } as const;
	const auditRows = () =>
		h.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action.startsWith("drop.room"));
	const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

	test("create, list and close, each audited without the token, the password or the words said in the room", async () => {
		publish();
		const ctx = await signIn(MAC);
		const created = await call(ctx).drop.rooms.create({
			...input,
			password: PASSWORD,
			expiresDays: 3,
			directAllowed: true,
		});
		const token = created.url.slice(created.url.lastIndexOf("/") + 1);
		expect(created.url).toBe(`https://${HOST}/r/${token}`);
		expect(created.room).toMatchObject({
			title: "Holiday",
			hasPassword: true,
			directAllowed: true,
			state: "open",
		});
		expect((await call(ctx).drop.rooms.list()).map((r) => r.id)).toEqual([
			created.room.id,
		]);
		const guest = rooms.join(created.room.id, "Anna");
		await rooms.post(created.room.id, guest.id, "words said in the room");
		await call(ctx).drop.rooms.post({
			roomId: created.room.id,
			text: "the owner's private words",
		});
		const closed = await call(ctx).drop.rooms.close({ id: created.room.id });
		expect(closed.state).toBe("closed");
		const rows = auditRows();
		expect(rows.map((r) => r.action)).toEqual([
			"drop.room.create",
			"drop.room.post",
			"drop.room.close",
		]);
		expect(rows[0]).toMatchObject({
			target: "Holiday",
			detail: expect.objectContaining({
				roomId: created.room.id,
				password: true,
				directAllowed: true,
			}),
		});
		const json = JSON.stringify(rows);
		for (const secret of [token, PASSWORD, "words said", "private words"]) {
			expect(json).not.toContain(secret);
		}
	});

	test("without a published hostname there is no room to make; with one it needs no fresh login", async () => {
		const ctx = await signIn(MAC);
		clock.now += 13 * HOUR;
		const missing = await errorOf(() => call(ctx).drop.rooms.create(input));
		expect(missing.code).toBe("CONFLICT");
		expect(missing.message).toMatch(/Publish a Drop hostname first/);
		publish();
		// a sign-in hours old is enough (no 12 h rule)
		expect((await call(ctx).drop.rooms.create(input)).room.id).toBeTruthy();
		await call(ctx).drop.rooms.list();
	});

	test("the options are checked", async () => {
		publish();
		const ctx = await signIn(MAC);
		for (const bad of [
			{ ...input, expiresDays: 0 },
			{ ...input, expiresDays: 31 },
			{ ...input, password: "short" },
			{ ...input, capBytes: 0 },
			{ ...input, title: "" },
			{ ...input, extra: true },
		]) {
			expect(
				(await errorOf(() => call(ctx).drop.rooms.create(bad as never))).code,
			).toBe("BAD_REQUEST");
		}
		expect(await call(ctx).drop.rooms.list()).toEqual([]);
	});

	test("the owner's text is an item of the owner's history that the room shows, kept", async () => {
		publish();
		const ctx = await signIn(MAC);
		const { room } = await call(ctx).drop.rooms.create(input);
		const item = await call(ctx).drop.rooms.post({
			roomId: room.id,
			text: "hello room",
		});
		expect(item).toMatchObject({ by: "owner", label: "Owner", kept: true });
		const history = (await call(ctx).drop.items.list({ limit: 10 })).items;
		expect(history[0]).toMatchObject({
			text: "hello room",
			origin: { by: "owner", roomId: room.id },
		});
		const missing = await errorOf(() =>
			call(ctx).drop.rooms.post({ roomId: "nope", text: "x" }),
		);
		expect(missing.code).toBe("NOT_FOUND");
	});

	describe("watch", () => {
		async function open(ctx: Context, id: string) {
			const abort = new AbortController();
			const stream = await appRouter
				.createCaller(ctx, { signal: abort.signal })
				.drop.rooms.watch({ id });
			const seen: RoomEvent[] = [];
			let ended: TRPCError | undefined;
			let done = false;
			const reading = (async () => {
				try {
					for await (const event of stream) seen.push(event);
				} catch (error) {
					ended = error as TRPCError;
				}
				done = true;
			})();
			await tick();
			return {
				seen,
				ended: () => ended,
				done: () => done,
				stop: async () => {
					abort.abort();
					await reading;
				},
			};
		}

		test("a snapshot first, then what the guests do; the owner is present while it watches, and the stream ends with the room", async () => {
			publish();
			const ctx = await signIn(MAC);
			const { room } = await call(ctx).drop.rooms.create(input);
			const guest = rooms.join(room.id, "Anna");
			const watch = await open(ctx, room.id);
			expect(watch.seen[0]).toMatchObject({
				type: "snapshot",
				self: "owner",
				members: [
					{ id: "owner", label: "Owner" },
					{ id: guest.id, label: "Anna" },
				],
			});
			await rooms.post(room.id, guest.id, "from anna");
			await tick();
			expect(watch.seen.at(-1)).toMatchObject({
				type: "item",
				item: { name: "from anna", label: "Anna", by: "guest" },
			});
			expect(rooms.presence(room.id).map((m) => m.id)).toContain("owner");
			await call(ctx).drop.rooms.close({ id: room.id });
			await tick();
			expect(watch.seen.at(-1)).toEqual({ type: "closed" });
			expect(watch.done()).toBe(true);
			expect(rooms.presence(room.id).map((m) => m.id)).not.toContain("owner");
		});

		test("a room that runs out ends the owner's view with closed, and the owner is out of it", async () => {
			publish();
			const ctx = await signIn(MAC);
			const { room } = await call(ctx).drop.rooms.create({
				...input,
				expiresDays: 1,
			});
			const watch = await open(ctx, room.id);
			expect(rooms.presence(room.id).map((m) => m.id)).toEqual(["owner"]);
			clock.now += 25 * HOUR;
			// the view looks again when something happens or every 30 s: any event of the room does
			h.events.emit("room.presence", room.id, []);
			await tick();
			expect(watch.seen.at(-1)).toEqual({ type: "closed" });
			expect(watch.done()).toBe(true);
			expect(rooms.presence(room.id)).toEqual([]);
		});

		test("stopping the subscription takes the owner out of the room", async () => {
			publish();
			const ctx = await signIn(MAC);
			const { room } = await call(ctx).drop.rooms.create(input);
			const watch = await open(ctx, room.id);
			expect(rooms.presence(room.id).map((m) => m.id)).toEqual(["owner"]);
			await watch.stop();
			expect(rooms.presence(room.id)).toEqual([]);
		});

		test("a room that is closed or unknown cannot be watched; a signed-out session is refused", async () => {
			publish();
			const ctx = await signIn(MAC);
			const { room } = await call(ctx).drop.rooms.create(input);
			await call(ctx).drop.rooms.close({ id: room.id });
			const watch = async (c: Context, id: string) => {
				const stream = await appRouter.createCaller(c).drop.rooms.watch({ id });
				for await (const _ of stream) break;
			};
			expect((await errorOf(() => watch(ctx, room.id))).code).toBe("NOT_FOUND");
			expect((await errorOf(() => watch(ctx, "nope"))).code).toBe("NOT_FOUND");
			expect(
				(await errorOf(() => watch({ ...base, session: null } as Context, "x")))
					.code,
			).toBe("UNAUTHORIZED");
		});
	});

	test("signalling and direct entries: the owner to a member, and the announcement", async () => {
		publish();
		const ctx = await signIn(MAC);
		const { room } = await call(ctx).drop.rooms.create({
			...input,
			directAllowed: true,
		});
		const guest = rooms.join(room.id, "Anna");
		const got: RoomEvent[] = [];
		const stop = rooms.subscribe(room.id, guest.id, (e) => got.push(e));
		await call(ctx).drop.rooms.signal({
			roomId: room.id,
			to: guest.id,
			data: "offer",
		});
		expect(got.at(-1)).toEqual({
			type: "signal",
			from: "owner",
			data: "offer",
		});
		await call(ctx).drop.rooms.direct({
			roomId: room.id,
			to: guest.id,
			name: "a.bin",
			size: 5,
		});
		expect(got.at(-1)).toMatchObject({
			type: "direct",
			direct: { from: "Owner", to: "Anna", name: "a.bin", size: 5 },
		});
		expect(
			(
				await errorOf(() =>
					call(ctx).drop.rooms.signal({
						roomId: room.id,
						to: guest.id,
						data: "x".repeat(16385),
					}),
				)
			).code,
		).toBe("BAD_REQUEST");
		stop();
	});
});
