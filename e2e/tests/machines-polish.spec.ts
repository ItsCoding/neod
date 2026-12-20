import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, phoneDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

// 2c.4: the deferred machines items of the M3 review, checked against the click dummy.

test("a stopped machine says when it last ran", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines");
	const frame = appFrame(page, "machines");
	// The mock seeds haos as stopped two days before its clock.
	const place = isMobile
		? frame.locator("article", { hasText: "haos" })
		: frame.getByRole("row", { name: /haos/ });
	await expect(place.getByText("Ran 2 d ago")).toBeVisible();
	if (isMobile) {
		// the running machines label the CPU number
		await expect(
			frame
				.locator("article", { hasText: "dev-debian-01" })
				.getByText(/\d+% CPU/),
		).toBeVisible();
	}
});

test("the capacity card stacks the disk bar: machines, other, free", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines");
	const bar = appFrame(page, "machines")
		.getByRole("region", { name: "Host capacity" })
		.getByRole("img", { name: /Machines/ });
	await expect(bar.locator("i")).toHaveCount(3);
	const widths = await bar
		.locator("i")
		.evaluateAll((items) =>
			items.map((i) => (i as HTMLElement).getBoundingClientRect().width),
		);
	const total = await bar.evaluate((el) => el.getBoundingClientRect().width);
	// 1.5 px gaps between the segments
	expect(widths.reduce((a, b) => a + b, 0)).toBeGreaterThan(total - 6);
	expect(widths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(total + 1);
});

test("the machine tabs sit under the hero card, and Snapshots shows its count", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/dev-debian-01");
	const frame = appFrame(page, "machines");
	const tab = frame.getByRole("tab", { name: /Snapshots/ });
	await expect(tab.getByText("2")).toBeVisible();
	const hero = frame.locator("section.hero");
	await expect(
		hero.getByRole("heading", { name: "dev-debian-01" }),
	).toBeVisible();
	const heroBox = await hero.boundingBox();
	const tabBox = await tab.boundingBox();
	// the strip follows the hero, not the other way round
	expect((tabBox?.y ?? 0) >= (heroBox?.y ?? 0) + (heroBox?.height ?? 0)).toBe(
		true,
	);
	if (!isMobile) {
		// the first tab label lines up with the inner edge of the hero card (its content box: inside the border and the padding)
		const first = frame.getByRole("tab", { name: "Overview" });
		const heroInnerLeft = await hero.evaluate((el) => {
			const style = getComputedStyle(el);
			return (
				el.getBoundingClientRect().left +
				Number.parseFloat(style.borderLeftWidth) +
				Number.parseFloat(style.paddingLeft)
			);
		});
		const labelLeft = await first.evaluate((el) => {
			const range = document.createRange();
			range.selectNodeContents(el);
			return range.getBoundingClientRect().left;
		});
		expect(Math.abs(labelLeft - heroInnerLeft)).toBeLessThanOrEqual(2);
		// the underline of the strip spans the whole column, edge to edge with the hero card (G2-2 A1 M-b)
		const strip = frame.getByRole("tablist").first();
		const stripBox = await strip.boundingBox();
		expect(
			Math.abs((stripBox?.x ?? 0) - (heroBox?.x ?? 0)),
		).toBeLessThanOrEqual(1);
		expect(
			Math.abs(
				(stripBox?.x ?? 0) +
					(stripBox?.width ?? 0) -
					((heroBox?.x ?? 0) + (heroBox?.width ?? 0)),
			),
		).toBeLessThanOrEqual(1);
	}
});

test("on a phone the wizard is a screen of the app with a pinned footer", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "phone only");
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/new");
	const frame = appFrame(page, "machines");
	const card = frame.getByRole("region", { name: "New machine" });
	await expect(card).toBeVisible();
	// the card fills the app's content area: the width of the frame and the height from under the navigation bar down to
	// the dock (inside the area's own padding)
	const area = await card.evaluate((el) => {
		const scroll = el.closest(".nx-scroll") as HTMLElement;
		const rect = scroll.getBoundingClientRect();
		const style = getComputedStyle(scroll);
		const pad = (side: string) =>
			Number.parseFloat(style.getPropertyValue(`padding-${side}`));
		return {
			x: rect.x + pad("left"),
			y: rect.y + pad("top"),
			width: rect.width - pad("left") - pad("right"),
			height: rect.height - pad("top") - pad("bottom"),
		};
	});
	const box = await card.boundingBox();
	expect(Math.abs((box?.x ?? 0) - area.x)).toBeLessThanOrEqual(2);
	expect(Math.abs((box?.y ?? 0) - area.y)).toBeLessThanOrEqual(2);
	expect(Math.abs((box?.width ?? 0) - area.width)).toBeLessThanOrEqual(2);
	expect(Math.abs((box?.height ?? 0) - area.height)).toBeLessThanOrEqual(2);
	// the area spans the phone's width and ends at the dock
	const frameBox = await frame.boundingBox();
	const dockBox = await phoneDock(page).boundingBox();
	expect(frameBox?.x).toBe(0);
	expect(frameBox?.width).toBe(page.viewportSize()?.width);
	expect(
		Math.abs((frameBox?.y ?? 0) + (frameBox?.height ?? 0) - (dockBox?.y ?? 0)),
	).toBeLessThanOrEqual(2);
	// the footer stays at the bottom of the card, above the dock, while the body can scroll
	const next = frame.getByRole("button", { name: "Next" });
	await expect(next).toBeVisible();
	const nextBefore = await next.boundingBox();
	const footerBox = await card.locator(".dlg-f").boundingBox();
	expect(
		Math.abs(
			(footerBox?.y ?? 0) +
				(footerBox?.height ?? 0) -
				((box?.y ?? 0) + (box?.height ?? 0)),
		),
	).toBeLessThanOrEqual(2);
	expect((nextBefore?.y ?? 0) + (nextBefore?.height ?? 0)).toBeLessThanOrEqual(
		dockBox?.y ?? 0,
	);
	await card
		.locator(".dlg-b")
		.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
	const nextAfter = await next.boundingBox();
	expect(nextAfter?.y).toBe(nextBefore?.y);
	// Cancel leaves the wizard for the list of machines
	await frame.getByRole("link", { name: "Cancel" }).click();
	await expect(
		frame.getByRole("link", { name: "dev-debian-01" }).first(),
	).toBeVisible();
	await expect(frame.getByRole("region", { name: "New machine" })).toHaveCount(
		0,
	);
});
