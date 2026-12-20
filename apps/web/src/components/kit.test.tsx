import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { axe } from "vitest-axe";
import { KIT_SECTIONS } from "@/components/kit-sections";
import { Dialog } from "@/components/ui/dialog";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";

// Contrast needs real layout and styles, and landmarks are the page shell's job (0a.12).
const check = (node: Element) =>
	axe(node, {
		rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
	});

describe.each(["dark", "light"] as const)("kit in the %s theme", (theme) => {
	describe.each([true, false])("desktop viewport: %s", (desktop) => {
		it.each(KIT_SECTIONS)(
			"$title has no axe violations",
			async ({ title, Body }) => {
				document.documentElement.dataset.theme = theme;
				mockViewport(desktop);
				const { container } = render(
					<ToastProvider>
						<main>
							<h1>Components</h1>
							<h2>{title}</h2>
							<Body />
						</main>
					</ToastProvider>,
				);
				expect((await check(container)).violations).toEqual([]);
			},
		);
	});

	it("has the hero card and the app sidebar sections, and they render their content", () => {
		document.documentElement.dataset.theme = theme;
		mockViewport(true);
		for (const [id, probe] of [
			[
				"hero",
				() => screen.getByRole("heading", { level: 1, name: "dev-debian-01" }),
			],
			[
				"sidebar",
				() => screen.getByRole("navigation", { name: "Docker sections" }),
			],
		] as const) {
			const section = KIT_SECTIONS.find((s) => s.id === id);
			if (!section) throw new Error(`${id} section missing`);
			const { Body } = section;
			const view = render(
				<ToastProvider>
					<Body />
				</ToastProvider>,
			);
			expect(probe()).toBeTruthy();
			view.unmount();
		}
	});

	it("an open dialog has no axe violations", async () => {
		document.documentElement.dataset.theme = theme;
		mockViewport(true);
		render(
			<Dialog
				defaultOpen
				title="Edit"
				subtitle="Details"
				footer={<button type="button">Save</button>}
			>
				<p>Body</p>
			</Dialog>,
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.getAttribute("data-size")).toBe("md");
		expect((await check(document.body)).violations).toEqual([]);
	});

	it.each([true, false])(
		"an open menu (desktop: %s) has no axe violations",
		async (desktop) => {
			document.documentElement.dataset.theme = theme;
			mockViewport(desktop);
			const sections = KIT_SECTIONS.find((s) => s.id === "overlays");
			if (!sections) throw new Error("overlays section missing");
			const { Body } = sections;
			render(
				<ToastProvider>
					<Body />
				</ToastProvider>,
			);
			await userEvent
				.setup()
				.click(screen.getByRole("button", { name: "Menu" }));
			expect(await screen.findByRole(desktop ? "menu" : "dialog")).toBeTruthy();
			expect((await check(document.body)).violations).toEqual([]);
		},
	);
});
