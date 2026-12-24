import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// Settings > Boxes on the mock host. With `NEO_MOCK_BOX=1` the dev server holds one added box ("box-2"): its real agent runs as a
// child process, with the mock helper behind it, so the box is online, and a reboot, a switch-off and a removal go through the
// real service. Both projects (desktop and phone) run every test.
const FEATURES = "home,machines,terminal,settings,desktop";

// Adding a box needs the packed copy of the release the installer keeps (`neo-<version>-linux-<arch>.tar.gz`); a source tree has
// none, so the test puts a stand-in (never downloaded here) in a folder of its own and points the server at it.
const VERSION = (
	JSON.parse(
		readFileSync(
			new URL("../../apps/server/package.json", import.meta.url),
			"utf8",
		),
	) as { version: string }
).version;
const PACKAGES = mkdtempSync(join(tmpdir(), "neo-e2e-packages-"));
mkdirSync(PACKAGES, { recursive: true });
writeFileSync(
	join(
		PACKAGES,
		`neo-${VERSION}-linux-${process.arch === "x64" ? "amd64" : "arm64"}.tar.gz`,
	),
	"stand-in for the packed release",
);
test.afterAll(() => rmSync(PACKAGES, { recursive: true, force: true }));

/** How many machines the panel lists on a box other than this server (what the Machines app shows, from `machines.list`). */
async function machinesOnOtherBoxes(page: Page): Promise<number> {
	return await page.evaluate(async () => {
		const response = await fetch(
			`/trpc/machines.list?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: {} }))}`,
		);
		const body = (await response.json()) as {
			result: { data: { box?: string }[] };
		}[];
		return (body[0]?.result.data ?? []).filter(
			(m) => m.box !== undefined && m.box !== "local",
		).length;
	});
}

test.describe("with a box added", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_BOX: "1" },
	});

	test("shows both boxes, names the second one on Home, and asks before it is rebooted, shut down or removed", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);

		// Home: one line for the added box, by its own name
		const line = page.getByRole("list", { name: "Other computers" });
		await expect(line.getByText("online")).toBeVisible();
		await expect(line.getByText("box-2")).toBeVisible();
		await expect(line).not.toContainText(/boxes/i);

		await gotoApp(page, "/settings/boxes");
		const settings = appFrame(page, "settings");
		const box = settings.getByRole("article", { name: "box-2" });
		await expect(box.getByText("Online")).toBeVisible();
		await expect(box.getByText("Same as", { exact: false })).toBeVisible();
		await expect(
			settings.getByRole("article", { name: /^(?!box-2)/ }).first(),
		).toContainText("This box");
		// two boxes are listed: no card that offers another one
		await expect(
			settings.getByRole("button", { name: "Add a box" }),
		).toHaveCount(0);

		// a reboot asks, then the password, then says so
		await box.getByRole("button", { name: "Reboot" }).click();
		const reboot = page.getByRole("dialog", { name: "Reboot box-2?" });
		await expect(reboot).toBeVisible();
		await reboot.getByRole("button", { name: "Reboot box-2" }).click();
		await confirmWithPassword(page);
		await expect(page.getByText(/box-2 is rebooting/)).toBeVisible();
		await expect(reboot).toHaveCount(0);

		// a switch-off can be called off
		await box.getByRole("button", { name: "Shut down" }).click();
		const shutdown = page.getByRole("dialog", { name: "Shut down box-2?" });
		await expect(shutdown).toBeVisible();
		await shutdown.getByRole("button", { name: "Cancel" }).click();
		await expect(shutdown).toHaveCount(0);
		await expect(box.getByText("Online")).toBeVisible();
	});

	test("the terminal switch of the box asks for the password and switches it off", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/boxes");
		const settings = appFrame(page, "settings");
		const box = settings.getByRole("article", { name: "box-2" });
		const terminal = box.getByRole("switch", { name: "Terminal" });
		await expect(terminal).toBeChecked();
		// this box has no such switch
		await expect(
			settings
				.getByRole("article", { name: /^(?!box-2)/ })
				.first()
				.getByRole("switch", { name: "Terminal" }),
		).toHaveCount(0);

		// the input sits under its own switch graphic; the click asks, the list says whether it is on
		await terminal.click({ force: true });
		const dialog = page.getByRole("dialog", {
			name: "Switch off the terminal of box-2?",
		});
		await expect(dialog).toBeVisible();
		await dialog
			.getByRole("button", { name: "Switch off the terminal" })
			.click();
		await confirmWithPassword(page);
		await expect(page.getByText(/terminal of box-2 is off/)).toBeVisible();
		await expect(terminal).not.toBeChecked();
		// the box itself is still connected
		await expect(box.getByText("Online")).toBeVisible();
	});

	test("removes the box and offers to add one again", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/boxes");
		const settings = appFrame(page, "settings");
		const box = settings.getByRole("article", { name: "box-2" });
		await expect(box.getByText("Online")).toBeVisible();

		await box.getByRole("button", { name: "Remove" }).click();
		const remove = page.getByRole("dialog", { name: "Remove box-2?" });
		await expect(remove).toBeVisible();
		// the panel lists the machines of box-2 (however many the mock box has), so it asks to forget them first; they keep running there
		await expect.poll(() => machinesOnOtherBoxes(page)).toBeGreaterThan(0);
		const listed = await machinesOnOtherBoxes(page);
		await remove.getByRole("button", { name: "Remove box-2" }).click();
		await confirmWithPassword(page);
		await expect(
			remove.getByText(
				`still lists ${listed} ${listed === 1 ? "machine" : "machines"} on box-2`,
			),
		).toBeVisible();
		await remove.getByRole("checkbox", { name: /Forget them/ }).check();
		await remove.getByRole("button", { name: "Remove box-2" }).click();
		await confirmWithPassword(page);
		await expect(page.getByText(/box-2 was removed/)).toBeVisible();
		// forgotten: the panel no longer lists a machine of another box
		await expect.poll(() => machinesOnOtherBoxes(page)).toBe(0);

		await expect(settings.getByRole("article", { name: "box-2" })).toHaveCount(
			0,
		);
		await expect(
			settings.getByRole("button", { name: "Add a box" }),
		).toBeVisible();

		// Home is as it was before a box was added
		await gotoApp(page, "/home");
		await expect(
			page.getByRole("list", { name: "Other computers" }),
		).toHaveCount(0);
	});
});

