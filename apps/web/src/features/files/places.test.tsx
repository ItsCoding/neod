import type { FilePlace } from "@neo/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlacesNav } from "./places";

const places: FilePlace[] = [
	{ id: "home", label: "Home", path: "/home/neo", available: true },
	{ id: "host", label: "This host", path: "/", available: true },
	{ id: "shares", label: "Shares", path: "/mnt", available: false },
] as FilePlace[];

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
