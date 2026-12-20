import {
	type AppRef,
	type DesktopApp,
	type DesktopPrefs,
	defaultDesktopPrefs,
	type ServiceApp,
} from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DrawerActions } from "./AppDrawer";
import { buildRegistry } from "./app-registry";
import { appsFor } from "./builtin-apps";
import { CELL_H, CELL_W, DesktopIcons, rowsFor } from "./DesktopIcons";

const stacks = vi.hoisted(() => ({
	list: [] as { name: string; sleep?: { state: string } }[],
}));
vi.mock("@/features/docker/useStacks", () => ({
	useStacks: () => ({ stacks: stacks.list }),
}));
beforeEach(() => {
	stacks.list = [];
});

const WIKI: ServiceApp = {
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
};
const DOCS: DesktopApp = {
	id: "dddddddddddd",
	title: "Docs",
	url: "https://example.org/docs",
	icon: { kind: "builtin", name: "globe" },
	route: null,
	createdAt: 1,
	updatedAt: 1,
};
const apps = appsFor(["machines", "desktop", "desktop.services"]);

const withIcons = (
	icons: { ref: string; col: number; row: number }[],
): DesktopPrefs => {
	const p = defaultDesktopPrefs();
	p.placement.desktop = icons as never;
	return p;
};

function Harness({
	initial,
	actions,
	onPrefs,
}: {
	initial: DesktopPrefs;
	actions: DrawerActions;
	onPrefs?: (p: DesktopPrefs) => void;
}) {
	const [prefs, setPrefs] = useState(initial);
	const entries = buildRegistry({
		apps,
		services: [WIKI],
		custom: [DOCS],
		prefs,
		url: { zone: "lab.example.test", panelOrigins: [], routes: [] },
	});
	return (
		<DesktopIcons
			entries={entries}
			prefs={prefs}
			onPrefs={(next) => {
				setPrefs(next);
				onPrefs?.(next);
			}}
			rows={4}
			actions={actions}
		/>
	);
}
const actionsMock = () =>
	({
		launch: vi.fn(),
		openInTab: vi.fn(),
		add: vi.fn(),
		edit: vi.fn(),
		customize: vi.fn(),
		remove: vi.fn(),
		recheck: vi.fn(),
	}) satisfies DrawerActions;

