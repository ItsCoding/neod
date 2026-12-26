import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import {
	composer,
	expect,
	type FakeAnthropic,
	isPhone,
	newChat,
	send,
	storeKey,
	test,
} from "../fixtures/assistant.ts";
import {
	APP_DEV_CONTAINER,
	APP_DEV_STACK,
	APP_NAME,
	appBuild,
} from "../fixtures/assistant-scenarios.ts";
import {
	DOCKER_FEATURES,
	FAKE_CLOUDFLARE_TOKEN,
	type MockServer,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, firstRunSetupWithNames } from "../fixtures/session.ts";

// The app builder against NEO_HOST=mock and the fake Anthropic API: the Assistant makes an app from the full-stack template, runs
// its tests in the dev container and releases it; both stacks and their labels are there in the Docker app. A running container
// opens a shell in a Terminal window, and the Apps settings save. The mock host fakes the Docker build and `npm`, so what is checked
// is the panel's side: the stacks, the labels, the audit rows and the screens.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,docker,desktop,assistant",
		// the dev stack mounts the app folder: the stacks folder must not hold neo's own files
		E2E_STACKS_OUTSIDE: "1",
	},
});

const LONG = { timeout: 60_000 };

const approvalCard = (page: Page) =>
	page.locator(".asst-ap", { hasText: "Needs your approval" });
const allow = (page: Page) =>
	page.getByRole("button", { name: "Allow", exact: true });
const clean = (fake: FakeAnthropic) => expect(fake.violations()).toEqual([]);

/** Reads the panel's database (read only; the server has it open). */
function query<T>(server: MockServer, sql: string): T[] {
	const db = new DatabaseSync(server.dbPath, { readOnly: true });
	try {
		return db.prepare(sql).all() as T[];
	} finally {
		db.close();
	}
}

/** The level of the chat: the three-way switch on the desktop, the "Autonomy and model" sheet on the phone. */
async function setAsk(page: Page) {
	if (isPhone(page)) {
		await page.getByRole("button", { name: /^(Ask|Normal|Auto) · / }).click();
		const sheet = page.getByRole("dialog", { name: "Autonomy and model" });
		await sheet.getByRole("button", { name: /^Ask / }).click();
		if (await sheet.isVisible())
			await sheet.getByRole("button", { name: "Close" }).click();
	} else {
		await page
			.getByRole("group", { name: "Autonomy" })
			.getByRole("button", { name: "Ask", exact: true })
			.click();
	}
}

test.describe("the app builder", () => {
	test("the Assistant creates a full-stack app, tests it in the dev container and releases it", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(300_000);
		await firstRunSetup(page, server);
		await page.goto("/assistant");
		if (isPhone(page)) await newChat(page);
		await expect(composer(page)).toBeVisible();
		await storeKey(page);
		await setAsk(page);

		fake.script(appBuild());
		await send(page, "Build me a small to-do app and put it live");

		// Ask asks before every change: one card each for the creation, the tests in the dev container and the release.
		for (const tool of ["app_create", "container_exec", "app_release"]) {
			await expect(approvalCard(page)).toBeVisible(LONG);
			await expect(approvalCard(page)).toContainText(tool);
			await allow(page).click();
			await expect(approvalCard(page)).toHaveCount(0, LONG);
		}
		await expect(page.getByText(`${APP_NAME} is live.`)).toBeVisible(LONG);

		// The app: an image project with its template, and the dev stack and the prod stack.
		expect(
			query<{ name: string; app_template: string; app_state: string }>(
				server,
				"select name, app_template, app_state from image_project where app_template is not null",
			),
		).toEqual([
			{ name: APP_NAME, app_template: "fullstack", app_state: "local" },
		]);
		// (the mock host seeds other stacks too)
		expect(
			query<{ name: string }>(
				server,
				`select name from stack where name in ('${APP_NAME}', '${APP_DEV_STACK}') order by name`,
			).map((row) => row.name),
		).toEqual([APP_NAME, APP_DEV_STACK]);
		// The dev container ran the tests (the audit keeps the command, not what it printed).
		expect(
			query<{ actor: string; target: string }>(
				server,
				`select actor, target from audit where action = 'container.exec ${APP_DEV_CONTAINER}'`,
			),
		).toEqual([
			{
				actor: "assistant",
				target: "npm test",
			},
		]);
		clean(fake);

		// Both stacks are in the Docker app, running, with the app's labels.
		await gotoApp(page, "/docker");
		const docker = appFrame(page, "docker");
		await expect(
			docker.getByText(APP_DEV_STACK, { exact: true }).first(),
		).toBeVisible();
		await expect(
			docker.getByText(APP_NAME, { exact: true }).first(),
		).toBeVisible();
		for (const [stack, role] of [
			[APP_DEV_STACK, "dev"],
			[APP_NAME, "prod"],
		] as const) {
			await gotoApp(page, `/docker/${stack}/compose`);
			const compose = appFrame(page, "docker");
			await expect(compose).toContainText(
				new RegExp(`dev\\.neo\\.app: "?${APP_NAME}"?`),
				LONG,
			);
			await expect(compose).toContainText(`dev.neo.app.role: ${role}`);
		}
	});
});

