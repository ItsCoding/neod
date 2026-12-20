import type { Locator, Page } from "@playwright/test";

/** The list entry of a stack: a table row on desktop, a card on the phone. */
export const stackEntry = (page: Page, name: string): Locator =>
	page
		.getByRole("row", { name: new RegExp(`\\b${name}\\b`) })
		.or(page.locator("article", { hasText: name }));

/** The New stack wizard is on screen: its step rail (a window) or "Step 1 of 5" (the phone). The title is the window's. */
export const wizardSteps = (page: Page): Locator =>
	page
		.locator('[data-app-frame="docker"]')
		.first()
		.getByRole("list", { name: "Progress" })
		.or(
			page
				.locator('[data-app-frame="docker"]')
				.first()
				.getByText("Step 1 of 5"),
		)
		.filter({ visible: true });
