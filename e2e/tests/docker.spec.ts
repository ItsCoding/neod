import { stackEntry } from "../fixtures/docker.ts";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

test("the stacks list shows the five seeded stacks in their states", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	// The title is the window's (the phone's navigation bar), the sections are the sidebar's or the phone's pills.
	await expect(
		appFrame(page, "docker").getByRole("navigation", {
			name: "Docker sections",
		}),
	).toBeVisible();
	for (const name of [
		"jellyfin",
		"nextcloud",
		"vaultwarden",
		"immich",
		"tracker",
	]) {
		await expect(stackEntry(page, name)).toBeVisible();
	}
	await expect(stackEntry(page, "jellyfin")).toContainText("Running");
	await expect(stackEntry(page, "immich")).toContainText("Stopped");
	await expect(stackEntry(page, "tracker")).toContainText("Crash loop");
	// The crash loop is called out: above the list on desktop, inside the card on the phone.
	if (test.info().project.name === "phone") {
		await expect(stackEntry(page, "tracker")).toContainText("restarted");
	} else {
		await expect(
			page.getByRole("region", { name: "Stack needs attention" }),
		).toContainText("tracker is crash looping");
		// the table fits a window of the default size
		await expect
			.poll(() =>
				appFrame(page, "docker")
					.locator(".tbl-scroll")
					.evaluate((el) => el.scrollWidth - el.clientWidth),
			)
			.toBeLessThanOrEqual(0);
	}
});

test("search and the status filter narrow the list", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	await page.getByRole("searchbox", { name: "Search stacks" }).fill("cloud");
	await expect(stackEntry(page, "nextcloud")).toBeVisible();
	await expect(stackEntry(page, "jellyfin")).toHaveCount(0);
	await page.getByRole("searchbox", { name: "Search stacks" }).fill("");
	await page.getByRole("button", { name: "Stopped" }).click();
	await expect(stackEntry(page, "immich")).toBeVisible();
	await expect(stackEntry(page, "jellyfin")).toHaveCount(0);
});

test("stopping a stack from its menu runs the job and the list follows", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	await stackEntry(page, "vaultwarden")
		.getByRole("button", { name: "Actions for vaultwarden" })
		.click();
	await page
		.getByRole("menuitem", { name: /^Stop stack/ })
		.or(page.getByRole("button", { name: /^Stop stack/ }))
		.first()
		.click();
	await expect(stackEntry(page, "vaultwarden")).toContainText("Stopped", {
		timeout: 15_000,
	});
	// The state is the server's: a reload shows the same.
	await page.reload();
	await expect(stackEntry(page, "vaultwarden")).toContainText("Stopped");
});

test("the sub-navigation reaches containers, images, volumes and networks", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	const frame = appFrame(page, "docker");
	const nav = frame.getByRole("navigation", { name: "Docker sections" });
	for (const [name, marker] of [
		["Containers", frame.getByRole("searchbox", { name: "Search containers" })],
		["Images", frame.getByRole("searchbox", { name: "Search images" })],
		["Volumes", frame.getByRole("searchbox", { name: "Search volumes" })],
		["Networks", frame.getByRole("searchbox", { name: "Search networks" })],
		["Stacks", frame.getByRole("searchbox", { name: "Search stacks" })],
	] as const) {
		const link = nav.getByRole("link", { name });
		await link.click();
		// the section is the current one, in the same window, and its page is there
		await expect(link).toHaveAttribute("aria-current", "page");
		await expect(marker.first()).toBeVisible();
	}
	await expect(page.locator('[data-app-frame="docker"]')).toHaveCount(1);
});

test("a stack opens with a hero and its tabs and the crash loop shows its containers", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/tracker");
	const frame = appFrame(page, "docker");
	const hero = frame.locator(".hero");
	await expect(
		hero.getByRole("heading", { name: "tracker", level: 1 }),
	).toBeVisible();
	await expect(hero).toContainText("Crash loop");
	await expect(hero.getByRole("button", { name: "Redeploy" })).toBeVisible();
	const tabs = frame.getByRole("tablist", { name: "Stack sections" });
	await expect(tabs.getByRole("tab", { name: /Overview/ })).toBeVisible();
	await expect(frame.getByText("Crash loop").first()).toBeVisible();
	for (const tab of [
		"Compose",
		"Files",
		"Environment",
		"Storage",
		"Publishing",
		"Logs",
		"Deployments",
		"Settings",
	]) {
		const one = tabs.getByRole("tab", { name: new RegExp(tab) });
		await one.click();
		await expect(one).toHaveAttribute("aria-selected", "true");
		// the hero stays: the tabs are screens of one stack in one window
		await expect(hero.getByRole("heading", { name: "tracker" })).toBeVisible();
	}
});

test("a stack of the sidebar opens in the same Docker window", async ({
	page,
	server,
}, info) => {
	test.skip(info.project.name === "phone", "the phone has no sidebar");
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	const frame = appFrame(page, "docker");
	await frame
		.getByRole("navigation", { name: "Docker sections" })
		.getByRole("link", { name: /jellyfin/ })
		.click();
	await expect(
		frame.getByRole("heading", { name: "jellyfin", level: 1 }),
	).toBeVisible();
	await expect(page.locator('[data-app-frame="docker"]')).toHaveCount(1);
	await expect(
		page.locator("section.wm-win").filter({ has: frame }),
	).toHaveCount(1);
});

test("on the phone a stack opens with its hero, Logs is a tab of it, and back returns to the list", async ({
	page,
	server,
}, info) => {
	test.skip(info.project.name !== "phone", "the phone's navigation");
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	const frame = appFrame(page, "docker");
	await stackEntry(page, "tracker").first().click();
	await expect(
		frame.getByRole("heading", { name: "tracker", level: 1 }),
	).toBeVisible();
	await frame.getByRole("tab", { name: /Logs/ }).click();
	await expect(frame.getByRole("tab", { name: /Logs/ })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	// back: the stack's screens go up to the list
	await page.getByRole("button", { name: /^Back/ }).click();
	await expect(
		frame.getByRole("searchbox", { name: "Search stacks" }),
	).toBeVisible();
});

test("docker features that are off stay out of the page", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker");
	// Only `docker` is on: no Git source, no public URLs button, no NAS or backup columns.
	await expect(
		page.getByRole("button", { name: /Public addresses/ }),
	).toHaveCount(0);
	await gotoApp(page, "/docker/volumes");
	await expect(page.getByText("Last backup")).toHaveCount(0);
});

test("no Docker screen is wider than the viewport", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	for (const path of [
		"/docker",
		"/docker/new",
		"/docker/jellyfin",
		"/docker/tracker",
		"/docker/jellyfin/compose",
		"/docker/jellyfin/env",
		"/docker/jellyfin/storage",
		"/docker/jellyfin/publishing",
		"/docker/tracker/logs",
		"/docker/jellyfin/settings",
		"/docker/containers",
		"/docker/images",
		"/docker/volumes",
		"/docker/networks",
	]) {
		await gotoApp(page, path);
		await page.waitForTimeout(500);
		const width = await appFrame(page, "docker").evaluate((el) => ({
			frame: el.scrollWidth,
			frameBox: el.clientWidth,
			scroll: document.documentElement.scrollWidth,
			inner: window.innerWidth,
		}));
		expect(
			width.frame,
			`${path} scrolls sideways in its window`,
		).toBeLessThanOrEqual(width.frameBox);
		expect(width.scroll, `${path} scrolls sideways`).toBeLessThanOrEqual(
			width.inner,
		);
	}
});
