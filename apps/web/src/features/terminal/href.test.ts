import { describe, expect, it } from "vitest";
import { instanceOf, terminalHref } from "./href";

describe("instanceOf", () => {
	it("accepts a short lower-case token", () => {
		expect(instanceOf("w1a2b3")).toBe("w1a2b3");
		expect(instanceOf("a".repeat(16))).toBe("a".repeat(16));
	});

	it.each([
		undefined,
		"",
		"A1",
		"a-b",
		"a".repeat(17),
		12,
		"../x",
		// the main window has no instance in its address: the word is its name in the tab lists only
		"main",
	])("drops %j", (value) => {
		expect(instanceOf(value)).toBeUndefined();
	});
});

describe("terminalHref", () => {
	it("leaves an address of the main window as it is", () => {
		expect(terminalHref("/terminal/abc")).toBe("/terminal/abc");
		expect(terminalHref("/terminal/new?command=a%20b", {})).toBe(
			"/terminal/new?command=a%20b",
		);
	});

	it("writes the instance first", () => {
		expect(
			terminalHref("/terminal/abc", { mode: "mirror", instance: "w1" }),
		).toBe("/terminal/abc?instance=w1&mode=mirror");
		expect(terminalHref("/terminal/abc?history=true", { instance: "w1" })).toBe(
			"/terminal/abc?instance=w1&history=true",
		);
	});

	it("writes flags and strings and leaves out what is undefined", () => {
		expect(
			terminalHref("/terminal/abc", {
				takeover: true,
				history: undefined,
				view: "chat",
			}),
		).toBe("/terminal/abc?takeover=true&view=chat");
		expect(
			terminalHref("/terminal/new", { target: "host", cwd: "/srv/app" }),
		).toBe("/terminal/new?target=host&cwd=%2Fsrv%2Fapp");
	});

	it("replaces an instance the address already has, or takes it away for the main window", () => {
		expect(
			terminalHref("/terminal/abc?instance=w9&history=true", {
				instance: "w1",
			}),
		).toBe("/terminal/abc?instance=w1&history=true");
		expect(
			terminalHref("/terminal/abc?instance=w9", { instance: undefined }),
		).toBe("/terminal/abc");
	});
});
