import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	fakeCloudflareOfWorker,
	type MockServer,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames, PASSWORD } from "../fixtures/session.ts";

// Settings, "Sign-in from outside", on the mock host: the fake Cloudflare knows the zone example.test.
test.use({
	serverEnv: {
		NEO_FEATURES: `${DOCKER_FEATURES},app-login,app-login.provider`,
	},
});

const HOST = "signin.example.test";
const ROBIN = "a".repeat(32);

function inDb(server: MockServer, work: (db: DatabaseSync) => void) {
	const db = new DatabaseSync(server.dbPath, { timeout: 5000 });
	try {
		work(db);
	} finally {
		db.close();
	}
}

async function tunnel(page: Page) {
	await gotoApp(page, "/settings/cloudflare");
	await page.getByRole("button", { name: "Add token…" }).click();
	await page.getByLabel("New API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await page.getByRole("button", { name: "Verify and save" }).click();
	await expect(page.getByText("5 of 5 granted")).toBeVisible();
	await page.getByLabel("Tunnel name").fill("neo-pub");
	await page.getByRole("button", { name: "Create tunnel" }).click();
	await expect(page.getByText("neo-pub", { exact: true })).toBeVisible();
}

/** The one confirm step of the panel, by keyboard. */
async function givePassword(page: Page, line: string | RegExp) {
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await expect(confirm.getByText(line)).toBeVisible();
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByLabel("Password").press("Enter");
	await expect(confirm).toHaveCount(0);
}

test("the sign-in page goes online, gets an app and a guest, and comes down again", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await tunnel(page);
	inDb(server, (db) => {
		db.prepare("update app_person set email = ? where kind = 'owner'").run(
			"user@example.com",
		);
		db.prepare(
			"insert into app_person (id, kind, short_name, email, display_name, state, created_at, updated_at) values (?, 'guest', 'robin', 'robin@example.com', 'Robin Example', 'active', 1, 1)",
		).run(ROBIN);
	});

	await gotoApp(page, "/settings/sign-in-outside");
	await expect(page.getByText("Not on the Internet")).toBeVisible();

	// with the keyboard: the button, the name's field, the password
	await page.getByRole("button", { name: "Put it online" }).press("Enter");
	const publish = page.getByRole("dialog", {
		name: "Put the sign-in page online",
	});
	await expect(publish.getByLabel("Name")).toHaveValue("signin");
	await publish.getByLabel("Name").press("Enter");
	await givePassword(
		page,
		`The sign-in page can be reached from the Internet at https://${HOST}.`,
	);
	await expect(page.getByText("The sign-in page is online")).toBeVisible();
	await expect(
		page.getByText("You can’t sign in from outside yet"),
	).toBeVisible();

	// a passkey for outside can only be made at the panel's own name, and this is not it
	await page.getByRole("button", { name: "Add passkey" }).first().click();
	const key = page.getByRole("dialog", { name: "Add a passkey for outside" });
	await expect(key.getByText("Not at this address")).toBeVisible();
	await expect(key.getByRole("button", { name: "Continue" })).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(key).toHaveCount(0);

	await page.getByRole("button", { name: "Add Cloudflare" }).click();
	const cloudflare = page.getByRole("dialog", { name: "Add Cloudflare" });
	await cloudflare.getByLabel("Team name").fill("example-team");
	await cloudflare.getByRole("button", { name: "Continue" }).click();
	await givePassword(page, "Cloudflare Access may ask neod who somebody is.");
	const secret = page.getByRole("dialog", {
		name: "Copy this into Cloudflare Access",
	});
	await expect(
		secret.getByRole("button", { name: "Copy the secret" }),
	).toBeVisible();
	const shown = await secret.locator("code").nth(1).innerText();
	expect(shown.length).toBeGreaterThan(20);
	await secret.getByRole("button", { name: "Done" }).click();
	await expect(secret).toHaveCount(0);
	// gone with the window
	expect(await page.content()).not.toContain(shown);
	expect(page.url()).not.toContain(shown);

	await page
		.getByRole("button", { name: "Who may use it: Cloudflare Access" })
		.click();
	const who = page.getByRole("dialog", {
		name: "Who may use Cloudflare Access",
	});
	await who.locator("label", { hasText: "Robin Example" }).click();
	await who.getByRole("button", { name: "Save" }).click();
	await givePassword(page, "Robin Example may use it as well.");
	await expect(page.getByText("You and Robin")).toBeVisible();

	await gotoApp(page, `/settings/guests/${ROBIN}`);
	await expect(
		page.getByText(/stays signed in there until that ends/),
	).toBeVisible();
	await page
		.getByRole("link", { name: "Change at Sign-in from outside" })
		.click();
	await expect(page).toHaveURL(/\/settings\/sign-in-outside$/);

	await page.getByRole("button", { name: "Take down" }).click();
	const down = page.getByRole("dialog", {
		name: "Take the sign-in page down?",
	});
	await down.getByRole("button", { name: "Take down" }).click();
	await expect(page.getByText("Not on the Internet")).toBeVisible();
});

