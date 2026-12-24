import { describe, expect, it } from "vitest";
import { filesShortcut } from "./shortcut";

const press = (
	key: string,
	code: string,
	mods: Partial<{
		ctrlKey: boolean;
		metaKey: boolean;
		shiftKey: boolean;
		altKey: boolean;
	}> = { ctrlKey: true, shiftKey: true },
	mac = false,
) =>
	filesShortcut(
		{
			key,
			code,
			ctrlKey: false,
			metaKey: false,
			shiftKey: false,
			altKey: false,
			...mods,
		},
		mac,
	);

describe("filesShortcut", () => {
	it("is Ctrl+Shift+G and Ctrl+Shift+., Cmd on a Mac", () => {
		expect(press("G", "KeyG")).toBe("goto");
		expect(press(">", "Period")).toBe("hidden");
		// a German layout: Shift+. is ":"
		expect(press(":", "Period")).toBe("hidden");
		// a layout without Latin letters: the key is known by its place
		expect(press("П", "KeyG")).toBe("goto");
		expect(press("g", "KeyG", { metaKey: true, shiftKey: true }, true)).toBe(
			"goto",
		);
	});

	it("takes nothing else", () => {
		expect(press("g", "KeyG", { ctrlKey: true })).toBeUndefined();
		// Ctrl on a Mac is the shell's
		expect(
			press("G", "KeyG", { ctrlKey: true, shiftKey: true }, true),
		).toBeUndefined();
		// AltGr
		expect(
			press("G", "KeyG", { ctrlKey: true, altKey: true, shiftKey: true }),
		).toBeUndefined();
		// a Latin layout with another letter where G or . sit on a US keyboard
		expect(press("I", "KeyG")).toBeUndefined();
		expect(press("V", "Period")).toBeUndefined();
	});
});
