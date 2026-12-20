import { afterEach, describe, expect, it, vi } from "vitest";
import { readViewChoice, writeViewChoice } from "./view-choice";

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
});

describe("view choice", () => {
	it("defaults to the terminal and remembers the choice per session", () => {
		expect(readViewChoice("a")).toBe("terminal");
		writeViewChoice("a", "chat");
		expect(readViewChoice("a")).toBe("chat");
		expect(readViewChoice("b")).toBe("terminal");
		writeViewChoice("a", "terminal");
		expect(readViewChoice("a")).toBe("terminal");
	});

	it("ignores a stored value it does not know", () => {
		localStorage.setItem("neo.terminal.view.a", "weird");
		expect(readViewChoice("a")).toBe("terminal");
	});

	it("survives a storage that throws", () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		expect(readViewChoice("a")).toBe("terminal");
		expect(() => writeViewChoice("a", "chat")).not.toThrow();
	});
});
