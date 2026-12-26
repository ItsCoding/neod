import { renderHook } from "@testing-library/react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	approveIdOf,
	clearAsked,
	followApproval,
	useAskedApproval,
	watchForApprovalLinks,
} from "./approve-link";

afterEach(() => {
	act(() => clearAsked());
	window.history.replaceState(null, "", "/");
});

describe("links to the popup of a waiting browser", () => {
	it("knows its own links and no other", () => {
		expect(approveIdOf("/?approve=6f1d-1c52")).toBe("6f1d-1c52");
		for (const href of [
			"/",
			"/?approve=",
			"/?approve=a&b=1",
			"/settings?approve=a",
			"/home",
		])
			expect(approveIdOf(href), href).toBeNull();
	});

	it("asks for the popup when such a link is followed, and leaves every other link alone", () => {
		const { result } = renderHook(() => useAskedApproval());
		act(() => {
			expect(followApproval("/settings/sign-in")).toBe(false);
		});
		expect(result.current).toBeNull();
		act(() => {
			expect(followApproval("/?approve=abc")).toBe(true);
		});
		expect(result.current?.id).toBe("abc");
		const first = result.current?.nonce;
		// the same link again is a new ask: a popup that was closed comes back
		act(() => {
			followApproval("/?approve=abc");
		});
		expect(result.current?.nonce).not.toBe(first);
	});

	it("reads the address a push message opened, and takes it out of the address bar", () => {
		window.history.replaceState(null, "", "/?approve=abc");
		const { result } = renderHook(() => useAskedApproval());
		act(() => watchForApprovalLinks(window, undefined));
		expect(result.current?.id).toBe("abc");
		expect(window.location.pathname + window.location.search).toBe("/");
	});

	it("takes the service worker's word to a page that is open", () => {
		const listeners: ((event: { data: unknown }) => void)[] = [];
		const startMessages = vi.fn();
		const container = {
			addEventListener: (_: string, listener: (e: { data: unknown }) => void) =>
				listeners.push(listener),
			startMessages,
		};
		const { result } = renderHook(() => useAskedApproval());
		watchForApprovalLinks(window, container as never);
		expect(startMessages).toHaveBeenCalled();
		act(() => {
			for (const listener of listeners) {
				listener({ data: null });
				listener({ data: { type: "other", id: "x" } });
				listener({ data: { type: "neod:approve", id: 7 } });
			}
		});
		expect(result.current).toBeNull();
		act(() => {
			for (const listener of listeners)
				listener({ data: { type: "neod:approve", id: "abc" } });
		});
		expect(result.current?.id).toBe("abc");
	});
});
