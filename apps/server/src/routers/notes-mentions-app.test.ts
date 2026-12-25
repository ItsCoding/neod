// The whole app on the mock host: the pages that name a thing are listed only from a network that may see both Notes and
// the thing.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createHost } from "@neo/host";
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { sessionOn } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createNotesStore } from "../notes/store.js";

const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	vi.unstubAllEnvs();
});

function pageNaming(db: ReturnType<typeof openDb>) {
	const store = createNotesStore(db, { clock: () => T0 });
	const id = store.create({ parentId: null, kind: "page", title: "Builds" }).id;
	const doc = new Y.Doc();
	doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText).applyDelta(
		slateNodesToInsertDelta([
			{
				type: "p",
				children: [
					{ text: "on " },
					{
						type: "mention",
						neoInline: true,
						neoVoid: true,
						kind: "machine",
						ref: "uuid-1",
						children: [{ text: "build-vm" }],
					},
				],
			},
		] as never) as never,
		{ sanitize: false },
	);
	store.appendUpdate(id, Y.encodeStateAsUpdate(doc));
	return id;
}

describe("notes.mentions in the app", () => {
	async function world(features: string[]) {
		let peer = "127.0.0.1";
		vi.stubEnv("NEO_HOST", "mock");
		const db = openDb(":memory:");
		runMigrations(db);
		const page = pageNaming(db);
		const key = randomBytes(32);
		const auth = createAuth(db, { now: () => T0, dataKey: key });
		const app = await createApp({
			db,
			auth,
			dataKey: key,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			terminal: {
				peerAddress: (_request: IncomingMessage) => peer,
			},
			config: {
				origins: ["https://neo.test"],
				features: features as never,
				version: "1",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		await auth.setupWithToken(issueSetupToken(db, T0), "correct horse battery");
		await app.ready();
		const naming = async (cookie: string) => {
			const input = { kind: "machine", ref: "uuid-1" };
			return app.inject({
				method: "GET",
				url: `/trpc/notes.mentions.naming?input=${encodeURIComponent(JSON.stringify(input))}`,
				headers: { cookie },
			});
		};
		const from = (address: string) => {
			peer = address;
		};
		return { db, page, naming, from };
	}

	test("lists them where both may be seen, and nothing where one may not", async () => {
		const { db, page, naming, from } = await world(["notes", "machines"]);
		const set = (notes: string, machines: string) => {
			const policy = structuredClone(PRESET);
			policy.levels.notes.tailscale = notes as never;
			policy.levels.machines.tailscale = machines as never;
			writePolicy(db, policy, "owner", T0);
		};
		set("view", "view");
		from("100.101.102.103");
		const away = () => sessionOn(db, "tailscale", T0).cookie;
		await vi.waitFor(async () => {
			const res = await naming(away());
			expect(res.json().result.data.pages).toMatchObject([
				{ id: page, title: "Builds", snippet: "on build-vm" },
			]);
		});
		set("view", "hidden");
		expect((await naming(away())).json().result.data.pages).toEqual([]);
		set("hidden", "full");
		const closed = await naming(away());
		expect(closed.statusCode).toBe(403);
		expect(closed.body).not.toContain("Builds");
	});

	test("is not there while Notes is off", async () => {
		const { db, naming } = await world(["machines"]);
		const res = await naming(sessionOn(db, "lan", T0).cookie);
		expect(res.statusCode).toBe(404);
	});
});
