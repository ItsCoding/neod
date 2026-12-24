import type { FilePlace } from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { type Platform, useDesktopKeyboard } from "../desktop/keyboard";
import { PlacesNav } from "./places";

// The keys of the Files app under the desktop's own key handler, which sees every key first and swallows what it takes.

const place = (id: string, label: string, group: FilePlace["group"]) =>
	({
		id,
		group,
		label,
		path: `/x/${id}`,
		kind: "yours",
		available: true,
		reason: null,
		as: "neo",
		detach: null,
	}) as FilePlace;

function Desktop({
	platform,
	onAction,
	onKey,
	step,
}: {
	platform: Platform;
	onAction: (action: unknown) => void;
	onKey: (key: string) => void;
	step: (path: string, by: 1 | -1) => void;
}) {
	useDesktopKeyboard({
		platform,
		capture: () => false,
		onAction,
		onRelease: () => {},
	});
	return (
		<>
			<PlacesNav
				places={[
					place("home", "Home", "favorites"),
					place("papers", "Papers", "favorites"),
					place("media", "Media", "locations"),
				]}
				current={undefined}
				onOpen={() => {}}
				favorites={{ add: () => {}, remove: () => {}, step }}
			/>
			<button type="button" onKeyDown={(event) => onKey(event.key)}>
				a row
			</button>
		</>
	);
}

describe.each<Platform>(["mac", "other"])("on the desktop (%s)", (platform) => {
	beforeEach(() => localStorage.clear());
	const show = () => {
		const spies = { onAction: vi.fn(), onKey: vi.fn(), step: vi.fn() };
		render(<Desktop platform={platform} {...spies} />, {
			wrapper: ToastProvider,
		});
		return spies;
	};
	const press = (name: string, init: KeyboardEventInit) =>
		fireEvent.keyDown(screen.getByRole("button", { name }), init);

	it("Alt+Up and Alt+Down move a favorite and do not open the overview", () => {
		const { onAction, step } = show();
		press("Papers", { key: "ArrowUp", code: "ArrowUp", altKey: true });
		expect(step).toHaveBeenLastCalledWith("/x/papers", -1);
		press("Home", { key: "ArrowDown", code: "ArrowDown", altKey: true });
		expect(step).toHaveBeenLastCalledWith("/x/home", 1);
		expect(onAction).not.toHaveBeenCalled();
	});

	it("beside the favorites the key is the desktop's", () => {
		const { onAction, step } = show();
		press("Media", { key: "ArrowUp", code: "ArrowUp", altKey: true });
		expect(onAction).toHaveBeenCalledWith({ type: "overview", open: true });
		expect(step).not.toHaveBeenCalled();
	});

	const mod = platform === "mac" ? { metaKey: true } : { ctrlKey: true };
	it.each<[string, KeyboardEventInit]>([
		["Go to folder", { key: "G", code: "KeyG", shiftKey: true, ...mod }],
		["hidden files", { key: ":", code: "Period", shiftKey: true, ...mod }],
		["split", { key: "\\", code: "Backslash", ...mod }],
		// where the backslash is typed with Option or AltGr
		["split", { key: "\\", code: "Digit7", altKey: true, ...mod }],
		["save", { key: "s", code: "KeyS", ...mod }],
		["tick all", { key: "a", code: "KeyA", ...mod }],
		["tick rows", { key: "ArrowDown", code: "ArrowDown", shiftKey: true }],
		["move", { key: "ArrowUp", code: "ArrowUp" }],
		["open or close a folder", { key: "ArrowLeft", code: "ArrowLeft" }],
		["rename", { key: "F2", code: "F2" }],
		["delete", { key: "Delete", code: "Delete" }],
	])("the Files key for %s reaches Files (%o)", (_what, init) => {
		const { onAction, onKey } = show();
		press("a row", init);
		expect(onKey).toHaveBeenCalledWith(init.key);
		expect(onAction).not.toHaveBeenCalled();
	});
});
