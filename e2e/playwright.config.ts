import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

// The server is started per test by fixtures/mock-server.ts (each test needs its own database and
// setup token), so there is no webServer entry here. `pnpm e2e` builds the web app and server first.
export default defineConfig({
	testDir: "./tests",
	timeout: 60_000,
	fullyParallel: true,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 2 : 0,
	outputDir: fileURLToPath(new URL("./test-results", import.meta.url)),
	reporter: [["list"]],
	// The theme is Auto (it follows the system): the browser says dark, as the app was before Auto, unless a test emulates otherwise.
	use: { trace: "retain-on-failure", colorScheme: "dark" },
	projects: [
		{ name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
		{
			name: "phone",
			use: {
				viewport: { width: 390, height: 844 },
				isMobile: true,
				hasTouch: true,
			},
		},
		// Opt-in, not part of the default runs: `NEO_E2E_WEBKIT=1 pnpm e2e '<file>' --project=webkit -g <title>` runs in the WebKit
		// build of the installed Playwright; a value that is a path (to a `pw_run.sh` of another cached WebKit build) is used as
		// the executable. WebKit is Safari's engine: it has no WebP canvas encoder and writes Exif into canvas JPEGs.
		...(process.env.NEO_E2E_WEBKIT
			? [
					{
						name: "webkit",
						use: {
							browserName: "webkit" as const,
							viewport: { width: 1440, height: 900 },
							...(process.env.NEO_E2E_WEBKIT.startsWith("/")
								? {
										launchOptions: {
											executablePath: process.env.NEO_E2E_WEBKIT,
										},
									}
								: {}),
						},
					},
				]
			: []),
	],
});
