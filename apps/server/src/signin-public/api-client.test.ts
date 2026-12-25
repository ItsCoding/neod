import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { NeodUnavailable, SocketSignInApi } from "./api-client.js";

// The client against a neod that answers as the table of its internal socket says.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface Call {
	method: string;
	url: string;
	body: unknown;
}

async function neod(
	answer: (call: Call) => [status: number, body?: unknown],
	timeoutMs?: number,
) {
	const dir = mkdtempSync(join(tmpdir(), "signin-api-"));
	const socket = join(dir, "api.sock");
	const calls: Call[] = [];
	const server: Server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => {
			text += chunk;
		});
		req.on("end", () => {
			const call = {
				method: req.method ?? "",
				url: req.url ?? "",
				body: text ? JSON.parse(text) : undefined,
			};
			calls.push(call);
			const [status, body] = answer(call);
			if (status === 0) return; // never answers
			res.writeHead(status, { "content-type": "application/json" });
			res.end(body === undefined ? undefined : JSON.stringify(body));
		});
	});
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	const api = new SocketSignInApi(socket, timeoutMs);
	cleanup.push(async () => {
		api.close();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	});
	return { api, calls };
}

const account = {
	sub: "person-1",
	email: "sam@example.com",
	name: "Sam",
	preferred_username: "sam",
	groups: ["owner"],
};

describe("the public sign-in's side of neod's socket", () => {
	test("lookups: what is there, and null for what is not", async () => {
		const { api, calls } = await neod((call) => {
			if (call.url === "/account/person-1?client=app-1") return [200, account];
			if (call.url === "/record/Session/by-uid/u1")
				return [200, { payload: { uid: "u1" } }];
			return [404];
		});
		expect(await api.account("person-1", "app-1")).toEqual(account);
		expect(await api.account("person-2")).toBeNull();
		expect(await api.records.findByUid("Session", "u1")).toEqual({ uid: "u1" });
		expect(await api.records.find("Grant", "g1")).toBeNull();
		expect(await api.client("app-1")).toBeNull();
		expect(await api.config()).toBeNull();
		expect(calls.map((c) => c.url)).toEqual([
			"/account/person-1?client=app-1",
			"/account/person-2",
			"/record/Session/by-uid/u1",
			"/record/Grant/g1",
			"/client/app-1",
			"/config",
		]);
	});

	test("records: stored or full, consumed once, destroyed, revoked", async () => {
		const { api, calls } = await neod((call) => {
			if (call.method === "PUT")
				return [call.url.endsWith("/second") ? 429 : 204];
			if (call.url.endsWith("/consume"))
				return [call.url.includes("used") ? 409 : 204];
			return [204];
		});
		expect(
			await api.records.upsert("AccessToken", "first", { a: 1 }, 300),
		).toBe("stored");
		expect(await api.records.upsert("AccessToken", "second", {}, 300)).toBe(
			"full",
		);
		expect(await api.records.consume("AuthorizationCode", "fresh")).toBe(true);
		expect(await api.records.consume("AuthorizationCode", "used")).toBe(false);
		await api.records.destroy("Session", "s1");
		await api.records.revokeByGrantId("g1");
		expect(calls[0]).toEqual({
			method: "PUT",
			url: "/record/AccessToken/first",
			body: { payload: { a: 1 }, expiresIn: 300 },
		});
		expect(calls.slice(-2).map((c) => `${c.method} ${c.url}`)).toEqual([
			"DELETE /record/Session/s1",
			"DELETE /grant/g1",
		]);
	});

	test("a passkey: the options, the person, or why not", async () => {
		const { api, calls } = await neod((call) => {
			if (call.url === "/passkey/options")
				return [200, { options: { challenge: "c" } }];
			if (call.url === "/passkey/verify")
				return (call.body as { client: string }).client === "app-1"
					? [200, { sub: "person-1" }]
					: [403, { reason: "no-access" }];
			return [204];
		});
		expect(await api.passkeyOptions("i1")).toEqual({ challenge: "c" });
		const ask = { interaction: "i1", response: { id: "x" } };
		expect(await api.passkeyVerify({ ...ask, client: "app-1" })).toEqual({
			sub: "person-1",
		});
		expect(await api.passkeyVerify({ ...ask, client: "app-2" })).toEqual({
			reason: "no-access",
		});
		await api.event("limit-passkey");
		expect(calls.at(-1)).toEqual({
			method: "POST",
			url: "/event",
			body: { reason: "limit-passkey" },
		});
	});

	test("an id that is not a plain word is never put into an address", async () => {
		const { api, calls } = await neod(() => [200, account]);
		for (const id of ["../config", "a/b", "a?client=x", "..", ""]) {
			expect(await api.client(id), id).toBeNull();
			expect(await api.account(id), id).toBeNull();
			expect(await api.account("person-1", id), id).toBeNull();
			expect(await api.records.find("Grant", id), id).toBeNull();
			expect(await api.records.consume("AuthorizationCode", id), id).toBe(
				false,
			);
			await api.records.destroy("Session", id);
		}
		expect(calls).toEqual([]);
	});

	test("an answer that is not the agreed one, silence and no neod at all are one error", async () => {
		const broken = await neod(() => [200, { sub: "person-1", extra: true }]);
		await expect(broken.api.account("person-1")).rejects.toBeInstanceOf(
			NeodUnavailable,
		);
		const failing = await neod(() => [500]);
		await expect(failing.api.client("app-1")).rejects.toBeInstanceOf(
			NeodUnavailable,
		);
		await expect(failing.api.config()).rejects.toBeInstanceOf(NeodUnavailable);
		// an event is never a reason for a request to fail
		await failing.api.event("server-error");
		const silent = await neod(() => [0], 100);
		await expect(silent.api.client("app-1")).rejects.toBeInstanceOf(
			NeodUnavailable,
		);
		const gone = new SocketSignInApi("/nonexistent/neod.sock");
		await expect(gone.client("app-1")).rejects.toBeInstanceOf(NeodUnavailable);
		gone.close();
	});
});
