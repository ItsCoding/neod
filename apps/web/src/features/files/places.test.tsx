import type { FilePlace } from "@neo/shared";
import { fireEvent, screen, render as show } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { endDrag, FOLDER_TYPE, startDrag } from "./drag";
import { PlacesNav } from "./places";

const render = (ui: ReactElement) => show(ui, { wrapper: ToastProvider });

const places: FilePlace[] = [
	{ id: "home", label: "Home", path: "/home/neo", available: true },
	{ id: "host", label: "This host", path: "/", available: true },
	{ id: "shares", label: "Shares", path: "/mnt", available: false },
] as FilePlace[];

const own = (
	id: string,
	group: FilePlace["group"],
	label: string,
	over: Partial<FilePlace> = {},
): FilePlace => ({
	id,
	group,
	label,
	path: `/x/${id}`,
	kind: "yours",
	available: true,
	reason: null,
	as: "neo",
	detach: null,
	...over,
});

const grouped = [
	own("home", "favorites", "Home"),
	own("fav:1", "favorites", "Papers"),
	own("fav:2", "favorites", "Films"),
	own("share:media", "locations", "Media", {
		available: false,
		reason: "Disconnected",
		detach: { kind: "share", name: "media", connected: false },
	}),
	own("drive:1", "locations", "Stick", {
		detach: { kind: "drive", name: "Stick", connected: true },
	}),
	own("stacks", "apps", "Stacks"),
];

const actions = () => ({
	favorites: { add: vi.fn(), remove: vi.fn(), step: vi.fn() },
	shares: {
		busy: undefined,
		refused: null,
		recheck: vi.fn(async () => {}),
		dialog: null,
		connect: vi.fn(async () => {}),
		disconnect: vi.fn(async () => {}),
		eject: vi.fn(async () => {}),
	},
});

describe("the grouped places", () => {
	beforeEach(() => localStorage.clear());

	const show = () => {
		const made = actions();
		const onOpen = vi.fn();
		render(
			<PlacesNav
				places={grouped}
				current={undefined}
				onOpen={onOpen}
				favorites={made.favorites}
				shares={made.shares}
			/>,
		);
		return { ...made, onOpen };
	};
	const head = (name: string) => screen.getByRole("button", { name });
	const button = (name: string | RegExp) =>
		screen.queryByRole("button", { name });

	it("has Apps folded until it is opened, and keeps that on this device", () => {
		show();
		expect(head("Favorites").getAttribute("aria-expanded")).toBe("true");
		expect(head("Apps").getAttribute("aria-expanded")).toBe("false");
		expect(button("Stacks")).toBeNull();
		fireEvent.click(head("Apps"));
		expect(button("Stacks")).not.toBeNull();
		expect(
			JSON.parse(localStorage.getItem("neo.files.groups.open") ?? "{}").apps,
		).toBe(true);
	});

	it("greys a share that is not there, says why, and connects from its row", () => {
		const { onOpen, shares } = show();
		const media = button(/^Media/) as HTMLElement;
		expect(media.getAttribute("aria-disabled")).toBe("true");
		expect(media.textContent).toBe("MediaDisconnected");
		fireEvent.click(media);
		expect(onOpen).not.toHaveBeenCalled();
		fireEvent.click(head("Connect Media"));
		expect(shares.connect).toHaveBeenCalledWith(grouped[3]);
		fireEvent.click(head("Eject Stick"));
		expect(shares.eject).toHaveBeenCalledWith(grouped[4]);
	});

	it("removes a favorite, though never Home", () => {
		const { favorites } = show();
		expect(button("Remove Home from Favorites")).toBeNull();
		fireEvent.click(head("Remove Papers from Favorites"));
		expect(favorites.remove).toHaveBeenCalledWith({
			path: "/x/fav:1",
			label: "Papers",
		});
	});

	it("moves a favorite with Alt+Up and Alt+Down, and says where it is now", () => {
		const { favorites } = show();
		fireEvent.keyDown(head("Papers"), { key: "ArrowDown", altKey: true });
		expect(favorites.step).toHaveBeenCalledWith("/x/fav:1", 1);
		expect(screen.getByRole("status").textContent).toBe(
			"Papers is now 3 of 3 in Favorites",
		);
	});

	it("has the open machine in a group of its own", () => {
		const onOpenMachine = vi.fn();
		const made = actions();
		render(
			<PlacesNav
				places={grouped}
				current={undefined}
				onOpen={vi.fn()}
				favorites={made.favorites}
				shares={made.shares}
				open={{ label: "vm-web", onOpen: onOpenMachine }}
			/>,
		);
		expect(head("Machines").getAttribute("aria-expanded")).toBe("true");
		expect(head("vm-web").getAttribute("aria-current")).toBe("true");
		fireEvent.click(head("vm-web"));
		expect(onOpenMachine).toHaveBeenCalled();
	});

	it("takes a dragged folder into Favorites", () => {
		const { favorites } = show();
		startDrag({
			pane: "p",
			dir: "/y",
			names: ["new"],
			folders: ["/y/new"],
		});
		const dataTransfer = { types: [FOLDER_TYPE], getData: () => "" };
		fireEvent.dragOver(head("Favorites"), { dataTransfer });
		fireEvent.drop(head("Favorites"), { dataTransfer });
		expect(favorites.add).toHaveBeenCalledWith(["/y/new"], 3);
		endDrag();
	});
});

describe("PlacesNav", () => {
	it("uses the sidebar heading and row styles, with an icon before each place", () => {
		render(
			<PlacesNav places={places} current="/home/neo/docs" onOpen={vi.fn()} />,
		);
		const nav = screen.getByRole("navigation", { name: "Places" });
		expect(nav.querySelector(".nv-h .nv-title")?.textContent).toBe("Places");
		const home = screen.getByRole("button", { name: "Home" });
		expect(home.classList.contains("nv-i")).toBe(true);
		expect(home.classList.contains("on")).toBe(true);
		expect(home.getAttribute("aria-current")).toBe("true");
		expect(home.querySelector(".nv-l svg.i")).not.toBeNull();
		expect(
			(screen.getByRole("button", { name: "Shares" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("moves the focus between the places with Up and Down", () => {
		render(<PlacesNav places={places} current={undefined} onOpen={vi.fn()} />);
		const home = screen.getByRole("button", { name: "Home" });
		home.focus();
		fireEvent.keyDown(home, { key: "ArrowDown" });
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "This host" }),
		);
	});

	it("skips a place that is not available when moving with Up and Down", () => {
		const gap = [
			places[0],
			{ ...places[2], label: "Shares", available: false },
			{ ...places[1], label: "This host" },
		] as FilePlace[];
		render(<PlacesNav places={gap} current={undefined} onOpen={vi.fn()} />);
		const home = screen.getByRole("button", { name: "Home" });
		const host = screen.getByRole("button", { name: "This host" });
		home.focus();
		fireEvent.keyDown(home, { key: "ArrowDown" });
		expect(document.activeElement).toBe(host);
		fireEvent.keyDown(host, { key: "ArrowUp" });
		expect(document.activeElement).toBe(home);
	});
});
