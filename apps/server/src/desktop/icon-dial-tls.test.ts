import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, test, vi } from "vitest";

// The https dial of the icon search: what it hands to node:https. A fake request records the options and fails at once
// (no connection is made), so the test is about the certificate name and the Host header only.
const seen: Record<string, unknown>[] = [];
vi.mock("node:https", () => ({
	request: (options: Record<string, unknown>) => {
		seen.push(options);
		const req = new EventEmitter() as EventEmitter & {
			end: () => void;
			destroy: () => void;
		};
		req.end = () => queueMicrotask(() => req.emit("error", new Error("fake")));
		req.destroy = () => {};
		return req;
	},
}));

const { dialUpstream } = await import("./icon-resolve.js");

const dial = (extra: {
	tlsInsecure: boolean;
	serverName?: string | undefined;
}) =>
	dialUpstream(
		{ host: "10.0.0.5", port: 443, scheme: "https", ...extra },
		"/",
		{ maxBytes: 1000, accept: "*/*", timeoutMs: 1000 },
	).catch(() => undefined);

describe("dialUpstream over https: the name the certificate is checked for", () => {
	beforeEach(() => {
		seen.length = 0;
	});

	test("a server name is the certificate name and the Host", async () => {
		await dial({ tlsInsecure: false, serverName: "nas.example.com" });
		expect(seen[0]).toMatchObject({
			host: "10.0.0.5",
			servername: "nas.example.com",
			rejectUnauthorized: true,
			headers: { host: "nas.example.com:443" },
		});
	});

	test("without a server name the address is dialled and verified as before", async () => {
		await dial({ tlsInsecure: false });
		expect(seen[0]).toMatchObject({
			rejectUnauthorized: true,
			headers: { host: "10.0.0.5:443" },
		});
		expect(seen[0]).not.toHaveProperty("servername");
	});

	test("a self-signed device (tlsInsecure) is not verified and, as at the gateway, no name is sent", async () => {
		await dial({ tlsInsecure: true, serverName: "nas.example.com" });
		expect(seen[0]).toMatchObject({
			rejectUnauthorized: false,
			headers: { host: "10.0.0.5:443" },
		});
		expect(seen[0]).not.toHaveProperty("servername");
	});

	test("a server name that is not a host name is not sent", async () => {
		for (const bad of ["10.0.0.9", "a b", "x\r\nInjected: 1", ""]) {
			seen.length = 0;
			await dial({ tlsInsecure: false, serverName: bad });
			expect(seen[0]).not.toHaveProperty("servername");
			expect(seen[0]).toMatchObject({ headers: { host: "10.0.0.5:443" } });
		}
	});
});
