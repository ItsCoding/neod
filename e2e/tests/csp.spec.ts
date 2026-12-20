import { expect, test } from "../fixtures/mock-server.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test("the login page loads only from its own origin and without CSP violations", async ({
	page,
	server,
}) => {
	const origin = new URL(server.baseURL).origin;
	const foreign: string[] = [];
	const violations: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).origin !== origin) foreign.push(request.url());
	});
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy")) {
			violations.push(message.text());
		}
	});

	// A fresh install opens setup instead of login, so make the owner first and then sign out.
	await firstRunSetup(page, server);
	// The shell is a lazy chunk: wait until it has rendered (the desktop's Dock or the phone's dock), so its first load is part of
	// what is checked below.
	await expect(
		page
			.getByRole("toolbar", { name: "Dock" })
			.or(page.getByRole("navigation", { name: "Dock" })),
	).toBeVisible();
	await page.context().clearCookies();
	await page.goto("/login");
	await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
	await page.evaluate(() => document.fonts.ready);

	// The bundled Geist faces are used by the page, so they must have come from this origin.
	const geistLoaded = await page.evaluate(
		() =>
			[...document.fonts].filter(
				(face) => face.family.includes("Geist") && face.status === "loaded",
			).length,
	);
	expect(geistLoaded).toBeGreaterThan(0);
	expect(foreign).toEqual([]);
	expect(violations).toEqual([]);
});