describe("the icons on the desktop", () => {
	it("an app whose stack sleeps wears a moon", () => {
		stacks.list = [{ name: "wiki", sleep: { state: "asleep" } }];
		render(
			<Harness
				initial={withIcons([{ ref: "svc:aaaaaaaaaaaa", col: 0, row: 0 }])}
				actions={actionsMock()}
			/>,
		);
		const wiki = screen.getByRole("button", { name: "Wiki, on the desktop" });
		expect(wiki.querySelector("[aria-label=Asleep]")).not.toBeNull();
		expect(wiki.getAttribute("aria-describedby")).not.toBeNull();
	});

	it("sit on their grid cells; apps the registry no longer has are not shown", () => {
		render(
			<Harness
				initial={withIcons([
					{ ref: "svc:aaaaaaaaaaaa", col: 0, row: 0 },
					{ ref: "app:dddddddddddd", col: 2, row: 1 },
					{ ref: "svc:gone00000000", col: 3, row: 3 },
				])}
				actions={actionsMock()}
			/>,
		);
		const wiki = screen.getByRole("button", { name: "Wiki, on the desktop" });
		const docs = screen.getByRole("button", { name: "Docs, on the desktop" });
		expect(wiki.parentElement?.style.left).toBe("14px");
		expect(wiki.parentElement?.style.top).toBe("14px");
		expect(docs.parentElement?.style.left).toBe(`${14 + 2 * CELL_W}px`);
		expect(docs.parentElement?.style.top).toBe(`${14 + CELL_H}px`);
		expect(screen.getAllByRole("button")).toHaveLength(2);
	});

	it("a double-click or Enter starts the app; one click does not", async () => {
		const user = userEvent.setup();
		const actions = actionsMock();
		render(
			<Harness
				initial={withIcons([{ ref: "svc:aaaaaaaaaaaa", col: 0, row: 0 }])}
				actions={actions}
			/>,
		);
		const wiki = screen.getByRole("button", { name: "Wiki, on the desktop" });
		await user.click(wiki);
		expect(actions.launch).not.toHaveBeenCalled();
		await user.dblClick(wiki);
		expect(actions.launch).toHaveBeenCalledTimes(1);
		wiki.focus();
		await user.keyboard("{Enter}");
		expect(actions.launch).toHaveBeenCalledTimes(2);
	});

	it("the menu opens it in a tab, edits a custom app, customizes a detected one and removes the icon", async () => {
		const user = userEvent.setup();
		const actions = actionsMock();
		const seen: DesktopPrefs[] = [];
		render(
			<Harness
				initial={withIcons([
					{ ref: "svc:aaaaaaaaaaaa", col: 0, row: 0 },
					{ ref: "app:dddddddddddd", col: 1, row: 0 },
				])}
				actions={actions}
				onPrefs={(p) => seen.push(p)}
			/>,
		);
		fireEvent.contextMenu(
			screen.getByRole("button", { name: "Wiki, on the desktop" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Open in new tab" }),
		);
		expect(actions.openInTab).toHaveBeenCalledOnce();

		fireEvent.contextMenu(
			screen.getByRole("button", { name: "Wiki, on the desktop" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Rename or change icon…" }),
		);
		expect(actions.customize).toHaveBeenCalledOnce();

		fireEvent.contextMenu(
			screen.getByRole("button", { name: "Docs, on the desktop" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Edit…" }));
		expect(actions.edit).toHaveBeenCalledOnce();

		fireEvent.contextMenu(
			screen.getByRole("button", { name: "Docs, on the desktop" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Remove from desktop" }),
		);
		expect(seen.at(-1)?.placement.desktop.map((d) => d.ref)).toEqual([
			"svc:aaaaaaaaaaaa",
		]);
		expect(
			screen.queryByRole("button", { name: "Docs, on the desktop" }),
		).toBeNull();
	});

	it("dragging moves an icon to the cell it was dropped on; a click without movement moves nothing", () => {
		const seen: DesktopPrefs[] = [];
		render(
			<Harness
				initial={withIcons([{ ref: "svc:aaaaaaaaaaaa", col: 0, row: 0 }])}
				actions={actionsMock()}
				onPrefs={(p) => seen.push(p)}
			/>,
		);
		const wiki = screen.getByRole("button", { name: "Wiki, on the desktop" });
		fireEvent.pointerDown(wiki, { button: 0, clientX: 20, clientY: 20 });
		fireEvent.pointerUp(wiki, { clientX: 20, clientY: 20 });
		expect(seen).toEqual([]);

		fireEvent.pointerDown(wiki, { button: 0, clientX: 20, clientY: 20 });
		fireEvent.pointerMove(wiki, {
			clientX: 20 + 2 * CELL_W,
			clientY: 20 + CELL_H,
		});
		fireEvent.pointerUp(wiki, {
			clientX: 20 + 2 * CELL_W,
			clientY: 20 + CELL_H,
		});
		expect(seen.at(-1)?.placement.desktop).toEqual([
			{ ref: "svc:aaaaaaaaaaaa" as AppRef, col: 2, row: 1 },
		]);
	});

	it("a drop below the last row lands on the last row, to the left of the screen on the first column", () => {
		const seen: DesktopPrefs[] = [];
		render(
			<Harness
				initial={withIcons([{ ref: "svc:aaaaaaaaaaaa", col: 1, row: 0 }])}
				actions={actionsMock()}
				onPrefs={(p) => seen.push(p)}
			/>,
		);
		const wiki = screen.getByRole("button", { name: "Wiki, on the desktop" });
		fireEvent.pointerDown(wiki, { button: 0, clientX: 0, clientY: 0 });
		fireEvent.pointerMove(wiki, { clientX: -900, clientY: 5000 });
		fireEvent.pointerUp(wiki, { clientX: -900, clientY: 5000 });
		expect(seen.at(-1)?.placement.desktop[0]).toMatchObject({ col: 0, row: 3 });
	});
});

describe("rowsFor", () => {
	it("is how many icon rows fit, at least one", () => {
		expect(rowsFor(700)).toBe(Math.floor((700 - 14) / CELL_H));
		expect(rowsFor(10)).toBe(1);
	});
});
