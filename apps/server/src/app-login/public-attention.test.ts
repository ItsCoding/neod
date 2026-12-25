import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPublic, publicHostname, stack } from "../db/schema.js";
import { appLoginAttention } from "./attention.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const STACK = "stack000001a";

function world(direct: number | null = null) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(stack)
		.values({
			id: STACK,
			name: "music",
			sourceKind: "inline",
			source: {},
			tags: [],
			autoDeploy: {},
			restartPolicy: "unless-stopped",
			hooks: [],
			limits: {},
			direct: direct === null ? null : ({ hostPort: direct } as never),
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
	db.insert(publicHostname)
		.values({
			id: "h1",
			kind: "stack",
			stackId: STACK,
			hostname: "music.example.com",
			zone: "example.com",
			service: "web",
			port: 8080,
			enabled: true,
			access: { mode: "access", emails: ["sam@example.com"] },
			createdAt: 1,
		})
		.run();
	const tell = () =>
		db.insert(appPublic).values({ hostnameId: "h1", tellApp: true }).run();
	return { db, tell };
}

describe("public addresses in the overview", () => {
	test("says that a told name is not opened while the app has a direct port", () => {
		const w = world(9000);
		expect(appLoginAttention(w.db, [])).toEqual([]);
		w.tell();
		expect(appLoginAttention(w.db, [])).toEqual([
			expect.objectContaining({
				id: "app-login-public-held:h1",
				level: "warn",
				title:
					"music.example.com: the app is not opened at this public address",
				detail: expect.stringContaining("direct port (9000)"),
				href: "/docker/music/publishing",
			}),
		]);
	});

	test("says nothing of a told name that is opened", () => {
		const w = world();
		w.tell();
		expect(appLoginAttention(w.db, [])).toEqual([]);
	});

	test("says that neod cannot check an address whose application it cannot read", () => {
		const w = world();
		expect(appLoginAttention(w.db, [], true, false, ["h1", "gone"])).toEqual([
			expect.objectContaining({
				id: "app-login-public-unread:h1",
				level: "warn",
				title: "music.example.com: neod cannot check Cloudflare's sign-in",
				href: "/settings/cloudflare",
			}),
		]);
	});

	test("says that the gateway did not load while neod is asked about a public name", () => {
		const w = world();
		expect(appLoginAttention(w.db, [], true, true)).toEqual([
			expect.objectContaining({ id: "app-login-gateway", level: "warn" }),
		]);
		w.db
			.update(publicHostname)
			.set({ access: { mode: "public" } })
			.run();
		expect(appLoginAttention(w.db, [], true, true)).toEqual([]);
	});

	test("nothing for a name that is switched off or public", () => {
		const w = world(9000);
		w.tell();
		w.db.update(publicHostname).set({ enabled: false }).run();
		expect(appLoginAttention(w.db, [], true, false, ["h1"])).toEqual([]);
		w.db
			.update(publicHostname)
			.set({ enabled: true, access: { mode: "public" } })
			.run();
		expect(appLoginAttention(w.db, [], true, false, ["h1"])).toEqual([]);
	});
});
