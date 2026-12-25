import { createHost } from "@neo/host";
import type { Network, ThingKind } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createNotesEvents } from "../notes/events.js";
import { createNotesStore } from "../notes/store.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** One thing of every kind, each under a name that a cell would not have stored. */
const services = {
	machines: {
		loaded: true,
		list: () => [
			{ id: "uuid-1", name: "new-vm", state: "running", offline: false },
		],
	},
	stacks: {
		store: { list: () => [{ id: "st1", name: "new-stack", box: null }] },
		list: async () => [{ id: "st1", name: "new-stack", state: "partial" }],
	},
	dockerServices: {},
	storage: {
		known: () => [
			{
				spec: { name: "nas1" },
				status: { state: "unmounted", onDemand: true },
			},
		],
	},
	backupItems: {
		list: () => [
			{ id: "neo", name: "new-backup", state: "failed", running: false },
		],
	},
	sshServers: {
		list: () => [
			{ id: "srv1", name: "web-01", refused: null, last: null, sessions: 0 },
		],
	},
};

const REFS: Record<ThingKind, string> = {
	machine: "uuid-1",
	stack: "st1",
	container: "new-web",
	share: "nas1",
	backup: "neo",
	server: "srv1",
};
const refs = Object.entries(REFS).map(([kind, id]) => ({
	kind: kind as ThingKind,
	id,
}));

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const csrf = createCsrf(db, T0);
	const host = createHost({ NEO_HOST: "mock" });
	host.docker.containers = async () => [
		{
			name: "new-web",
			state: "running",
			health: null,
			project: "new-stack",
		} as never,
	];
	const notes = {
		store: createNotesStore(db, { clock: () => T0 }),
		events: createNotesEvents(),
	};
	const base = {
		deps: {
			db,
			auth,
			host,
			clock: () => T0,
			config: {
				origins: [],
				features: ["notes"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		services: { notes, ...services },
		session: login.session,
		ip: "127.0.0.1",
		network: "lan",
	};
	const from = (network: Network) =>
		appRouter.createCaller({ ...base, network } as unknown as Context).notes
			.things;
	/** Hides the apps on Tailscale; Notes stays readable only there. */
	const hide = (...apps: Array<keyof typeof PRESET.levels>) => {
		const policy = structuredClone(PRESET);
		for (const app of Object.keys(policy.levels) as typeof apps)
			policy.levels[app].tailscale = apps.includes(app) ? "hidden" : "view";
		writePolicy(db, policy, "owner", T0);
	};
	return { from, hide };
}

describe("notes.things", () => {
	test("tells every kind with its name and state", async () => {
		const t = await setup();
		t.hide();
		const { things } = await t.from("tailscale").status({ refs });
		expect(
			things.map((x) => [x.kind, x.name, x.state, x.word, x.href]),
		).toEqual([
			["machine", "new-vm", "running", "Running", "/machines/new-vm"],
			["stack", "new-stack", "problem", "Partly running", "/docker/new-stack"],
			["container", "new-web", "running", "Running", "/docker/containers"],
			["share", "nas1", "stopped", "Idle", "/disk/nas"],
			[
				"backup",
				"new-backup",
				"failed",
				"Last run failed",
				"/backups/item/neo",
			],
			["server", "web-01", "unknown", "Not checked", "/terminal/servers"],
		]);
	});

	test.each([
		["machines", ["machine"]],
		["docker", ["stack", "container"]],
		["settings", ["share", "backup"]],
		["shells", ["server"]],
	] as const)(
		"tells nothing of a thing while %s is closed there",
		async (app, kinds) => {
			const t = await setup();
			t.hide(app);
			const caller = t.from("tailscale");
			const { things } = await caller.status({ refs });
			for (const got of things) {
				const hidden = (kinds as readonly string[]).includes(got.kind);
				expect(got.state === "hidden", got.kind).toBe(hidden);
				if (!hidden) continue;
				// no state, no new name, no way in
				expect(got).toEqual({
					kind: got.kind,
					id: REFS[got.kind],
					name: null,
					state: "hidden",
					word: "Not visible from here",
					href: null,
				});
			}
			const found = await caller.search({ query: "" });
			expect(found.hidden).toEqual(kinds);
			expect(found.things.map((x) => x.kind)).not.toContain(kinds[0]);
			// The LAN, where nothing is closed, still sees all of it.
			const lan = await t.from("lan").status({ refs });
			expect(lan.things.map((x) => x.state)).not.toContain("hidden");
		},
	);

	test("is not there where Notes itself is closed", async () => {
		const t = await setup();
		t.hide("notes");
		await expect(t.from("tailscale").status({ refs })).rejects.toThrow(
			/Notes is not available/,
		);
	});

	test("takes at most 200 refs", async () => {
		const t = await setup();
		await expect(
			t.from("lan").status({
				refs: Array.from({ length: 201 }, () => ({
					kind: "machine" as const,
					id: "a",
				})),
			}),
		).rejects.toThrow();
	});
});
