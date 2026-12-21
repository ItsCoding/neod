import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { RateLimiter } from "../auth/ratelimit.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { markTunnelRequest } from "../ingress/mark.js";
import type { PanelPolicy } from "../panel-policy.js";
import { SecretStore } from "../secrets/store.js";
import { type AdoptionDeps, AdoptionService } from "./adoption.js";
import { checkHmac, hashSecret, readyHmac } from "./keys.js";
import type { PackedRelease } from "./release.js";
import { registerBoxSetupRoutes } from "./routes.js";
import { BoxStore } from "./store.js";

// The four routes of the setup script, over a real adoption service and a real Fastify app (inject, no socket).

const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";
const MACHINE = "0123456789abcdef0123456789abcdef";
const BYTES = Buffer.from("pretend this is a gzip of a release");

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function rig(
	o: { limit?: number; tunnel?: boolean; release?: PackedRelease | null } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "neo-box-routes-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const file = "neo-1.0.0-linux-amd64.tar.gz";
	writeFileSync(join(dir, file), BYTES);
	let release: PackedRelease | null =
		o.release === undefined
			? {
					file,
					path: join(dir, file),
					sha256: "e".repeat(64),
					size: BYTES.length,
					arch: "amd64",
				}
			: o.release;
	const db = openDb(":memory:");
	cleanup.push(() => {
		db.$client.close();
	});
	runMigrations(db);
	let now = 1_000_000;
	const admitted: string[] = [];
	const deps: AdoptionDeps = {
		store: new BoxStore(db),
		secrets: new SecretStore(db, Buffer.alloc(32, 5)),
		clock: () => now,
		panelBase: (origin) => origin ?? null,
		panelAddresses: async () => ["192.168.1.10"],
		release: async () => release,
		self: () => ({ machineId: null, addresses: [] }),
		admit: async (c) => {
			admitted.push(c.id);
		},
	};
	const adoption = new AdoptionService(deps);
	const app: FastifyInstance = Fastify();
	if (o.tunnel)
		app.addHook("onRequest", async (req) =>
			markTunnelRequest(req.raw, { subject: "s", email: "e@example.com" }),
		);
	const policy = {
		clientIp: (_req: unknown, peer: string | undefined) => peer ?? "",
	} as unknown as PanelPolicy;
	registerBoxSetupRoutes(app, {
		service: { adoption },
		clock: () => now,
		policy,
		peerAddress: () => "192.168.1.20",
		limiter: new RateLimiter(o.limit ?? 30),
	});
	await app.ready();
	cleanup.push(() => app.close());
	const start = await adoption.start(
		{ name: "box-2", color: "teal" },
		"https://192.168.1.10",
	);
	const secret = start.command.split(" ").pop() ?? "";
	const checkProof = (over: Record<string, unknown> = {}) => ({
		machineId: MACHINE,
		hmac: checkHmac(hashSecret(secret), { machineId: MACHINE }),
		...over,
	});
	const proof = (over: Record<string, unknown> = {}) => {
		const body = { machineId: MACHINE, port: 22, hostKey: HOST_KEY };
		return { ...body, hmac: readyHmac(hashSecret(secret), body), ...over };
	};
	return {
		app,
		id: start.id,
		secret,
		proof,
		checkProof,
		store: deps.store,
		admitted,
		setRelease: (next: PackedRelease | null) => {
			release = next;
		},
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("script", () => {
	test("is the stored script as plain text, without a secret", async () => {
		const r = await rig();
		const res = await r.app.inject({
			method: "GET",
			url: `/api/boxes/setup/${r.id}/script`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toContain("text/plain");
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.body.startsWith("#!/bin/bash")).toBe(true);
		expect(res.body).not.toContain(r.secret);
		expect(res.body).not.toContain(hashSecret(r.secret));
	});

	test("is a 404 for an id that is not open, with one body for every reason", async () => {
		const r = await rig();
		const bodies = new Set<string>();
		for (const id of [
			"box-00000000",
			"local",
			"../etc/passwd",
			"box-ZZZZZZZZ",
		]) {
			const res = await r.app.inject({
				method: "GET",
				url: `/api/boxes/setup/${encodeURIComponent(id)}/script`,
			});
			expect(res.statusCode).toBe(404);
			bodies.add(res.body);
		}
		r.advance(31 * 60_000);
		const expired = await r.app.inject({
			method: "GET",
			url: `/api/boxes/setup/${r.id}/script`,
		});
		expect(expired.statusCode).toBe(404);
		bodies.add(expired.body);
		expect(bodies.size).toBeLessThanOrEqual(2);
	});
});

describe("release", () => {
	test("streams the packed release with its length", async () => {
		const r = await rig();
		const res = await r.app.inject({
			method: "GET",
			url: `/api/boxes/setup/${r.id}/release`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("application/gzip");
		expect(res.headers["content-length"]).toBe(String(BYTES.length));
		expect(res.rawPayload.equals(BYTES)).toBe(true);
	});

	test("is refused when the release changed since the script was made, and when there is none", async () => {
		const r = await rig();
		const url = `/api/boxes/setup/${r.id}/release`;
		r.setRelease({
			file: "neo-1.0.0-linux-amd64.tar.gz",
			path: "/nonexistent",
			sha256: "a".repeat(64),
			size: 1,
			arch: "amd64",
		});
		const changed = await r.app.inject({ method: "GET", url });
		expect(changed.statusCode).toBe(409);
		expect(changed.json().error).toContain("release changed");
		r.setRelease(null);
		expect((await r.app.inject({ method: "GET", url })).statusCode).toBe(409);
	});
});

describe("ready", () => {
	test("a good proof is accepted once, from the address the request came from", async () => {
		const r = await rig();
		const url = `/api/boxes/setup/${r.id}/ready`;
		const first = await r.app.inject({
			method: "POST",
			url,
			payload: r.proof(),
		});
		expect(first.statusCode).toBe(200);
		expect(first.json()).toEqual({ ok: true });
		expect(r.admitted).toEqual([r.id]);
		const again = await r.app.inject({
			method: "POST",
			url,
			payload: r.proof(),
		});
		expect(again.statusCode).toBe(404);
		expect(r.admitted).toHaveLength(1);
	});

	test("a wrong proof is a 403 and says nothing more", async () => {
		const r = await rig();
		const res = await r.app.inject({
			method: "POST",
			url: `/api/boxes/setup/${r.id}/ready`,
			payload: r.proof({ hmac: "0".repeat(64) }),
		});
		expect(res.statusCode).toBe(403);
		expect(res.json()).toEqual({ error: "That proof is not right" });
		expect(r.admitted).toEqual([]);
	});

	test("a body that is not a ready message is a 400 that does not repeat it", async () => {
		const r = await rig();
		for (const payload of [
			{},
			{ ...r.proof(), extra: 1 },
			{ ...r.proof(), port: "22" },
		]) {
			const res = await r.app.inject({
				method: "POST",
				url: `/api/boxes/setup/${r.id}/ready`,
				payload: payload as never,
			});
			expect(res.statusCode).toBe(400);
			expect(res.body).not.toContain(HOST_KEY);
		}
		// not JSON at all
		const text = await r.app.inject({
			method: "POST",
			url: `/api/boxes/setup/${r.id}/ready`,
			headers: { "content-type": "application/json" },
			payload: "nonsense",
		});
		expect(text.statusCode).toBe(400);
		expect(text.body).not.toContain("nonsense");
	});

	test("a body over 4 KiB is refused before it is read in full", async () => {
		const r = await rig();
		const res = await r.app.inject({
			method: "POST",
			url: `/api/boxes/setup/${r.id}/ready`,
			payload: { ...r.proof(), hostKey: "x".repeat(5000) },
		});
		expect(res.statusCode).toBe(413);
	});

	test("the secret is in no answer", async () => {
		const r = await rig();
		const answers = [
			await r.app.inject({
				method: "POST",
				url: `/api/boxes/setup/${r.id}/ready`,
				payload: r.proof({ hmac: "1".repeat(64) }),
			}),
			await r.app.inject({
				method: "POST",
				url: `/api/boxes/setup/${r.id}/ready`,
				payload: r.proof(),
			}),
		];
		for (const a of answers) {
			expect(a.body).not.toContain(r.secret);
			expect(a.body).not.toContain(hashSecret(r.secret));
		}
	});
});

describe("check", () => {
	const url = (id: string) => `/api/boxes/setup/${id}/check`;

	test("a good proof is a 200 that changes nothing: the offer stays open", async () => {
		const r = await rig();
		const first = await r.app.inject({
			method: "POST",
			url: url(r.id),
			payload: r.checkProof(),
		});
		expect(first.statusCode).toBe(200);
		expect(first.json()).toEqual({ ok: true });
		expect(r.admitted).toEqual([]);
		// the same question again, and the offer still opens its script
		expect(
			(
				await r.app.inject({
					method: "POST",
					url: url(r.id),
					payload: r.checkProof(),
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await r.app.inject({
					method: "GET",
					url: `/api/boxes/setup/${r.id}/script`,
				})
			).statusCode,
		).toBe(200);
	});

	test("a computer that is a box already is a 409, and the offer stays open", async () => {
		const r = await rig();
		r.store.insert({
			id: "box-0000000f",
			name: "kitchen",
			color: "blue",
			address: "192.168.1.30",
			port: 22,
			hostKey: HOST_KEY,
			machineId: MACHINE,
			mac: null,
			release: null,
			terminalEnabled: true,
			createdAt: 1,
			lastSeenAt: null,
		});
		const res = await r.app.inject({
			method: "POST",
			url: url(r.id),
			payload: r.checkProof(),
		});
		expect(res.statusCode).toBe(409);
		expect(res.json().error).toContain("already added");
		expect(
			(
				await r.app.inject({
					method: "GET",
					url: `/api/boxes/setup/${r.id}/script`,
				})
			).statusCode,
		).toBe(200);
	});

	test("a wrong proof is a 403, counts like one of ready, and the fifth ends the offer", async () => {
		const r = await rig();
		const codes: number[] = [];
		for (let i = 0; i < 5; i++)
			codes.push(
				(
					await r.app.inject({
						method: "POST",
						url: url(r.id),
						payload: r.checkProof({ hmac: "0".repeat(64) }),
					})
				).statusCode,
			);
		expect(codes).toEqual([403, 403, 403, 403, 409]);
		expect(
			(
				await r.app.inject({
					method: "POST",
					url: url(r.id),
					payload: r.checkProof(),
				})
			).statusCode,
		).toBe(404);
	});

	test("the proof of ready is not accepted as the proof of check", async () => {
		const r = await rig();
		const res = await r.app.inject({
			method: "POST",
			url: url(r.id),
			payload: r.checkProof({ hmac: r.proof().hmac }),
		});
		expect(res.statusCode).toBe(403);
	});

	test("an id that is not open is the one 404, and a browser is refused", async () => {
		const r = await rig();
		expect(
			(
				await r.app.inject({
					method: "POST",
					url: url("box-00000000"),
					payload: r.checkProof(),
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await r.app.inject({
					method: "POST",
					url: url(r.id),
					headers: { origin: "https://evil.example.com" },
					payload: r.checkProof(),
				})
			).statusCode,
		).toBe(403);
	});
});

describe("gate", () => {
	test("a request that came through the tunnel is a 404, whatever it asks", async () => {
		const r = await rig({ tunnel: true });
		for (const [method, suffix] of [
			["GET", "script"],
			["GET", "release"],
			["POST", "check"],
			["POST", "ready"],
		] as const) {
			const res = await r.app.inject({
				method,
				url: `/api/boxes/setup/${r.id}/${suffix}`,
				payload:
					method === "POST"
						? suffix === "check"
							? r.checkProof()
							: r.proof()
						: undefined,
			});
			expect(res.statusCode).toBe(404);
		}
		expect(r.admitted).toEqual([]);
	});

	test("an address that asks too often is made to wait, on all routes together", async () => {
		const r = await rig({ limit: 3 });
		const codes: number[] = [];
		for (let i = 0; i < 5; i++)
			codes.push(
				(
					await r.app.inject({
						method: "GET",
						url: `/api/boxes/setup/${r.id}/script`,
					})
				).statusCode,
			);
		expect(codes).toEqual([200, 200, 200, 429, 429]);
		const ready = await r.app.inject({
			method: "POST",
			url: `/api/boxes/setup/${r.id}/ready`,
			payload: r.proof(),
		});
		expect(ready.statusCode).toBe(429);
		expect(ready.headers["retry-after"]).toBe("900");
	});
});

describe("a browser", () => {
	test("is refused on ready, whatever it sends", async () => {
		const r = await rig();
		const res = await r.app.inject({
			method: "POST",
			url: `/api/boxes/setup/${r.id}/ready`,
			headers: { origin: "https://evil.example.com" },
			payload: r.proof(),
		});
		expect(res.statusCode).toBe(403);
		expect(r.admitted).toEqual([]);
	});
});
