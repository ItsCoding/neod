import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Docker volumes in Files, on the mock host with its demo volumes (NEO_MOCK_VOLUMES): a container "syncthing" with a named and
// an unnamed volume beside the seeded stacks. A volume is looked into and downloaded from; nothing in it can be changed.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,docker,desktop",
		NEO_MOCK_VOLUMES: "1",
	},
});

test("volumes: from the group to a volume, into a folder, and a file of it downloaded", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");

	// a section of the places screen on the phone, a group of the sidebar on the desktop
	await files.getByRole("button", { name: "Volumes", exact: true }).click();
	await files
		.getByRole(isMobile ? "link" : "button", { name: /^syncthing/ })
		.click();
	await expect(
		files.getByRole("region", { name: "Container syncthing" }),
	).toContainText("2 volumes");
	// the second volume has no name of its own: the random one is nowhere
	await expect(files.getByRole("table")).toContainText(
		"syncthing · /var/syncthing/data",
	);
	await expect(files.getByRole("table")).not.toContainText(/[0-9a-f]{64}/);

	await files.getByRole("button", { name: "syncthing-config" }).click();
	await expect(
		files.getByRole("region", { name: "syncthing-config" }),
	).toContainText("Look and download only.");
	await files.getByRole("button", { name: "index-v0.14.0.db" }).click();
	const download = page.waitForEvent("download");
	await files.getByRole("button", { name: "CURRENT", exact: true }).click();
	expect((await download).suggestedFilename()).toBe("CURRENT");
});

test("volumes: sixty of them are one row per app", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	const places = Array.from({ length: 60 }, (_, i) => {
		const stack = `app-${String(Math.floor(i / 3) + 1).padStart(2, "0")}`;
		return {
			name: `${stack}_data-${i % 3}`,
			label: `${stack}_data-${i % 3}`,
			unnamed: false,
			owner: { kind: "stack", name: stack },
			usedBy: [],
			idle: true,
			database: false,
			folder: null,
			folderKind: null,
			closed: null,
			createdAt: null,
		};
	});
	await page.route("**/trpc/docker.volumes.places*", (route) =>
		route.fulfill({ json: { result: { data: places } } }),
	);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await files.getByRole("button", { name: "Volumes", exact: true }).click();
	const role = isMobile ? "link" : "button";
	await expect(files.getByRole(role, { name: /^app-/ })).toHaveCount(20);
	const last = files.getByRole(role, { name: /^app-20/ });
	await last.click();
	await expect(files.getByRole("table").getByRole("row")).toHaveCount(4);
});
