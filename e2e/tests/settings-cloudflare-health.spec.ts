import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	fakeCloudflareOfWorker,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// The Health card on the mock host: the fake Cloudflare is put out of line behind neo's back (`fake.provoke`).
test.use({ serverEnv: { NEO_FEATURES: `${DOCKER_FEATURES},desktop` } });

test("the Health card finds an opened Access policy, marks the name, and Repair Access closes it", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);

	await gotoApp(page, "/settings/cloudflare");
	const settings = appFrame(page, "settings");
	await settings.getByRole("button", { name: "Add token…" }).click();
	await page.getByLabel("New API token").fill(FAKE_CLOUDFLARE_TOKEN);
	await page.getByRole("button", { name: "Verify and save" }).click();
	await expect(settings.getByText("5 of 5 granted")).toBeVisible();
	await settings.getByLabel("Tunnel name").fill("neo-health");
	await settings.getByRole("button", { name: "Create tunnel" }).click();
	await expect(settings.getByText("neo-health", { exact: true })).toBeVisible();
	const access = settings.getByRole("region", {
		name: "Zero Trust and default Access policy",
	});
	await access.getByLabel("Team name").fill("neo-test");
	await access.getByLabel("Add an allowed email").fill("me@example.org");
	await access.getByRole("button", { name: "Add", exact: true }).click();
	await access.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Access policy saved")).toBeVisible();
	const methods = access.getByRole("group", { name: "Default login methods" });
	await methods.getByRole("checkbox", { name: /Authentik/ }).check();
	await access.getByRole("button", { name: "Save login methods" }).click();
	await expect(page.getByText("Login methods saved")).toBeVisible();

	// A protected name.
	await page.goto("/docker/jellyfin/publishing");
	await page.getByRole("button", { name: "Publish via tunnel" }).click();
	const dialog = page.getByRole("dialog", { name: "Add public address" });
	await dialog.getByLabel("Subdomain").fill("healthy");
	await dialog
		.getByRole("textbox", { name: "E-mail address" })
		.fill("me@example.org");
	await dialog.getByRole("button", { name: "Add", exact: true }).click();
	await dialog.getByRole("button", { name: "Add address" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByText("healthy.example.test").first()).toBeVisible();

	// Somebody opens the policy in the Cloudflare dashboard.
	const fake = await fakeCloudflareOfWorker();
	fake.provoke({
		kind: "access-policy-too-open",
		name: "healthy.example.test",
		how: "everyone",
	});

	await gotoApp(page, "/settings/cloudflare");
	const health = appFrame(page, "settings").getByRole("region", {
		name: "Health",
	});
	await health.getByRole("button", { name: "Re-check", exact: true }).click();
	await expect(
		health.getByText("The Access policy lets more people in"),
	).toBeVisible();
	await expect(health.getByText(/lets more in than the list/)).toBeVisible();
	await expect(health.getByText("What to do:").first()).toBeVisible();

	// The name carries the mark on its Publishing tab.
	await page.goto("/docker/jellyfin/publishing");
	await expect(
		page.getByRole("link", {
			name: /Error: The Access policy lets more people in/,
		}),
	).toBeVisible();

	// Home lists it too.
	await page.goto("/home");
	await expect(
		page.getByText(
			"healthy.example.test: The Access policy lets more people in",
		),
	).toBeVisible();

	// The repair is neo's own policy only, and the finding is gone afterwards.
	await gotoApp(page, "/settings/cloudflare");
	const again = appFrame(page, "settings");
	await again
		.getByRole("button", {
			name: /^Repair Access: The Access policy lets more/,
		})
		.click();
	await expect(
		again.getByText("The Access policy lets more people in"),
	).toHaveCount(0);
});
