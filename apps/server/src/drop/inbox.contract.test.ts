import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type AppHarness, createAppHarness } from "../../test/assistant-app.js";
import { createTokenService } from "../api-tokens/service.js";
import { dropItem } from "../db/schema.js";

// The inbox through the real app: the app-wide hooks (Host, Origin) are in the way, as they are for the Shortcut. A bearer without an
// Origin must pass them; a cookie session must not be able to use the route; and the tunnel must not reach it.

const B = "x-neo-boundary";
const body = Buffer.from(
	`--${B}\r\nContent-Disposition: form-data; name="text"\r\n\r\nfrom the shortcut\r\n--${B}--\r\n`,
);

let h: AppHarness;
beforeEach(async () => {
	h = await createAppHarness({ features: ["home"] });
});
afterEach(async () => {
	await h.close();
});

const make = (kind: "mcp" | "drop-upload") =>
	createTokenService(h.db, () => h.clock.now).create({
		name: `t-${kind}`,
		ceiling: "read",
		allowShell: false,
		lifetime: "none",
		kind,
	});

const post = (headers: Record<string, string>) =>
	h.app.inject({
		method: "POST",
		url: "/api/drop/inbox",
		headers: {
			"content-type": `multipart/form-data; boundary=${B}`,
			"x-neo-listener": "internal",
			...headers,
		},
		payload: body,
	});

describe("POST /api/drop/inbox through the app", () => {
	test("an upload-only token with no Origin keeps the text, an MCP token does not", async () => {
		const drop = make("drop-upload");
		const ok = await post({ authorization: `Bearer ${drop.token}` });
		expect(ok.statusCode).toBe(200);
		expect(h.db.select().from(dropItem).all()).toMatchObject([
			{ kind: "text", text: "from the shortcut", originBy: "owner" },
		]);
		const mcp = make("mcp");
		const refused = await post({ authorization: `Bearer ${mcp.token}` });
		expect(refused.statusCode).toBe(403);
		expect(h.db.select().from(dropItem).all()).toHaveLength(1);
	});

	test("a signed-in browser session is not a way in: without a bearer it is a 401", async () => {
		const owner = await h.login();
		const res = await post({
			cookie: owner.cookie,
			origin: "https://neo.test",
		});
		expect(res.statusCode).toBe(401);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("without the internal listener header, or from the tunnel listener, it is not there", async () => {
		const drop = make("drop-upload");
		const none = await h.app.inject({
			method: "POST",
			url: "/api/drop/inbox",
			headers: {
				"content-type": `multipart/form-data; boundary=${B}`,
				authorization: `Bearer ${drop.token}`,
			},
			payload: body,
		});
		expect(none.statusCode).toBe(404);
		const tunnel = await post({
			authorization: `Bearer ${drop.token}`,
			"x-neo-listener": "tunnel",
		});
		// The app-wide hook refuses a request that says it came through the tunnel listener.
		expect(tunnel.statusCode).toBe(403);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("the upload routes of the panel refuse a bearer token", async () => {
		const drop = make("drop-upload");
		const res = await h.app.inject({
			method: "POST",
			url: "/api/drop/upload/begin",
			headers: {
				authorization: `Bearer ${drop.token}`,
				origin: "https://neo.test",
				"content-type": "application/json",
			},
			payload: JSON.stringify({ name: "a", size: 1, kind: "file" }),
		});
		expect(res.statusCode).toBe(403);
	});
});