test.describe("a shell in a container", () => {
	test("Open shell on a running container opens a Terminal window on a new session", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/docker/containers");
		const docker = appFrame(page, "docker");
		const row = docker
			.getByRole("row", { name: /jellyfin/ })
			.or(docker.locator(".lrow", { hasText: "jellyfin" }))
			.first();
		await expect(row).toBeVisible();
		await row.getByRole("button", { name: /Actions for jellyfin/ }).click();
		await page
			.getByRole("menuitem", { name: "Open shell" })
			.or(page.getByRole("button", { name: "Open shell" }))
			.first()
			.click();
		await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
		await expect(appFrame(page, "terminal")).toBeVisible();
		// The session is in the container (its 12-character id), and is named like it.
		const [session] = query<{ target: string; name: string }>(
			server,
			"select target, name from terminal_session",
		);
		expect(session?.target).toMatch(/^[a-f0-9]{12}$/);
		expect(session?.name).toBe("jellyfin");
	});

	test("the new-session dialog lists the running containers", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/new");
		const dialog = page.getByRole("dialog", { name: "New terminal session" });
		await dialog.getByRole("button", { name: /^Where:/ }).click();
		await page.getByRole("option", { name: /^jellyfin/ }).click();
		await expect(
			dialog.getByRole("button", { name: /^Where: jellyfin/ }),
		).toBeVisible();
		await expect(dialog.getByLabel("Start command")).toHaveCount(0);
		await dialog
			.getByRole("button", { name: /^(Create|Start) session$/ })
			.click();
		await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	});
});

test.describe("Apps settings", () => {
	test.use({ serverEnv: { NEO_FEATURES: DOCKER_FEATURES } });

	test("save the offload share and the days", async ({ page, server }) => {
		await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
		// A share to offload to (Disk > NAS shares); the mock host keeps it as a folder.
		await gotoApp(page, "/disk/nas");
		await page.getByRole("button", { name: "Add share" }).first().click();
		const add = page.getByRole("dialog", { name: "Add NAS share" });
		await add.getByLabel("Name").fill("apps");
		await add.getByLabel("Server").fill("192.168.1.20");
		await add.getByLabel("Export path").fill("/volume1/apps");
		await add.getByRole("button", { name: "Add and mount" }).click();
		await expect(add).toHaveCount(0);

		await gotoApp(page, "/settings/docker");
		const settings = appFrame(page, "settings");
		const apps = settings.getByRole("region", { name: "Apps" });
		await expect(apps.getByLabel("Offload idle apps to")).toHaveValue("");
		await apps.getByLabel("Offload idle apps to").selectOption("apps");
		await apps.getByLabel(/Days without use/).fill("14");
		await apps.getByRole("button", { name: "Save" }).click();
		await expect(page.getByText("Apps settings saved")).toBeVisible();

		// Kept: it is there after a reload.
		await page.reload();
		const again = appFrame(page, "settings").getByRole("region", {
			name: "Apps",
		});
		await expect(again.getByLabel("Offload idle apps to")).toHaveValue("apps");
		await expect(again.getByLabel(/Days without use/)).toHaveValue("14");
		expect(
			query<{ value: string }>(
				server,
				"select value from setting where key = 'apps.offload'",
			).map((row) => JSON.parse(row.value)),
		).toEqual([{ share: "apps", days: 14 }]);
	});
});

// The phone's navigation bar and the account rows of All apps (P-92, P-97): a bar that is never blank, and a way to log out
// that looks like one.
test.describe("the phone shell", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES:
				"home,machines,terminal,settings,settings.storage,settings.backups,docker,desktop,updates",
		},
	});

	test("Backups, Disk, Maintenance and Drop each show a titled bar, and All apps has an Account section", async ({
		page,
		server,
	}) => {
		test.skip(!isPhone(page), "the phone's own shell");
		await firstRunSetup(page, server);
		for (const [href, app, title] of [
			["/backups", "backups", "Backups"],
			["/disk", "disk", "Disk"],
			["/maintenance", "maintenance", "Maintenance"],
			["/drop", "drop", "Drop"],
		] as const) {
			await gotoApp(page, href);
			const bar = appFrame(page, app).locator(".nx-nav-t");
			await expect(bar, `${title} bar`).toHaveText(title);
			// shown, not faded out
			await expect(bar).toHaveCSS("opacity", "1");
		}

		await page
			.getByRole("navigation", { name: "Dock" })
			.getByRole("button", { name: "All apps" })
			.click();
		const account = page.getByRole("region", { name: "Account" });
		await expect(account.getByRole("group", { name: "Theme" })).toBeVisible();
		await expect(
			account.getByRole("button", { name: /Log out/ }),
		).toBeVisible();
		await account.getByRole("button", { name: /About neo/ }).click();
		const about = page.getByRole("dialog", { name: "About neod" });
		await expect(about.getByText("Licence AGPL-3.0")).toBeVisible();
		await expect(
			about.getByRole("button", { name: "Check for updates" }),
		).toBeVisible();
	});
});
