import type { AddressInfo } from "node:net";
import { createHost, type HelperClient } from "@neo/host";
import { expect, test, vi } from "vitest";
import { sessionOn } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { owner } from "./db/schema.js";

// The whole way of a log reading nobody waits for: the browser drops its request, and the root helper is told to stop.

test("a dropped request for the log stops the reading at the root helper", async () => {
	const T0 = Date.now();
	const db = openDb(":memory:");
	runMigrations(db);
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: T0 })
		.run();
	const host = createHost({ NEO_HOST: "mock" });
	const asked: (AbortSignal | undefined)[] = [];
	const call = host.helper.call.bind(host.helper);
	host.helper.call = ((op, args, opts) => {
		if (op !== "journal.read") return call(op, args, opts);
		asked.push(opts?.signal);
		return new Promise((_, reject) => {
			opts?.signal?.addEventListener("abort", () =>
				reject(new Error("given up")),
			);
		});
	}) as HelperClient["call"];
	const app = await createApp({
		db,
		auth: createAuth(db, { now: Date.now }),
		host,
		clock: Date.now,
		config: {
			port: 0,
			origins: [],
			features: ["settings"],
			version: "1",
			cookieSecure: "false",
		},
	});
	try {
		await app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = app.server.address() as AddressInfo;
		const { cookie } = sessionOn(db, "lan", T0);
		const input = encodeURIComponent(
			JSON.stringify({
				box: "local",
				read: { source: "all", priority: 7, limit: 50, grep: "timeout" },
			}),
		);
		const page = new AbortController();
		const answer = fetch(
			`http://127.0.0.1:${port}/trpc/ops.journal.read?input=${input}`,
			{ headers: { cookie }, signal: page.signal },
		);
		await vi.waitFor(() => expect(asked).toHaveLength(1));
		expect(asked[0]?.aborted).toBe(false);
		page.abort();
		await expect(answer).rejects.toThrow();
		await vi.waitFor(() => expect(asked[0]?.aborted).toBe(true));
	} finally {
		await app.close();
		db.$client.close();
	}
});
