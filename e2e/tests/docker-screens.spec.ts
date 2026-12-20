import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

// Screenshots of the main Docker screens, for the comparison with the click dummy. Runs only when NEO_SHOTS_DIR is set.
const dir = process.env.NEO_SHOTS_DIR;

const SCREENS: [string, string][] = [
	["stacks", "/docker"],
	["new-stack", "/docker/new"],
	["stack-overview", "/docker/jellyfin"],
	["stack-overview-crash", "/docker/tracker"],
	["stack-compose", "/docker/jellyfin/compose"],
	["stack-env", "/docker/jellyfin/env"],
	["stack-storage", "/docker/jellyfin/storage"],
	["stack-publishing", "/docker/jellyfin/publishing"],
	["stack-logs", "/docker/tracker/logs"],
	["stack-settings", "/docker/jellyfin/settings"],
	["containers", "/docker/containers"],
	["images", "/docker/images"],
	["volumes", "/docker/volumes"],
	["networks", "/docker/networks"],
];

test.skip(!dir, "NEO_SHOTS_DIR is not set");

test("screenshots of the Docker screens", async ({ page, server }, info) => {
	test.setTimeout(180_000);
	await firstRunSetup(page, server);
	// The shell follows the system's colour scheme (Auto): one set of screens per scheme.
	for (const scheme of ["dark", "light"] as const) {
		await page.emulateMedia({ colorScheme: scheme });
		for (const [name, path] of SCREENS) {
			await gotoApp(page, path);
			await expect(appFrame(page, "docker")).toBeVisible();
			await page.waitForTimeout(1200);
			await page.screenshot({
				path: `${dir}/d1-${info.project.name}-${name}-${scheme}.png`,
				fullPage: false,
			});
		}
	}
});
