import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlaceLinks } from "./place-links";

// Links are plain anchors here: the router is not part of this test.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, ...props }: { href: string }) => (
		// biome-ignore lint/a11y/useAnchorContent: the content comes in through props.children
		<a href={href} {...props} />
	),
}));

describe("PlaceLinks", () => {
	it("turns a named place into a link and keeps the rest of the sentence", () => {
		render(
			<p>
				<PlaceLinks text="Choose another share, or add it again in Disk › NAS shares." />
			</p>,
		);
		const link = screen.getByRole("link", { name: "Disk › NAS shares" });
		expect(link.getAttribute("href")).toBe("/disk/nas");
		expect(link.parentElement?.textContent).toBe(
			"Choose another share, or add it again in Disk › NAS shares.",
		);
	});

	it("leaves a sentence without a known place as plain text", () => {
		render(
			<p>
				<PlaceLinks text="Something odd happened." />
			</p>,
		);
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.getByText("Something odd happened.")).toBeTruthy();
	});
});
