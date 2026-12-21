import { CONFIRM_MESSAGE } from "@neo/shared";
import type { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth, type Session } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";

// The calls of "Move..." for the iCloud folders: reading is for any panel session, everything that moves or switches is confirmed again.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";

let db: Db;
let auth: ReturnType<typeof createAuth>;
let session: Session;
let ctx: Context;
let calls: unknown[][];

const drive = {
	place: "share",
	share: "nas",
	folder: "Moved/iCloud Drive",
} as const;
const photos = {
	place: "share",
	share: "nas",
	folder: "Pictures/iCloud",
} as const;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	session = login.session;
	calls = [];
	const record =
		(name: string, answer: unknown = undefined) =>
		(...args: unknown[]) => {
			calls.push([name, ...args]);
			return answer;
		};
	const csrf = createCsrf(db, T0);
	ctx = {
		deps: { db, auth, clock: () => T0, config: { features: [] } },
		csrf,
		services: {
			icloud: {
				move: {
					preview: async (input: unknown) => {
						calls.push(["preview", input]);
						return {
							legs: [
								{
									part: "drive",
									from: "/a",
									to: "/b",
									files: 1,
									bytes: 1,
									freeBytes: 9,
									sameFs: false,
									resume: false,
								},
							],
							split: false,
							suggestPanel: false,
							panel: [],
							unknownPanelServer: null,
							stack: null,
							notes: [],
						};
					},
					start: async (input: unknown) => {
						calls.push(["start", input]);
						return { jobId: "abcdefghij12" };
					},
					panelDone: record("panelDone"),
					stackDone: record("stackDone"),
					setPanel: record("setPanel"),
					undo: async () => void calls.push(["undo"]),
					state: () => ({
						jobId: null,
						phase: null,
						waiting: null,
						panel: [],
						error: null,
						undo: null,
					}),
				},
			},
		},
		session,
		ip: "10.0.0.5",
		network: "lan",
		peer: "127.0.0.1",
		csrfHeader: csrf.token(session.id),
	} as unknown as Context;
});
afterEach(() => db.$client.close());

const caller = () => appRouter.createCaller(ctx);
const confirm = () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
const errorOf = async (run: () => Promise<unknown>) => {
	try {
		await run();
	} catch (error) {
		return error as TRPCError;
	}
	throw new Error("did not throw");
};
const actions = () =>
	db
		.select()
		.from(audit)
		.all()
		.map((r) => r.action);

describe("backups.icloud.move", () => {
	test("the preview and the state need no confirmation and change nothing", async () => {
		await caller().backups.icloud.move.preview({ part: "drive", drive });
		expect((await caller().backups.icloud.move.state()).jobId).toBeNull();
		expect(calls).toEqual([["preview", { part: "drive", drive }]]);
		expect(actions().filter((a) => a.startsWith("backup."))).toEqual([]);
	});

	test("starting is refused without the confirmation, and goes once with it", async () => {
		const input = {
			part: "photos",
			photos,
			how: "neod",
			confirmStack: false,
		} as const;
		const refused = await errorOf(() =>
			caller().backups.icloud.move.start(input),
		);
		expect(refused.code).toBe("FORBIDDEN");
		expect(refused.message).toBe(CONFIRM_MESSAGE);
		expect(calls).toEqual([]);
		await confirm();
		expect(await caller().backups.icloud.move.start(input)).toEqual({
			jobId: "abcdefghij12",
		});
		expect(calls).toEqual([["start", input]]);
		expect(actions()).toContain("backup.icloud.move");
		const again = await errorOf(() =>
			caller().backups.icloud.move.start(input),
		);
		expect(again.message).toBe(CONFIRM_MESSAGE);
	});

	test("`I moved it`, `Done`, what a NAS is and the undo are confirmed too", async () => {
		for (const run of [
			() => caller().backups.icloud.move.panelDone(),
			() => caller().backups.icloud.move.stackDone(),
			() =>
				caller().backups.icloud.move.setPanel({
					server: "192.168.1.5",
					kind: "ugreen",
				}),
			() => caller().backups.icloud.move.undo(),
		]) {
			expect((await errorOf(run)).message).toBe(CONFIRM_MESSAGE);
			await confirm();
			await run();
		}
		expect(calls.map((c) => c[0])).toEqual([
			"panelDone",
			"stackDone",
			"setPanel",
			"undo",
		]);
		expect(actions()).toEqual(
			expect.arrayContaining([
				"backup.icloud.move-panel-done",
				"backup.icloud.move-stack-done",
				"backup.icloud.move-nas",
				"backup.icloud.move-undo",
			]),
		);
	});

	test("an input that does not say what moves is refused before the service sees it", async () => {
		await confirm();
		const wrong = await errorOf(() =>
			caller().backups.icloud.move.start({
				part: "drive",
				photos,
				how: "neod",
				confirmStack: false,
			} as never),
		);
		expect(wrong.code).toBe("BAD_REQUEST");
		await confirm();
		const nas = await errorOf(() =>
			caller().backups.icloud.move.setPanel({
				server: "x",
				kind: "bogus",
			} as never),
		);
		expect(nas.code).toBe("BAD_REQUEST");
		expect(calls).toEqual([]);
	});
});
