import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";

// No connection is made: what is asked of the gateway, and what is taken from its answer.

let asked: Record<string, unknown> | undefined;
let answer: "redirect" | "error" = "redirect";

vi.mock("node:https", () => ({
	request: (
		options: Record<string, unknown>,
		reply: (res: unknown) => void,
	) => {
		asked = options;
		const req = new EventEmitter() as EventEmitter & {
			end(): void;
			destroy(): void;
		};
		req.destroy = () => {};
		req.end = () => {
			queueMicrotask(() => {
				if (answer === "error") req.emit("error", new Error("refused"));
				else
					reply({
						statusCode: 302,
						headers: { location: "https://login.example.test/start?app=x" },
						destroy: () => {},
					});
			});
		};
		return req;
	},
}));

const { visitorRequest } = await import("./visitor.js");

describe("visitorRequest", () => {
	test("asks as a browser that opens the page and holds no cookie", async () => {
		answer = "redirect";
		await expect(
			visitorRequest("192.168.1.20", "nas.lab.example.test"),
		).resolves.toEqual({
			status: 302,
			location: "https://login.example.test/start?app=x",
		});
		expect(asked).toMatchObject({
			host: "192.168.1.20",
			port: 443,
			servername: "nas.lab.example.test",
			method: "GET",
			path: "/",
			headers: {
				host: "nas.lab.example.test",
				accept: "text/html",
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
			},
		});
		expect(Object.keys(asked?.headers as object)).not.toContain("cookie");
	});

	test("asks the path it is given", async () => {
		answer = "redirect";
		await visitorRequest("192.168.1.20", "nas.lab.example.test", "/api/");
		expect(asked).toMatchObject({ path: "/api/" });
	});

	test("says nothing came when the gateway does not answer", async () => {
		answer = "error";
		await expect(
			visitorRequest("192.168.1.20", "nas.lab.example.test"),
		).resolves.toBeNull();
	});
});
