import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCover } from "@/lib/signed-out";
import { sameScreen, useLeaveQuestion } from "./leave-question";

afterEach(() => setCover(null));

// A dialog that opened now would lie under the sign-in and still take the pointer from it.
describe("Back while the sign-in covers the screen", () => {
	it("keeps the screen without opening a question", () => {
		const stayed = vi.fn();
		const { result } = renderHook(() => useLeaveQuestion(() => true, stayed));
		setCover("signed-out");
		let answer: unknown;
		act(() => {
			answer = result.current.stay("/notes/n1", "/notes/n2");
		});
		expect(answer).toBe(true);
		expect(stayed).toHaveBeenCalledTimes(1);
		expect(result.current.question).toBeNull();
	});

	it("asks again once the cover is gone", () => {
		const { result } = renderHook(() =>
			useLeaveQuestion(() => true, vi.fn()),
		);
		setCover("signed-out");
		act(() => void result.current.stay("/notes/n1", "/notes/n2"));
		setCover(null);
		act(() => void result.current.stay("/notes/n1", "/notes/n2"));
		expect(result.current.question).not.toBeNull();
	});
});

describe("sameScreen: addresses that unmount nothing", () => {
	it.each([
		["/docker/web/compose", "/docker/web/compose?line=3"],
		["/maintenance/auto-update", "/maintenance/auto-update/stack%3Aweb"],
		["/maintenance/auto-update/stack%3Aweb", "/maintenance/auto-update"],
		// the chat a new chat's first file makes
		["/assistant", "/assistant/c9"],
		["/assistant/new", "/assistant/c9?plain=true"],
		// which instance of the terminal the window is says nothing about the form
		["/terminal/servers?server=a", "/terminal/servers?instance=1&server=a"],
	])("%s and %s", (from, to) => {
		expect(sameScreen(from, to)).toBe(true);
	});

	it.each([
		["/docker/web/compose", "/docker/web/settings"],
		["/docker/web/compose", "/docker"],
		["/notes/n1", "/notes/n2"],
		["/maintenance/auto-update", "/maintenance/changelogs"],
		["/assistant/memory", "/assistant"],
		["/assistant", "/assistant/rules"],
		["/assistant/c1", "/assistant/c2"],
		// the query says whose form is open
		["/terminal/servers?server=a", "/terminal/servers?server=b"],
		["/terminal/servers?server=a", "/terminal/servers"],
		["/terminal/servers?add=true", "/terminal/servers?server=a"],
	])("not %s and %s", (from, to) => {
		expect(sameScreen(from, to)).toBe(false);
	});
});
