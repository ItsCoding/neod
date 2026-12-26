import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

// Screenshots of the Files app in the native shell, dark and light, for the comparison with the mocks. Runs only when
// NEO_SHOTS_DIR is set (the files go to `docs/design/native-mocks/screenshots/real`).
const dir = process.env.NEO_SHOTS_DIR;
test.skip(!dir, "NEO_SHOTS_DIR is not set");

const row = (page: Page, name: string) =>
	appFrame(page, "files").getByRole("row", { name, exact: true });

async function shot(page: Page, device: string, screen: string, theme: string) {
	await page.waitForTimeout(600);
	await page.screenshot({ path: `${dir}/f1-${device}-${screen}-${theme}.png` });
}

for (const theme of ["dark", "light"] as const) {
	test(`screenshots of Files, ${theme}`, async ({ page, server }, info) => {
		test.setTimeout(180_000);
		const device = info.project.name;
		await page.emulateMedia({ colorScheme: theme });
		await firstRunSetup(page, server);

		// the folder (desktop: sidebar with places and tree; phone: places list first)
		await gotoApp(page, "/files");
		if (device === "phone") {
			await expect(
				appFrame(page, "files").getByRole("list", { name: "Favorites" }),
			).toBeVisible();
			await shot(page, device, "places", theme);
			await appFrame(page, "files").getByRole("link", { name: /Home/ }).click();
		}
		await expect(row(page, "README.md")).toBeVisible();
		await shot(page, device, "folder", theme);

		// the editor
		await gotoApp(page, "/files?file=%2Fnotes%2Ftodo.txt");
		await expect(
			appFrame(page, "files").getByLabel("Contents of todo.txt"),
		).toBeVisible();
		await shot(page, device, "editor", theme);

		// an upload: the window's foot (desktop) or the bar (phone) and, on the phone, its sheet
		await gotoApp(page, "/files?path=%2F");
		await expect(row(page, "README.md")).toBeVisible();
		await appFrame(page, "files")
			.getByTestId("fb-picker")
			.setInputFiles({
				name: "report.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("sent from the browser"),
			});
		await expect(row(page, "report.txt")).toBeVisible();
		await shot(page, device, "uploads", theme);
		if (device === "phone") {
			await appFrame(page, "files")
				.getByRole("button", { name: /^Uploads/ })
				.click();
			await expect(page.getByRole("dialog", { name: "Uploads" })).toBeVisible();
			await shot(page, device, "uploads-sheet", theme);
			await page.getByRole("button", { name: "Done" }).click();
			await appFrame(page, "files")
				.getByRole("button", { name: "More actions" })
				.click();
			await page.getByRole("button", { name: "Folder tree" }).click();
			await expect(
				page.getByRole("dialog", { name: "Folder tree" }),
			).toBeVisible();
			await shot(page, device, "tree-sheet", theme);
			await page.keyboard.press("Escape");
		}

		// the remote view of a machine (the mock host has no machine session: a host session stands in, and the view refuses it)
		await gotoApp(page, "/terminal/sessions");
		await page
			.getByRole("region", { name: "Start" })
			.getByRole("link", { name: /New session/ })
			.click();
		const dialog = page.getByRole("dialog", { name: "New terminal session" });
		await dialog.getByLabel("Session name").fill("shots");
		await dialog
			.getByRole("button", { name: /^(Create|Start) session$/ })
			.click();
		await expect(page.locator(".trm-status, .trm-pstat")).toContainText(
			/Controller|Connected/,
		);
		// the Terminal's Files button: Files beside the Terminal (desktop), full screen (phone, from "More")
		if (device === "phone") {
			await page.getByRole("button", { name: "More", exact: true }).click();
			await page
				.getByRole("dialog", { name: "More" })
				.getByRole("button", { name: "Files", exact: true })
				.click();
		} else
			await appFrame(page, "terminal")
				.getByRole("button", { name: "Files", exact: true })
				.click();
		await expect(row(page, "README.md")).toBeVisible();
		await shot(page, device, "session-files", theme);
		const id = await page.evaluate(async () => {
			const response = await fetch(
				`/trpc/terminal.sessions.list?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: {} }))}`,
			);
			const body = (await response.json()) as {
				result: { data: { id: string }[] };
			}[];
			return body[0]?.result.data[0]?.id;
		});
		if (id) {
			await gotoApp(
				page,
				`/files?target=vm-web&path=%2Fhome%2Fdev&session=${id}`,
			);
			// no machine session in the mock host: the view refuses to name the host's files after a machine
			await expect(
				appFrame(page, "files").getByText("Cannot open the files of vm-web"),
			).toBeVisible();
			if (device === "desktop")
				await page
					.locator("section.wm-win")
					.filter({ has: page.locator('[data-app-frame="terminal"]') })
					.getByRole("button", { name: "Minimize" })
					.click();
			await shot(page, device, "remote-refused", theme);
		}
	});
}
