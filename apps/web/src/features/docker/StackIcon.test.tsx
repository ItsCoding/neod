import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StackIcon } from "./StackIcon";

const icon = {
	kind: "own" as const,
	url: "/api/docker/stack-icon/abcdefghij12/own?v=0123456789ab",
};
const show = (over: Partial<Parameters<typeof StackIcon>[0]> = {}) =>
	render(<StackIcon stack={{ source: "inline", icon }} {...over} />).container;
const glyph = (el: HTMLElement) => el.querySelector("svg");

describe("StackIcon", () => {
	it("shows the picture the server picked, and no other address", () => {
		for (const size of ["sm", "md", "lg"] as const) {
			const images = show({ size }).querySelectorAll("img");
			expect(images).toHaveLength(1);
			expect(images[0]?.getAttribute("src")).toBe(icon.url);
			expect(images[0]?.getAttribute("alt")).toBe("");
		}
	});

	it("shows the glyph without an icon", () => {
		for (const stack of [
			{ source: "git" as const },
			{ source: "git" as const, icon: null },
		]) {
			const el = show({ stack });
			expect(el.querySelector("img")).toBeNull();
			expect(glyph(el)).not.toBeNull();
		}
	});

	it("falls back to the glyph when the picture cannot be loaded, and tries a new address", () => {
		const { container, rerender } = render(
			<StackIcon stack={{ source: "inline", icon }} />,
		);
		fireEvent.error(container.querySelector("img") as HTMLImageElement);
		expect(container.querySelector("img")).toBeNull();
		expect(glyph(container)).not.toBeNull();
		rerender(
			<StackIcon
				stack={{ source: "inline", icon: { ...icon, url: `${icon.url}2` } }}
			/>,
		);
		expect(container.querySelector("img")?.getAttribute("src")).toBe(
			`${icon.url}2`,
		);
	});
});
