import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
	clearServicePaths,
	servicePathOf,
	setServicePath,
	useServicePath,
} from "./service-path";

afterEach(() => clearServicePaths());

describe("service-path", () => {
	it("remembers a safe path for a route", () => {
		setServicePath("abcdefghijkl", "/?folder=%2Fhome%2Fuser");
		expect(servicePathOf("abcdefghijkl")).toBe("/?folder=%2Fhome%2Fuser");
		expect(servicePathOf("zzzzzzzzzzzz")).toBeUndefined();
	});

	it("drops paths that are not safe next-paths", () => {
		for (const path of [
			"//evil.test/",
			"https://evil.test/",
			"x",
			"/\\evil",
			"/a\nb",
		])
			setServicePath("abcdefghijkl", path);
		expect(servicePathOf("abcdefghijkl")).toBeUndefined();
	});

	it("re-renders a window when its path is set, and not for another route's", () => {
		const { result } = renderHook(() => useServicePath("abcdefghijkl"));
		expect(result.current).toBeUndefined();
		act(() => setServicePath("zzzzzzzzzzzz", "/?folder=%2Ftmp"));
		expect(result.current).toBeUndefined();
		act(() => setServicePath("abcdefghijkl", "/?folder=%2Fsrv"));
		expect(result.current).toBe("/?folder=%2Fsrv");
	});

	it("has no path for no route", () => {
		const { result } = renderHook(() => useServicePath(null));
		expect(result.current).toBeUndefined();
	});
});
