import type { TerminalTarget } from "@neo/shared";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STOPPED_REASON } from "./new-session";
import { PlaceField } from "./PlaceField";
import { toPlaces } from "./place-model";

const TARGETS: TerminalTarget[] = [
	{ id: "host", label: "neo-host", kind: "host" },
	{ id: "web-01", label: "web-01", kind: "vm", state: "available" },
	{ id: "build-02", label: "build-02", kind: "vm", state: "stopped" },
	{ id: "c1", label: "jellyfin", kind: "container", stack: "media" },
	{ id: "c2", label: "sonarr", kind: "container", stack: "media" },
	{ id: "srv-00000001", label: "Backup server", kind: "server" },
];
const PLACES_LIST = toPlaces(TARGETS, {
	reasonOf: (t) => (t.state === "stopped" ? STOPPED_REASON : undefined),
});

const onChange = vi.fn();
const onWay = vi.fn();

function Field({ phone, start }: { phone?: boolean; start?: string }) {
	const [value, setValue] = useState(start ?? "host");
	return (
		<PlaceField
			places={PLACES_LIST}
			value={value}
			recent={["host", "web-01", "c1", "srv-00000001", "build-02", "gone"]}
			phone={phone === true}
			onChange={(id) => {
				onChange(id);
				setValue(id);
			}}
			onWay={onWay}
		/>
	);
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const field = () => screen.getByRole("button", { name: /^Where:/ });
const search = () => screen.getByRole("combobox", { name: "Search places" });
const active = () =>
	document.getElementById(search().getAttribute("aria-activedescendant") ?? "")
		?.textContent;
const options = () =>
	screen.getAllByRole("option").map((o) => o.querySelector("b")?.textContent);

describe("the place field", () => {
	it("shows the chosen place, and up to three places used before that can be taken", async () => {
		render(<Field />);
		expect(field().textContent).toBe("Where: neo-hostThis server");
		const recent = screen.getByRole("group", { name: "Last used" });
		// not the chosen one, not one that cannot be used, not one that is gone
		expect(
			within(recent)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["web-01", "jellyfin", "Backup server"]);
		await userEvent.click(
			within(recent).getByRole("button", { name: "web-01" }),
		);
		expect(onChange).toHaveBeenCalledWith("web-01");
		expect(field().textContent).toBe("Where: web-01Machine");
	});

	it("opens with the keyboard on the chosen place, moves with arrows, Home and End, and takes with Enter", async () => {
		render(<Field />);
		field().focus();
		await userEvent.keyboard("{Enter}");
		expect(document.activeElement).toBe(search());
		expect(active()).toContain("neo-host");
		await userEvent.keyboard("{ArrowDown}");
		expect(active()).toContain("web-01");
		await userEvent.keyboard("{ArrowUp}");
		expect(active()).toContain("neo-host");
		await userEvent.keyboard("{End}");
		expect(active()).toContain("build-02");
		await userEvent.keyboard("{Home}");
		expect(active()).toContain("neo-host");
		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(onChange).toHaveBeenCalledWith("web-01");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(document.activeElement).toBe(field());
	});

	it("gives the focus back on Escape and takes nothing", async () => {
		render(<Field />);
		await userEvent.click(field());
		await userEvent.keyboard("{ArrowDown}{Escape}");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(document.activeElement).toBe(field());
		expect(onChange).not.toHaveBeenCalled();
	});

	it("searches as the owner types and takes the first that can be used", async () => {
		render(<Field />);
		await userEvent.click(field());
		await userEvent.keyboard("media");
		expect(options()).toEqual(["jellyfin", "sonarr"]);
		await userEvent.keyboard("{Enter}");
		expect(onChange).toHaveBeenCalledWith("c1");
	});

	it("groups containers under their stack, and narrows to a kind with its count", async () => {
		render(<Field />);
		await userEvent.click(field());
		const media = screen.getByRole("group", { name: "media" });
		expect(within(media).getAllByRole("option")).toHaveLength(2);
		const kinds = screen.getByRole("group", { name: "Kind of place" });
		expect(
			within(kinds)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["All 6", "Hosts 1", "Machines 2", "Containers 2", "Servers 1"]);
		await userEvent.click(
			within(kinds).getByRole("button", { name: "Containers 2" }),
		);
		expect(options()).toEqual(["jellyfin", "sonarr"]);
		expect(document.activeElement).toBe(search());
	});

	it("says why a stopped machine cannot be taken and leads to where it is started", async () => {
		render(<Field />);
		await userEvent.click(field());
		const down = screen.getByRole("group", { name: "Not running" });
		const option = within(down).getByRole("option");
		expect(option.textContent).toContain(STOPPED_REASON);
		expect(option.textContent).toContain("Open the machine");
		await userEvent.click(option);
		expect(onWay).toHaveBeenCalledWith(
			expect.objectContaining({ id: "build-02" }),
		);
		expect(onChange).not.toHaveBeenCalled();
	});

	it("on the phone is a sheet with the last used places first and stacks that fold open", async () => {
		render(<Field phone />);
		await userEvent.click(field());
		const sheet = screen.getByRole("dialog", { name: "Where?" });
		const recent = within(sheet).getByRole("group", { name: "Last used" });
		expect(within(recent).getAllByRole("option").length).toBeGreaterThan(1);
		const fold = within(sheet).getByRole("option", { name: /^media/ });
		expect(fold.textContent).toContain("2 containers");
		expect(within(sheet).queryByRole("option", { name: /^sonarr/ })).toBeNull();
		await userEvent.click(fold);
		await userEvent.click(
			within(sheet).getByRole("option", { name: /^sonarr/ }),
		);
		expect(onChange).toHaveBeenCalledWith("c2");
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});
