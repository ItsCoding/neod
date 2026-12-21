import { CONFIRM_MESSAGE, NeoError } from "@neo/shared";
import type { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth, type Session } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit, setting } from "../db/schema.js";
import { LAYOUT_KEY } from "../storage/layout.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";

let db: Db;
let auth: ReturnType<typeof createAuth>;
let session: Session;
let ctx: Context;
let shares: string[];
/** The share folders (`share/rel`) the fake says hold something; the real check is in service.test.ts. */
let filled: Set<string>;
let unanswered: Set<string>;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "10.0.0.5", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	session = login.session;
	shares = ["nas", "private"];
	filled = new Set();
	unanswered = new Set();
	const csrf = createCsrf(db, T0);
	ctx = {
		deps: {
			db,
			auth,
			clock: () => T0,
			config: { features: ["settings.storage"] },
		},
		csrf,
		services: {
			storage: {
				list: async () => shares.map((name) => ({ spec: { name } })),
				folderIsEmpty: async (name: string, rel: string) => {
					if (unanswered.has(name))
						throw new NeoError(
							"UNAVAILABLE",
							`The NAS share ${name} is not answering`,
						);
					return !filled.has(`${name}/${rel}`);
				},
				pathOf: (name: string, rel = "") =>
					rel === "" ? `/mnt/neo/${name}` : `/mnt/neo/${name}/${rel}`,
			},
			storageWhere: async () => ({
				db,
				storage: {
					list: async () => [],
					pathOf: (name: string) => `/mnt/neo/${name}`,
				},
				env: {
					stacksRoot: "/srv/stacks",
					stacksState: "/var/lib/neo/stacks",
					loginHome: "/home/user",
					exists: () => false,
				},
			}),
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
const stored = () =>
	db.select().from(setting).where(eq(setting.key, LAYOUT_KEY)).get();

const layout = {
	v: 1 as const,
	neoShare: "nas",
	homeShare: "private",
	labels: { nas: "neo", private: "Personal" },
	boxFolders: {},
};

describe("storage.layout", () => {
	test("get reads the layout with this host's folder defaulted, and writes nothing", async () => {
		const got = await caller().storage.layout.get();
		expect(got.neoShare).toBeNull();
		expect(got.boxFolders.local).toMatch(/^[a-z0-9][a-z0-9-]{0,30}$/);
		expect(stored()).toBeUndefined();
	});

	test("defaults follow the layout: none without one, the box's folders with one", async () => {
		expect(await caller().storage.layout.defaults()).toEqual({
			vms: null,
			docker: null,
		});
		await confirm();
		await caller().storage.layout.set({
			...layout,
			boxFolders: { local: "neo-host" },
		});
		expect(await caller().storage.layout.defaults()).toEqual({
			vms: { mount: "nas", folder: "neo-host/backups/vms" },
			docker: { mount: "nas", folder: "neo-host/backups/docker" },
		});
	});

	test("set is a critical call: refused without the confirmation, one set per confirmation", async () => {
		const refused = await errorOf(() => caller().storage.layout.set(layout));
		expect(refused.code).toBe("FORBIDDEN");
		expect(refused.message).toBe(CONFIRM_MESSAGE);
		expect(stored()).toBeUndefined();
		await confirm();
		const saved = await caller().storage.layout.set(layout);
		expect(saved.neoShare).toBe("nas");
		expect(saved.boxFolders.local).toBeDefined();
		expect((await caller().storage.layout.get()).labels.nas).toBe("neo");
		const again = await errorOf(() => caller().storage.layout.set(layout));
		expect(again.message).toBe(CONFIRM_MESSAGE);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("storage.layout.set");
	});

	test("refused input leaves the row unchanged", async () => {
		await confirm();
		await caller().storage.layout.set(layout);
		const before = stored();
		await confirm();
		const bothRoles = await errorOf(() =>
			caller().storage.layout.set({ ...layout, homeShare: "nas" }),
		);
		expect(bothRoles.code).toBe("BAD_REQUEST");
		await confirm();
		const unknown = await errorOf(() =>
			caller().storage.layout.set({ ...layout, neoShare: "gone" }),
		);
		expect(unknown.code).toBe("NOT_FOUND");
		expect(stored()).toEqual(before);
	});
});

describe("storage.layout box folder rename", () => {
	const named = (local: string) => ({ ...layout, boxFolders: { local } });
	async function saveFirst() {
		await confirm();
		await caller().storage.layout.set(named("neo-host"));
	}

	test("refused while the folder on the neo share holds something, and the row stays", async () => {
		await saveFirst();
		filled.add("nas/neo-host");
		const before = stored();
		await confirm();
		const refused = await errorOf(() =>
			caller().storage.layout.set(named("renamed")),
		);
		expect(refused.code).toBe("BAD_REQUEST");
		expect(refused.message).toContain("holds files or folders");
		expect(refused.message).toContain("neo-host");
		expect(stored()).toEqual(before);
	});

	test("allowed while the folder is empty or missing", async () => {
		await saveFirst();
		await confirm();
		const saved = await caller().storage.layout.set(named("renamed"));
		expect(saved.boxFolders.local).toBe("renamed");
	});

	test("an unchanged name is allowed even when the folder holds something", async () => {
		await saveFirst();
		filled.add("nas/neo-host");
		await confirm();
		const saved = await caller().storage.layout.set(named("neo-host"));
		expect(saved.boxFolders.local).toBe("neo-host");
	});

	test("refused when the share does not answer, so the emptiness is unknown", async () => {
		await saveFirst();
		unanswered.add("nas");
		const before = stored();
		await confirm();
		const refused = await errorOf(() =>
			caller().storage.layout.set(named("renamed")),
		);
		expect(refused.message).toContain("not answering");
		expect(stored()).toEqual(before);
	});
});

describe("storage.where", () => {
	test("list returns the fixed folders and asks for nothing more than a session", async () => {
		const list = await caller().storage.where.list();
		expect(list.find((f) => f.path === "/var/lib/neo")).toMatchObject({
			fixed: true,
			kind: "neod",
		});
		expect(list.find((f) => f.path === "/home/user")?.kind).toBe("yours");
	});

	test("without a session nothing is read", async () => {
		const anon = appRouter.createCaller({
			...ctx,
			session: undefined,
		} as never);
		const error = await errorOf(() => anon.storage.where.list());
		expect(error.code).toBe("UNAUTHORIZED");
	});
});
