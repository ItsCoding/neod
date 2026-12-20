import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	keyBytes,
	type Modifiers,
	NO_MODIFIERS,
	PhoneKeyBar,
	withModifiers,
} from "./PhoneKeyBar";

/** The bar with the modifier state its owner would keep. */
function Bar({
	onSend,
	disabled,
}: {
	onSend: (data: string) => void;
	disabled?: boolean;
}) {
	const [mods, setMods] = useState<Modifiers>(NO_MODIFIERS);
	return (
		<PhoneKeyBar
			onSend={onSend}
			mods={mods}
			onMods={setMods}
			disabled={disabled}
		/>
	);
}

describe("withModifiers", () => {
	it("makes control codes for letters and the characters up to underscore", () => {
		const ctrl = { ctrl: true, alt: false };
		expect(withModifiers("c", ctrl)).toBe("\x03");
		expect(withModifiers("A", ctrl)).toBe("\x01");
		expect(withModifiers("z", ctrl)).toBe("\x1a");
		expect(withModifiers("[", ctrl)).toBe("\x1b");
		expect(withModifiers("5", ctrl)).toBe("5");
	});

	it("prefixes ESC for Alt, after the control code for both", () => {
		expect(withModifiers("b", { ctrl: false, alt: true })).toBe("\x1bb");
		expect(withModifiers("d", { ctrl: true, alt: true })).toBe("\x1b\x04");
	});
});

describe("keyBytes", () => {
	it("sends Ctrl+C as 0x03 and Esc and Tab as themselves", () => {
		expect(keyBytes("ctrlc")).toBe("\x03");
		expect(keyBytes("esc")).toBe("\x1b");
		expect(keyBytes("tab")).toBe("\t");
	});

	it("sends arrows as CSI sequences", () => {
		expect(keyBytes("up")).toBe("\x1b[A");
		expect(keyBytes("down")).toBe("\x1b[B");
		expect(keyBytes("right")).toBe("\x1b[C");
		expect(keyBytes("left")).toBe("\x1b[D");
	});

	it("sends the symbols as typed", () => {
		expect(keyBytes("pipe")).toBe("|");
		expect(keyBytes("tilde")).toBe("~");
		expect(keyBytes("slash")).toBe("/");
		expect(keyBytes("dash")).toBe("-");
		expect(keyBytes("underscore")).toBe("_");
	});

	it("turns Ctrl and a letter into its control code", () => {
		expect(keyBytes("underscore", { ctrl: true, alt: false })).toBe("\x1f");
		expect(keyBytes("pipe", { ctrl: true, alt: false })).toBe("|");
	});

	it("prefixes ESC for Alt", () => {
		expect(keyBytes("pipe", { ctrl: false, alt: true })).toBe("\x1b|");
		expect(keyBytes("esc", { ctrl: false, alt: true })).toBe("\x1b\x1b");
	});

	it("carries the xterm modifier on arrows", () => {
		expect(keyBytes("left", { ctrl: true, alt: false })).toBe("\x1b[1;5D");
		expect(keyBytes("up", { ctrl: false, alt: true })).toBe("\x1b[1;3A");
		expect(keyBytes("right", { ctrl: true, alt: true })).toBe("\x1b[1;7C");
	});
});

describe("PhoneKeyBar", () => {
	it("emits the bytes of the key it was pressed for", async () => {
		const onSend = vi.fn();
		render(<Bar onSend={onSend} />);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Escape" }));
		await user.click(screen.getByRole("button", { name: "Tab" }));
		await user.click(screen.getByRole("button", { name: "Up arrow" }));
		await user.click(screen.getByRole("button", { name: "Control C" }));
		expect(onSend.mock.calls).toEqual([["\x1b"], ["\t"], ["\x1b[A"], ["\x03"]]);
	});

	it("keeps Ctrl on for the next key only", async () => {
		const onSend = vi.fn();
		render(<Bar onSend={onSend} />);
		const user = userEvent.setup();
		const ctrl = screen.getByRole("button", { name: "Ctrl" });
		await user.click(ctrl);
		expect(ctrl.getAttribute("aria-pressed")).toBe("true");
		await user.click(screen.getByRole("button", { name: "Left arrow" }));
		expect(onSend).toHaveBeenLastCalledWith("\x1b[1;5D");
		expect(ctrl.getAttribute("aria-pressed")).toBe("false");
		await user.click(screen.getByRole("button", { name: "Left arrow" }));
		expect(onSend).toHaveBeenLastCalledWith("\x1b[D");
	});

	it("toggles Alt off when pressed twice without a key", async () => {
		const onSend = vi.fn();
		render(<Bar onSend={onSend} />);
		const user = userEvent.setup();
		const alt = screen.getByRole("button", { name: "Alt" });
		await user.click(alt);
		await user.click(alt);
		expect(alt.getAttribute("aria-pressed")).toBe("false");
		await user.click(screen.getByRole("button", { name: "Pipe" }));
		expect(onSend).toHaveBeenLastCalledWith("|");
	});

	it("sends nothing and disables the keys when the device does not control", async () => {
		const onSend = vi.fn();
		render(<Bar onSend={onSend} disabled />);
		const esc = screen.getByRole("button", { name: "Escape" });
		expect((esc as HTMLButtonElement).disabled).toBe(true);
		await userEvent.setup().click(esc);
		expect(onSend).not.toHaveBeenCalled();
	});
});
