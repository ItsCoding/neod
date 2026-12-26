import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { typedSince, useFollowing, useMovedOn } from "./use-following";

type Form = { name: string; days: number };

function form(first: Form = { name: "box", days: 7 }) {
	return renderHook(({ server }) => useFollowing(server), {
		initialProps: { server: first },
	});
}

describe("a form that keeps its typed values beside the server's", () => {
	it("says that the server moved on, from the first thing typed until it is let go", () => {
		const { result, rerender } = renderHook(
			({ server, typed }) => useMovedOn(server, typed),
			{ initialProps: { server: 7, typed: false } },
		);
		rerender({ server: 8, typed: false });
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 8, typed: true });
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 9, typed: true });
		expect(result.current.movedOn).toBe(true);
		rerender({ server: 9, typed: false });
		rerender({ server: 9, typed: true });
		expect(result.current.movedOn).toBe(false);
	});

	function typing() {
		const view = renderHook(({ server, typed }) => useMovedOn(server, typed), {
			initialProps: { server: 7, typed: false },
		});
		view.rerender({ server: 7, typed: true });
		return view;
	}

	it("does not count its own save against what was typed while it ran", () => {
		const { result, rerender } = typing();
		// the server is read with what was saved before the save answers
		rerender({ server: 8, typed: true });
		act(() => result.current.saved(8));
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 9, typed: true });
		expect(result.current.movedOn).toBe(true);
	});

	it("nor where the server is read after the save answered", () => {
		const { result, rerender } = typing();
		act(() => result.current.saved(8));
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 8, typed: true });
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 9, typed: true });
		expect(result.current.movedOn).toBe(true);
	});

	it("nor where another change was already said when the save was sent", () => {
		const { result, rerender } = typing();
		rerender({ server: 9, typed: true });
		expect(result.current.movedOn).toBe(true);
		act(() => result.current.saved(8));
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 8, typed: true });
		expect(result.current.movedOn).toBe(false);
		rerender({ server: 10, typed: true });
		expect(result.current.movedOn).toBe(true);
	});

	it("says the next change after a save that leaves the server as it was", () => {
		const { result, rerender } = typing();
		act(() => result.current.saved(7));
		rerender({ server: 9, typed: true });
		expect(result.current.movedOn).toBe(true);
	});

	it("reads a record the same in any order of its keys", () => {
		const { result, rerender } = renderHook(
			({ server, typed }) => useMovedOn(server, typed),
			{ initialProps: { server: { a: 1, b: 2 }, typed: true } },
		);
		act(() => result.current.saved({ b: 3, a: 1 }));
		rerender({ server: { a: 1, b: 3 }, typed: true });
		expect(result.current.movedOn).toBe(false);
	});

	it("keeps of a record only what was typed after it was sent", () => {
		const sent: Record<string, string> = { a: "1", b: "2" };
		expect(typedSince({ a: "1", b: "3", c: "x" }, sent)).toEqual({
			b: "3",
			c: "x",
		});
		expect(typedSince(sent, sent)).toEqual({});
	});
});

describe("a form that starts from what the server holds", () => {
	it("follows the server while nothing is typed", () => {
		const { result, rerender } = form();
		rerender({ server: { name: "host", days: 7 } });
		expect(result.current.value).toEqual({ name: "host", days: 7 });
		expect(result.current.meanwhile).toBe(false);
	});

	it("keeps what is typed, shows the new value of the rest and says so", () => {
		const { result, rerender } = form();
		act(() => result.current.set((v) => ({ ...v, name: "my box" })));
		rerender({ server: { name: "host", days: 30 } });
		expect(result.current.value).toEqual({ name: "my box", days: 30 });
		expect(result.current.meanwhile).toBe(true);
		act(() => result.current.load());
		expect(result.current.value).toEqual({ name: "host", days: 30 });
		expect(result.current.meanwhile).toBe(false);
	});

	it("says nothing when the server holds the same as before, or what is typed", () => {
		const { result, rerender } = form();
		act(() => result.current.set((v) => ({ ...v, name: "host" })));
		rerender({ server: { name: "box", days: 7 } });
		expect(result.current.value.name).toBe("host");
		expect(result.current.meanwhile).toBe(false);
		rerender({ server: { name: "host", days: 7 } });
		expect(result.current.meanwhile).toBe(false);
	});

	it("takes the server's form of what was saved", () => {
		const { result, rerender } = form();
		act(() => result.current.set((v) => ({ ...v, name: "Host " })));
		const sent = result.current.value;
		act(() => result.current.saved(sent));
		rerender({ server: { name: "host", days: 7 } });
		expect(result.current.value).toEqual({ name: "host", days: 7 });
		expect(result.current.meanwhile).toBe(false);
	});

	it("shows what was saved until the server is read again", () => {
		const { result } = form();
		act(() => result.current.set((v) => ({ ...v, name: "Host " })));
		act(() =>
			result.current.saved(result.current.value, { name: "host", days: 7 }),
		);
		expect(result.current.value).toEqual({ name: "host", days: 7 });
	});

	it("keeps what was typed while the save ran, without a note about its own save", () => {
		const { result, rerender } = form();
		act(() => result.current.set((v) => ({ ...v, name: "host" })));
		const sent = result.current.value;
		act(() => result.current.set((v) => ({ ...v, name: "host two" })));
		act(() => result.current.saved(sent));
		rerender({ server: { name: "host", days: 7 } });
		expect(result.current.value.name).toBe("host two");
		expect(result.current.meanwhile).toBe(false);
	});

	it("takes neod's form of every field that was not typed in while the save ran", () => {
		const { result, rerender } = form();
		act(() => result.current.set((v) => ({ ...v, name: "Host " })));
		const sent = result.current.value;
		act(() => result.current.set((v) => ({ ...v, days: 8 })));
		act(() => result.current.saved(sent, { name: "host", days: 7 }));
		expect(result.current.value).toEqual({ name: "host", days: 8 });
		rerender({ server: { name: "host", days: 7 } });
		expect(result.current.value).toEqual({ name: "host", days: 8 });
		expect(result.current.meanwhile).toBe(false);
	});

	it("says nothing where only a field nobody typed in changed", () => {
		const { result, rerender } = form();
		act(() => result.current.set((v) => ({ ...v, name: "my box" })));
		rerender({ server: { name: "box", days: 30 } });
		expect(result.current.value).toEqual({ name: "my box", days: 30 });
		expect(result.current.meanwhile).toBe(false);
	});

	it("treats a value that is not an object as one field", () => {
		const { result, rerender } = renderHook(
			({ server }) => useFollowing(server),
			{ initialProps: { server: ["a"] } },
		);
		act(() => result.current.set(["a", "b"]));
		rerender({ server: ["c"] });
		expect(result.current.value).toEqual(["a", "b"]);
		expect(result.current.meanwhile).toBe(true);
	});
});
