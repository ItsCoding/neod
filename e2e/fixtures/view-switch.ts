import type { Page } from "@playwright/test";
import { expect } from "./mock-server.ts";

/**
 * The Chat | Terminal switch of the phone header at the narrowest phones: both halves stand whole on the screen, a tap on
 * the middle of each reaches it, and each switches. No scrolling is done for them first.
 */
export async function bothHalvesTappable(page: Page): Promise<void> {
	const view = page.getByRole("group", { name: "View" });
	for (const width of [360, 390]) {
		await page.setViewportSize({ width, height: 780 });
		await expect(view).toBeVisible();
		for (const name of ["Chat", "Terminal"]) {
			const button = view.getByRole("button", { name, exact: true });
			const seen = await button.evaluate((el) => {
				const box = el.getBoundingClientRect();
				const hit = document.elementFromPoint(
					box.x + box.width / 2,
					box.y + box.height / 2,
				);
				return {
					left: box.left,
					right: box.right,
					hit: hit === el,
					// the label itself is not cut off
					whole: el.scrollWidth <= el.clientWidth,
				};
			});
			expect(seen.left, `${name} at ${width}`).toBeGreaterThanOrEqual(0);
			expect(seen.right, `${name} at ${width}`).toBeLessThanOrEqual(width);
			expect(seen.hit, `${name} at ${width}`).toBe(true);
			expect(seen.whole, `${name} at ${width}`).toBe(true);
		}
		for (const name of ["Terminal", "Chat", "Terminal"]) {
			const button = view.getByRole("button", { name, exact: true });
			await button.click();
			await expect(button).toHaveAttribute("aria-pressed", "true");
		}
	}
}
