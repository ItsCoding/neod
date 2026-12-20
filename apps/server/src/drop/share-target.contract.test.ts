import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type AppHarness,
	createAppHarness,
	ORIGIN,
} from "../../test/assistant-app.js";
import { dropItem } from "../db/schema.js";

// The PWA share target posts to /drop/share, but only the service worker in the browser answers it. The server must never handle
// that POST itself (a cookie-only cross-site POST would then add things to Drop); the data goes in through the normal upload.

let h: AppHarness;
beforeEach(async () => {
	h = await createAppHarness({ features: ["home"] });
});
afterEach(async () => {
	await h.close();
});

describe("POST /drop/share", () => {
	test("is not handled by the server, signed in or not", async () => {
		const session = await h.login();
		const body = Buffer.from(
			'--b\r\nContent-Disposition: form-data; name="text"\r\n\r\nhello\r\n--b--\r\n',
		);
		const headers = {
			"content-type": "multipart/form-data; boundary=b",
		};
		const signedIn = await h.app.inject({
			method: "POST",
			url: "/drop/share",
			headers: { ...session.headers(), ...headers },
			payload: body,
		});
		const anonymous = await h.app.inject({
			method: "POST",
			url: "/drop/share",
			headers: { origin: ORIGIN, ...headers },
			payload: body,
		});
		expect(signedIn.statusCode).toBe(404);
		expect(anonymous.statusCode).toBe(404);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});
});
