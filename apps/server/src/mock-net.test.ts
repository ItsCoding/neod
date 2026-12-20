import { describe, expect, test } from "vitest";
import { findIcon } from "./desktop/icon-resolve.js";
import { mockIconGet } from "./mock-net.js";

const site = (port: number) => ({
	target: {
		host: "172.30.0.12",
		port,
		scheme: "http" as const,
		tlsInsecure: false,
	},
	ownHost: undefined,
});

describe("mockIconGet: sample icons for the mock host", () => {
	test("by port, so the Desktop shows both states: 3000 links an icon from its page, 3001 has /favicon.ico, 3002 has none", async () => {
		const asked: string[] = [];
		const get: typeof mockIconGet = async (target, path, options) => {
			asked.push(`${target.port}${path}`);
			return mockIconGet(target, path, options);
		};
		const linked = await findIcon(site(3000), get);
		const favicon = await findIcon(site(3001), get);
		const none = await findIcon(site(3002), get);
		expect(linked.icon?.kind).toBe("svg");
		expect(favicon.icon?.kind).toBe("svg");
		expect(none.icon).toBeNull();
		expect(asked).toContain("3000/static/icon.svg");
		expect(asked).toContain("3001/favicon.ico");
	});

	test("the same address always gets the same answer", async () => {
		const options = { maxBytes: 1, accept: "", timeoutMs: 1 };
		const a = await mockIconGet(site(3000).target, "/favicon.ico", options);
		const b = await mockIconGet(site(3000).target, "/favicon.ico", options);
		expect(a.body.equals(b.body)).toBe(true);
	});
});
