import type { Page } from "@playwright/test";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	type MockServer,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, openFromDock } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// The App Store on the mock host: the catalog is neo's test templates (@neo/catalog), the home name is a gateway name of the
// fake Cloudflare zone, so the server is set up with names.
test.use({ serverEnv: { NEO_FEATURES: DOCKER_FEATURES } });

const store = (page: Page) => appFrame(page, "store");
const next = (page: Page) =>
	store(page).getByRole("button", { name: "Continue" }).click();

/** From the dock: the Dock's own icon on the desktop, "All apps" on the phone. */
async function openStore(page: Page, server: MockServer) {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await page.goto("/desktop");
	if ((page.viewportSize()?.width ?? 0) < 700) {
		await openFromDock(page, "All apps");
		await page.getByRole("button", { name: /^App Store/ }).click();
	} else {
		await page
			.getByRole("toolbar", { name: "Dock" })
			.getByRole("button", { name: "App Store", exact: true })
			.click();
	}
	await expect(store(page)).toBeVisible();
}

test("install an app with a folder and a home address, then find it in the store and in Docker", async ({
	page,
	server,
}) => {
	await openStore(page, server);

	// Search finds it; its page says what it is.
	await store(page).getByRole("searchbox").first().fill("photo gallery");
	await store(page)
		.getByRole("link", { name: /Demo Gallery/ })
		.click();
	await expect(
		store(page).getByText(/neod checks what the compose file asks for/),
	).toBeVisible();
	await store(page).getByRole("link", { name: "Get" }).click();

	// Settings: the required one.
	await store(page).getByLabel("Admin email").fill("me@example.org");
	await next(page);

	// Storage: the photos go to a folder, the rest stays in volumes.
	await expect(
		store(page).getByRole("heading", { name: "Where your files live" }),
	).toBeVisible();
	await next(page);

	// Addresses: a name at home.
	await store(page).getByRole("button", { name: "Add address" }).click();
	await next(page);

	// Review: what will be installed, then Install.
	for (const text of [
		// the phone folds the blueprint away: only what is on screen counts
		"demo-gallery.lab.example.test",
		"/srv/data/demo-gallery/gallery-photos",
		"2 volumes",
	])
		await expect(
			store(page).getByText(text).filter({ visible: true }).first(),
		).toBeVisible();
	await store(page)
		.getByRole("button", { name: "Install Demo Gallery" })
		.click();
	await expect(
		store(page).getByRole("heading", { name: "Demo Gallery is running" }),
	).toBeVisible({ timeout: 30_000 });

	// Installed in the store, and an ordinary stack in Docker.
	await gotoApp(page, "/store/installed");
	await expect(
		store(page).getByRole("link", { name: /Demo Gallery/ }),
	).toBeVisible();
	await gotoApp(page, "/docker/demo-gallery");
	await expect(
		appFrame(page, "docker").getByText("Running").first(),
	).toBeVisible();
});

test("an app with extra permissions installs only after the confirmation", async ({
	page,
	server,
}) => {
	await openStore(page, server);
	await gotoApp(page, "/store/app/coolify.docker-panel");
	await expect(
		store(page).getByText("Extra permissions").first(),
	).toBeVisible();
	await store(page).getByRole("link", { name: "Get" }).click();
	// no settings, no folders to choose, no address
	await next(page);
	await next(page);
	await next(page);

	const install = store(page).getByRole("button", {
		name: "Install Docker Panel",
	});
	await expect(store(page).getByText(/powers beyond a normal/)).toBeVisible();
	await expect(install).toBeDisabled();
	await store(page)
		.locator("label", {
			hasText: "I understand and want to give it this access",
		})
		.click();
	await expect(install).toBeEnabled();
	await install.click();
	await expect(
		store(page).getByRole("heading", { name: "Docker Panel is running" }),
	).toBeVisible({ timeout: 30_000 });
});

test("the details page shows the README with its pictures, asks no other site, and the categories have their own icons", async ({
	page,
	server,
}) => {
	// the browser never reaches a third party: every address it asks is this server's
	const foreign: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (
			!/^(localhost|127\.0\.0\.1)$/.test(url.hostname) &&
			url.protocol.startsWith("http")
		)
			foreign.push(request.url());
	});
	await openStore(page, server);
	await gotoApp(page, "/store/app/coolify.demo-gallery");
	await expect(
		store(page).getByRole("heading", { name: "About this app" }),
	).toBeVisible();
	await expect(
		store(page).getByText("It keeps your things on your own box."),
	).toBeVisible();
	const links = store(page).getByRole("list", { name: "Links" });
	await expect(
		links.getByRole("link", { name: /Source code/ }),
	).toHaveAttribute("href", "https://github.com/example/demo-gallery");
	await expect(
		links.getByRole("link", { name: /Catalog template/ }),
	).toHaveAttribute("target", "_blank");
	const gallery = store(page).getByRole("list", {
		name: "Pictures from the README",
	});
	await expect(gallery.getByRole("img")).toHaveCount(2);
	await expect
		.poll(async () =>
			gallery
				.getByRole("img")
				.first()
				.evaluate(
					(img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
				),
		)
		.toBe(true);
	await gallery.getByRole("button").first().click();
	const big = page.getByRole("dialog", { name: "Overview" }).getByRole("img");
	await expect(big).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);

	// categories: grouped, each with an icon of its own
	await gotoApp(page, "/store");
	const tiles = store(page).locator(".sto-cat");
	await expect(tiles.first()).toBeVisible();
	expect(await tiles.count()).toBeGreaterThan(1);
	const glyphs = await tiles
		.locator("svg")
		.evaluateAll((svgs) => svgs.map((svg) => svg.innerHTML));
	expect(new Set(glyphs).size).toBe(glyphs.length);
	expect(foreign).toEqual([]);
});
test("one Notes result, with a choice that follows the owner into the wizard", async ({
	page,
	server,
}) => {
	await openStore(page, server);
	const frame = store(page);
	await frame.getByRole("searchbox").first().fill("Synthetic store example");
	const tile = frame.getByRole("link", { name: /Notes/ });
	await expect(tile).toHaveCount(1);
	await tile.click();
	await expect(frame.getByText("From Runtipi")).toBeVisible();
	await frame.getByLabel("Source", { exact: true }).selectOption("casaos");
	await expect(frame.getByText("From CasaOS")).toBeVisible();
	await frame.getByRole("link", { name: "Get" }).click();
	await expect(frame.getByLabel("Casa title")).toBeVisible();
});
