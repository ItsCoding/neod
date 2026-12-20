import { describe, expect, it } from "vitest";
import {
	AUTH_SIGNAL,
	createReticketLimiter,
	FRAME_ALLOW,
	FRAME_REFERRER_POLICY,
	FRAME_SANDBOX,
	isAuthSignal,
	RETICKET_WINDOW_MS,
} from "./webview-model";

describe("frame attributes (spec 5.6)", () => {
	it("the sandbox is exactly the specified set, with no top navigation", () => {
		expect(FRAME_SANDBOX.split(" ").sort()).toEqual(
			[
				"allow-downloads",
				"allow-forms",
				"allow-modals",
				"allow-popups",
				"allow-popups-to-escape-sandbox",
				"allow-same-origin",
				"allow-scripts",
			].sort(),
		);
		expect(FRAME_SANDBOX).not.toContain("top-navigation");
	});

	it("only the clipboard write and full screen are delegated, and the referrer is stripped", () => {
		expect(FRAME_ALLOW).toBe("clipboard-write; fullscreen");
		expect(FRAME_REFERRER_POLICY).toBe("no-referrer");
	});
});

describe("isAuthSignal", () => {
	const frame = {};
	const origin = "https://wiki.lab.example.test";
	const good = { source: frame, origin, data: { type: AUTH_SIGNAL } };

	it("believes the frame's own window, its exact origin and exactly the one message", () => {
		expect(isAuthSignal(good, frame, origin)).toBe(true);
	});

	it("ignores another window, another origin, a missing frame and every other payload", () => {
		expect(isAuthSignal({ ...good, source: {} }, frame, origin)).toBe(false);
		expect(isAuthSignal({ ...good, source: null }, frame, origin)).toBe(false);
		expect(isAuthSignal(good, null, origin)).toBe(false);
		expect(isAuthSignal(good, undefined, origin)).toBe(false);
		for (const other of [
			"https://evil.test",
			"https://wiki.lab.example.test:8443",
			"http://wiki.lab.example.test",
			"https://neo.lab.example.test",
			"null",
			"",
		])
			expect(
				isAuthSignal({ ...good, origin: other }, frame, origin),
				other,
			).toBe(false);
		for (const data of [
			null,
			undefined,
			"neo-svc-auth",
			42,
			[],
			[{ type: AUTH_SIGNAL }],
			{},
			{ type: "other" },
			{ type: AUTH_SIGNAL, extra: 1 },
			{ type: [AUTH_SIGNAL] },
			{ Type: AUTH_SIGNAL },
		])
			expect(isAuthSignal({ ...good, data }, frame, origin), String(data)).toBe(
				false,
			);
	});
});

describe("the re-ticket limiter (M5 carry-over m10)", () => {
	it("allows three with growing waits, then refuses until the window has passed", () => {
		let t = 1_000;
		const limiter = createReticketLimiter(() => t);
		expect(limiter.next()).toEqual({ allowed: true, delayMs: 0 });
		expect(limiter.next()).toEqual({ allowed: true, delayMs: 1_500 });
		expect(limiter.next()).toEqual({ allowed: true, delayMs: 4_000 });
		expect(limiter.next()).toEqual({ allowed: false });
		expect(limiter.next()).toEqual({ allowed: false });
		t += RETICKET_WINDOW_MS - 1;
		expect(limiter.next()).toEqual({ allowed: false });
		t += 1;
		expect(limiter.next()).toEqual({ allowed: true, delayMs: 0 });
	});

	it("reset forgets what was used (the owner pressed Try again)", () => {
		const limiter = createReticketLimiter(() => 0);
		for (let i = 0; i < 3; i++) limiter.next();
		expect(limiter.next().allowed).toBe(false);
		limiter.reset();
		expect(limiter.next()).toEqual({ allowed: true, delayMs: 0 });
	});
});