test.describe("with no box added", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_PACKAGES_DIR: PACKAGES },
	});

	test("offers a second box, asks for a name and a colour, and ends the offer when it is cancelled", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		// Home has no line for a box
		await expect(
			page.getByRole("list", { name: "Other computers" }),
		).toHaveCount(0);

		await gotoApp(page, "/settings/boxes");
		const settings = appFrame(page, "settings");
		await expect(
			settings.getByRole("article", { name: /./ }).first(),
		).toContainText("This box");
		await settings.getByRole("button", { name: "Add a box" }).click();

		const dialog = page.getByRole("dialog", { name: "Add a box" });
		const name = dialog.getByLabel("Name", { exact: true });
		await expect(name).toHaveValue("box-2");
		await name.fill("nas-two");
		await dialog.getByRole("radio", { name: "Violet" }).check();
		await expect(
			dialog.locator('.bx-chip[style*="--c-dark: #a78bfa"]'),
		).toHaveText("nas-two");
		await dialog.getByRole("button", { name: "Next" }).click();
		await confirmWithPassword(page);

		// the command, with a copy button and the time left, and the wait for the new computer
		const running = page.getByRole("dialog", { name: "Run this on nas-two" });
		const command = running.getByTestId("bx-command");
		await expect(command).toContainText("/api/boxes/setup/");
		await expect(command).toContainText("sudo bash neo-setup.sh");
		await expect(
			running.getByText("Waiting for nas-two to call in…"),
		).toBeVisible();
		await expect(running.getByText(/^(29|30):\d\d$/)).toBeVisible();
		await expect(running.getByRole("button", { name: "Copy" })).toBeVisible();
		// nothing has called in: cancelling ends the offer, and the same list is as it was
		await running.getByRole("button", { name: "Cancel" }).click();
		await expect(running).toHaveCount(0);
		await expect(
			settings.getByRole("button", { name: "Add a box" }),
		).toBeVisible();
	});
});