test("neod sets up its login method at Cloudflare, keeps it, and takes it away", async ({
	page,
	server,
}) => {
	const fake = await fakeCloudflareOfWorker();
	// an application that accepts every login method: the owner is told before
	fake.apps.set("open-app", {
		id: "open-app",
		aud: "open-app",
		name: "Team wiki",
		domain: "wiki.example.test",
		type: "self_hosted",
		session_duration: "24h",
		allowed_idps: [],
		policies: [],
	});
	const others = JSON.stringify(fake.idps);
	const mine = () =>
		fake.idps.filter((i) => i.type === "oidc" && i.name.startsWith("neod "));

	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await tunnel(page);
	inDb(server, (db) => {
		db.prepare("update app_person set email = ? where kind = 'owner'").run(
			"user@example.com",
		);
	});
	await gotoApp(page, "/settings/sign-in-outside");
	await page.getByRole("button", { name: "Put it online" }).press("Enter");
	await page.getByLabel("Name").press("Enter");
	await givePassword(
		page,
		`The sign-in page can be reached from the Internet at https://${HOST}.`,
	);

	await page.getByRole("button", { name: "Add Cloudflare" }).click();
	await page.getByLabel("Team name").fill(fake.team);
	await page.getByRole("button", { name: "Continue" }).click();
	await givePassword(page, "Cloudflare Access may ask neod who somebody is.");
	await page.getByRole("button", { name: "Done" }).click();

	// by keyboard: the button, the box, the button, the password
	await page
		.getByRole("button", { name: "Set it up at Cloudflare" })
		.press("Enter");
	const setUp = page.getByRole("dialog", { name: "Set it up at Cloudflare" });
	await expect(setUp.getByText("Team wiki")).toBeVisible();
	await setUp.getByLabel("They may accept it").press("Space");
	await setUp.getByRole("button", { name: "Set it up" }).press("Enter");
	await givePassword(page, /neod adds a login method/);
	await expect(page.getByText(/Set up by neod/)).toBeVisible();
	expect(mine()).toHaveLength(1);

	const first = mine()[0]?.config?.client_secret;
	await page
		.getByRole("button", { name: "New secret for Cloudflare Access" })
		.click();
	await givePassword(page, /gives it to Cloudflare/);
	await expect(page.getByText("Cloudflare has the new secret")).toBeVisible();
	expect(mine()[0]?.config?.client_secret).not.toBe(first);

	const entry = mine()[0];
	if (entry) entry.config = { ...entry.config, pkce_enabled: false };
	await page.reload();
	await expect(page.getByText(/PKCE\. Repair puts/)).toBeVisible();
	await page.getByRole("button", { name: "Repair" }).click();
	await page
		.getByRole("dialog", { name: "Repair at Cloudflare" })
		.getByRole("button", { name: "Repair" })
		.click();
	await givePassword(page, /puts its values/);
	await expect(page.getByText(/Set up by neod/)).toBeVisible();
	expect(mine()[0]?.config?.pkce_enabled).toBe(true);

	// an application that names only this method: neod does not remove it
	const wiki = fake.apps.get("open-app");
	if (wiki) wiki.allowed_idps = [mine()[0]?.id ?? ""];
	await page.getByRole("button", { name: "Remove from Cloudflare" }).click();
	const blocked = page.getByRole("dialog", { name: "Remove from Cloudflare?" });
	await expect(blocked.getByText("Team wiki")).toBeVisible();
	await expect(
		blocked.getByRole("button", { name: "Remove from Cloudflare" }),
	).toBeDisabled();
	await blocked.getByRole("button", { name: "Cancel" }).click();
	if (wiki) wiki.allowed_idps = [];

	await page
		.getByRole("button", { name: "Remove Cloudflare Access", exact: true })
		.click();
	const removing = page.getByRole("dialog", {
		name: "Remove Cloudflare Access?",
	});
	await expect(
		removing.getByLabel("Remove the login method at Cloudflare too"),
	).toBeChecked();
	await removing.getByRole("button", { name: "Remove" }).click();
	await givePassword(page, /removes its login method/);
	await expect(page.getByText("Nothing uses it yet.")).toBeVisible();
	expect(JSON.stringify(fake.idps)).toBe(others);
});
