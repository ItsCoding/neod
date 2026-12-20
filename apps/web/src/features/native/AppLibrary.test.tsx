import { type AppRef, defaultDesktopPrefs } from "@neo/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { buildRegistry } from "@/features/desktop/app-registry";
import { appsFor } from "@/features/desktop/builtin-apps";
import type { LauncherItem } from "@/features/desktop/Launcher";
import { mockViewport } from "@/test/media";
import { AppLibrary, type AppLibraryProps } from "./AppLibrary";

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"settings.backups",
	"notes",
] as const;

const prefs = defaultDesktopPrefs();
const entries = buildRegistry({
	apps: appsFor([...FEATURES]),
	prefs,
	url: { zone: null, panelOrigins: [], routes: [] },
	services: [
		{
			routeId: "aaaaaaaaaaaa",
			label: "wiki",
			title: "Wiki",
			origin: "https://wiki.lab.example.test",
			owner: { kind: "stack", name: "wiki" },
			auth: "neo",
			frame: "ok",
			checkedAt: null,
		},
	],
});

const newMachine: LauncherItem = {
	id: "action:machines:/machines/new",
	group: "Apps",
	label: "New machine",
	icon: "plus",
	kw: "Machines",
	sub: "Machines",
	run: vi.fn(),
};

function setup(over: Partial<AppLibraryProps> = {}) {
	const props: AppLibraryProps = {
		entries,
		prefs,
		pages: [newMachine],
		pins: ["builtin:docker"] as AppRef[],
		slotCount: 4,
		onOpen: vi.fn(),
		onEditDock: vi.fn(),
		onPinsChange: vi.fn(),
		...over,
	};
	render(
		<ToastProvider>
			<AppLibrary {...props} />
		</ToastProvider>,
	);
	return props;
}

beforeEach(() => {
	mockViewport(false);
	vi.mocked(newMachine.run).mockClear();
});

describe("AppLibrary", () => {
	it("lists the apps in groups, Backups included, web apps after the built-in ones", () => {
		setup();
		const groups = screen.getAllByRole("region");
		const titles = groups.map(
			(g) => within(g).getByRole("heading").textContent,
		);
		expect(titles).toEqual(["neod", "Services"]);
		const [builtin, web] = groups as [HTMLElement, HTMLElement];
		expect(
			within(builtin).getByRole("button", { name: "Backups" }),
		).toBeTruthy();
		expect(
			within(builtin).getByRole("button", { name: "Machines" }),
		).toBeTruthy();
		expect(within(web).getByRole("button", { name: "Wiki" })).toBeTruthy();
	});

	it("tapping an app opens it", async () => {
		const props = setup();
		await userEvent.click(screen.getByRole("button", { name: "Machines" }));
		expect(props.onOpen).toHaveBeenCalledWith("builtin:machines");
	});

	it("search narrows the apps and also finds pages of the launcher", async () => {
		setup();
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Search apps" }),
			"new mac",
		);
		expect(screen.queryByRole("button", { name: "Docker" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: /New machine/ }));
		expect(newMachine.run).toHaveBeenCalledOnce();
	});

	it("search for an app finds it", async () => {
		setup();
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Search apps" }),
			"wik",
		);
		expect(screen.getByRole("button", { name: "Wiki" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Machines" })).toBeNull();
	});

	it("marks pinned apps", () => {
		setup();
		expect(screen.getByRole("button", { name: "Docker" }).dataset.pinned).toBe(
			"true",
		);
		expect(
			screen.getByRole("button", { name: "Machines" }).dataset.pinned,
		).toBe("false");
	});

	it("Edit Dock leads to the dock's edit mode", async () => {
		const props = setup();
		await userEvent.click(screen.getByRole("button", { name: "Edit Dock" }));
		expect(props.onEditDock).toHaveBeenCalledOnce();
	});

	it("a right click offers the pin sheet and pins", async () => {
		const props = setup();
		fireEvent.contextMenu(screen.getByRole("button", { name: "Machines" }));
		await userEvent.click(
			within(screen.getByRole("dialog")).getByText("Pin to Dock"),
		);
		expect(props.onPinsChange).toHaveBeenCalledWith([
			"builtin:docker",
			"builtin:machines",
		]);
	});
});
