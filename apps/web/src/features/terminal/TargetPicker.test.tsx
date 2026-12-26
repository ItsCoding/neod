import type { TerminalTarget } from "@neo/shared";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TargetPicker } from "./TargetPicker";
import type { Starter } from "./useNewSession";

vi.mock("./queries", () => ({
	useTerminalSettings: () => ({ settings: { templates: [] } }),
}));
vi.mock("@/components/ui/toast", () => ({ useToast: () => vi.fn() }));

const TARGETS: TerminalTarget[] = [
	{ id: "host", label: "neo-host", kind: "host" },
	{ id: "c1", label: "jellyfin", kind: "container", stack: "media" },
	{ id: "c2", label: "sonarr", kind: "container", stack: "media" },
];

const start = vi.fn(async () => ({ kind: "started" as const, id: "x" }));
const onDone = vi.fn();

function picker() {
	const starter = {
		targets: TARGETS,
		blockedOf: () => undefined,
		start,
		open: vi.fn(),
	} as unknown as Starter;
	render(
		<TargetPicker
			starter={starter}
			plus={{ target: "host", from: "last", label: "neo-host" }}
			onDone={onDone}
		/>,
	);
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("the arrow's menu", () => {
	const toContainers = () =>
		userEvent.click(screen.getByRole("option", { name: /Containers…/ }));

	it("opens the panel of the place field for the containers, and starts on the one picked there", async () => {
		picker();
		await toContainers();
		const search = screen.getByRole("combobox", { name: "Search places" });
		expect(document.activeElement).toBe(search);
		expect(screen.getByRole("group", { name: "media" })).toBeTruthy();
		expect(screen.queryByRole("option", { name: /^neo-host/ })).toBeNull();
		await userEvent.keyboard("sona{Enter}");
		expect(start).toHaveBeenCalledWith("c2");
		expect(onDone).toHaveBeenCalled();
	});

	it("goes back to the menu with Backspace in the empty search", async () => {
		picker();
		await toContainers();
		await userEvent.keyboard("{Backspace}");
		expect(
			screen.queryByRole("combobox", { name: "Search places" }),
		).toBeNull();
		expect(screen.getByRole("option", { name: /Containers…/ })).toBeTruthy();
		expect(start).not.toHaveBeenCalled();
	});
});
