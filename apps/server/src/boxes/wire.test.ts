import { describe, expect, test } from "vitest";
import { panelBaseOf } from "./wire.js";

// The address a new box is told to reach this panel at.

const ALLOWED = [
	"http://192.168.1.10:8080",
	"https://neo.example.com",
	"http://localhost:8080",
	"http://127.0.0.1:8080",
	"http://[fd00::10]:8080",
];

describe("panelBaseOf", () => {
	test("is the origin of the page the owner is on, when it is one of the panel's own", () => {
		expect(
			panelBaseOf("http://192.168.1.10:8080", ALLOWED, "192.168.1.10", 8080),
		).toBe("http://192.168.1.10:8080");
		expect(
			panelBaseOf("https://neo.example.com", ALLOWED, "192.168.1.10", 8080),
		).toBe("https://neo.example.com");
		expect(panelBaseOf("http://[fd00::10]:8080", ALLOWED, null, 8080)).toBe(
			"http://[fd00::10]:8080",
		);
	});

	test("is the LAN address and port when the page is on a loopback name, which a box cannot reach", () => {
		for (const origin of ["http://localhost:8080", "http://127.0.0.1:8080"])
			expect(panelBaseOf(origin, ALLOWED, "192.168.1.10", 8080)).toBe(
				"http://192.168.1.10:8080",
			);
	});

	test("is the LAN address when there is no origin or a foreign one", () => {
		expect(panelBaseOf(undefined, ALLOWED, "192.168.1.10", 8080)).toBe(
			"http://192.168.1.10:8080",
		);
		expect(
			panelBaseOf("https://evil.example.org", ALLOWED, "192.168.1.10", 3000),
		).toBe("http://192.168.1.10:3000");
	});

	test("is nothing when no address can be told", () => {
		expect(panelBaseOf(undefined, ALLOWED, null, 8080)).toBeNull();
		expect(
			panelBaseOf("https://evil.example.org", ALLOWED, null, 8080),
		).toBeNull();
	});

	test("carries no path, user name or query into the command", () => {
		// a path is refused; a user name and a query are dropped
		const withPath = "https://neo.example.com/x";
		expect(panelBaseOf(withPath, [withPath], null, 8080)).toBeNull();
		for (const origin of [
			"https://user@neo.example.com",
			"https://neo.example.com/?a=b",
		])
			expect(panelBaseOf(origin, [origin], null, 8080)).toBe(
				"https://neo.example.com",
			);
	});
});
