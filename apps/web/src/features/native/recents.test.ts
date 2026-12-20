import type { AppRef } from "@neo/shared";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { pushRecent, RECENTS_KEY, RECENTS_MAX, useRecentApps } from "./recents";

const ref = (name: string) => `builtin:${name}` as AppRef;

describe("pushRecent", () => {
	it("puts the app at the front", () => {
		expect(pushRecent([ref("a"), ref("b")], ref("c"))).toEqual([
			ref("c"),
			ref("a"),
			ref("b"),
		]);
	});

	it("moves an app that is in the list to the front, without a duplicate", () => {
		expect(pushRecent([ref("a"), ref("b"), ref("c")], ref("c"))).toEqual([
			ref("c"),
			ref("a"),
			ref("b"),
		]);
		expect(pushRecent([ref("a")], ref("a"))).toEqual([ref("a")]);
	});

	it("keeps at most 12, dropping the oldest", () => {
		const list = Array.from({ length: 12 }, (_, i) => ref(`app${i}`));
		const next = pushRecent(list, ref("fresh"));
		expect(next).toHaveLength(RECENTS_MAX);
		expect(next[0]).toBe(ref("fresh"));
		expect(next).not.toContain(ref("app11"));
	});

	it("does not change the list it is given", () => {
		const list = [ref("a")];
		pushRecent(list, ref("b"));
		expect(list).toEqual([ref("a")]);
	});

	it("has the key and the cap of spec 7.8", () => {
		expect(RECENTS_KEY).toBe("neo-recent-apps:v1");
		expect(RECENTS_MAX).toBe(12);
	});
});

describe("useRecentApps", () => {
	afterEach(() => localStorage.clear());

	it("starts empty", () => {
		expect(renderHook(() => useRecentApps()).result.current.recents).toEqual(
			[],
		);
	});

	it("touch adds the app to the front and stores the list for this device", () => {
		const { result } = renderHook(() => useRecentApps());
		act(() => result.current.touch(ref("machines")));
		act(() => result.current.touch(ref("docker")));
		expect(result.current.recents).toEqual([ref("docker"), ref("machines")]);
		expect(JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "null")).toEqual([
			ref("docker"),
			ref("machines"),
		]);
	});

	it("reads what an earlier visit stored", () => {
		localStorage.setItem(RECENTS_KEY, JSON.stringify([ref("notes")]));
		expect(renderHook(() => useRecentApps()).result.current.recents).toEqual([
			ref("notes"),
		]);
	});

	it("takes only valid refs out of the stored list, and caps it", () => {
		localStorage.setItem(
			RECENTS_KEY,
			JSON.stringify([
				ref("a"),
				42,
				"not a ref",
				{ x: 1 },
				...Array.from({ length: 20 }, (_, i) => ref(`n${i}`)),
			]),
		);
		const { recents } = renderHook(() => useRecentApps()).result.current;
		expect(recents[0]).toBe(ref("a"));
		expect(recents.every((r) => typeof r === "string")).toBe(true);
		expect(recents).not.toContain("not a ref");
		expect(recents.length).toBeLessThanOrEqual(RECENTS_MAX);
	});

	it("garbage in storage is an empty list", () => {
		localStorage.setItem(RECENTS_KEY, "{not json");
		expect(renderHook(() => useRecentApps()).result.current.recents).toEqual(
			[],
		);
		localStorage.setItem(RECENTS_KEY, JSON.stringify({ a: 1 }));
		expect(renderHook(() => useRecentApps()).result.current.recents).toEqual(
			[],
		);
	});

	it("unreadable storage is an empty list, and touch does not throw", () => {
		const get = Storage.prototype.getItem;
		const set = Storage.prototype.setItem;
		Storage.prototype.getItem = () => {
			throw new Error("blocked");
		};
		Storage.prototype.setItem = () => {
			throw new Error("blocked");
		};
		try {
			const { result } = renderHook(() => useRecentApps());
			expect(result.current.recents).toEqual([]);
			expect(() => act(() => result.current.touch(ref("a")))).not.toThrow();
			// still remembered for this page's lifetime
			expect(result.current.recents).toEqual([ref("a")]);
		} finally {
			Storage.prototype.getItem = get;
			Storage.prototype.setItem = set;
		}
	});

	it("two hooks of one page see each other's touches", () => {
		const a = renderHook(() => useRecentApps());
		const b = renderHook(() => useRecentApps());
		act(() => a.result.current.touch(ref("docker")));
		expect(b.result.current.recents).toEqual([ref("docker")]);
	});

	it("a storage event from another tab syncs the list", () => {
		const { result } = renderHook(() => useRecentApps());
		localStorage.setItem(RECENTS_KEY, JSON.stringify([ref("terminal")]));
		act(() => {
			window.dispatchEvent(new StorageEvent("storage", { key: RECENTS_KEY }));
		});
		expect(result.current.recents).toEqual([ref("terminal")]);
	});

	it("a storage event for another key changes nothing", () => {
		const { result } = renderHook(() => useRecentApps());
		act(() => result.current.touch(ref("a")));
		act(() => {
			window.dispatchEvent(
				new StorageEvent("storage", { key: "something-else" }),
			);
		});
		expect(result.current.recents).toEqual([ref("a")]);
	});
});
