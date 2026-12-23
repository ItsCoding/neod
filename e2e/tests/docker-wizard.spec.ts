import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

test("the wizard deploys an inline stack and opens it running", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/new");
	await expect(
		// the title is the window's (the phone's navigation bar); the page has the steps
		appFrame(page, "docker")
			.getByRole("list", { name: "Progress" })
			.or(appFrame(page, "docker").getByText("Step 1 of 5"))
			.filter({ visible: true }),
	).toBeVisible();

	// Source: the starter file is there. Details: a taken name is refused.
	await page.getByRole("button", { name: /Continue/ }).click();
	const name = page.getByLabel("Stack name");
	await name.fill("jellyfin");
	await expect(page.getByText(/already exists/)).toBeVisible();
	await name.fill("hello");
	await page.getByRole("button", { name: /Continue/ }).click();
	// Environment, then Publishing (private by default), then Review.
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue|Skip/ }).click();
	await expect(page.getByText("Review and deploy")).toBeVisible();
	await page.getByRole("button", { name: "Deploy stack" }).click();

	// The deploy job runs, then the stack opens.
	await expect(
		page.getByRole("heading", { name: "hello", level: 1 }),
	).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Running").first()).toBeVisible();

	// It is in the list too, and survives a reload.
	await gotoApp(page, "/docker");
	await expect(
		page
			.getByRole("row", { name: /hello/ })
			.or(page.locator("article", { hasText: "hello" })),
	).toContainText("Running");
});

test("a pasted file whose powers were ticked on Review runs without a second question", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/new");
	await page
		.getByRole("textbox", { name: /compose/i })
		.first()
		.fill(
			"services:\n  recorder:\n    image: busybox:1.36\n    command: sleep 3600\n    network_mode: host\n    volumes:\n      - /opt/tapes:/tapes\n",
		);
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByLabel("Stack name").fill("ticked");
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue|Skip/ }).click();
	await page.getByRole("checkbox", { name: /Uses the host network/ }).check();
	await page.getByRole("checkbox", { name: /Mounts a host folder/ }).check();
	await page.getByRole("button", { name: "Deploy stack" }).click();

	await expect(
		page.getByRole("heading", { name: "ticked", level: 1 }),
	).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Running").first()).toBeVisible();
	await expect(page.getByText("Needs your approval")).toHaveCount(0);
});

test("the wizard refuses a compose file with errors before deploying", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/new");
	const editor = page.getByRole("textbox", { name: /compose/i }).first();
	// Continue only judges the server's check once it has answered.
	const checked = page.waitForResponse(
		(r) =>
			r.url().includes("stacks.compose.validate") &&
			(r.request().postData() ?? "").includes("bad"),
	);
	await editor.fill("services: {\n\tbad: 1\n");
	await expect(page.getByText(/^1 error/)).toBeVisible();
	await checked;
	await page.getByRole("button", { name: /Continue/ }).click();
	await expect(page.getByText(/Fix 1 error/)).toBeVisible();
	// Still on the source step: the name field of Details is not shown.
	await expect(page.getByLabel("Stack name")).toHaveCount(0);
});

test.describe("an app from a Git repository", () => {
	// the mock host's repository holds one commit with this compose file; nothing is fetched
	test.use({
		serverEnv: {
			NEO_FEATURES: `${DOCKER_ONLY},docker.git`,
			NEO_MOCK_GIT_COMPOSE:
				"services:\n  recorder:\n    image: busybox:1.36\n    command: sleep 3600\n    network_mode: host\n",
		},
	});

	test("keeps its deploy key, waits for approval and runs once approved in the wizard", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/docker/new");
		await page.getByRole("radio", { name: /Git repository/ }).check();
		const url = page.getByLabel("Repository URL");
		await url.fill("git@example.com:user/app.git");
		const key = page.getByLabel("Public key", { exact: true });
		await expect(key).toHaveValue(/^ssh-ed25519 /);
		const first = await key.inputValue();

		const testAccess = async () => {
			await page.getByRole("button", { name: "Test access" }).click();
			await expect(page.getByText("Connected")).toBeVisible();
		};
		// on, back, another address: the key already added at the repository stays the one
		await testAccess();
		await page.getByRole("button", { name: /Continue/ }).click();
		await expect(page.getByLabel("Stack name")).toBeVisible();
		// the phone's navigation bar has a "Back" of its own: the wizard's is in its action bar
		await page
			.locator(".actionbar")
			.getByRole("button", { name: "Back" })
			.click();
		await expect(key).toHaveValue(first);
		await url.fill("git@example.com:user/other.git");
		await url.fill("git@example.com:user/app.git");
		await expect(key).toHaveValue(first);
		await testAccess();

		await page.getByRole("button", { name: /Continue/ }).click();
		await page.getByLabel("Stack name").fill("tape");
		await page.getByRole("button", { name: /Continue/ }).click();
		await page.getByRole("button", { name: /Continue/ }).click();
		await page.getByRole("button", { name: /Continue|Skip/ }).click();
		await page.getByRole("button", { name: "Deploy stack" }).click();

		// not deployed: no stack page, the later steps not done, the log in words
		await expect(
			page.getByRole("heading", { name: "tape waits for your approval" }),
		).toBeVisible({ timeout: 30_000 });
		const log = page.getByRole("log", { name: "Deploy log · tape" });
		await expect(log).toContainText("neod did not start this stack");
		await expect(log).toContainText("recorder: Uses the host network");
		await expect(log).toContainText("nothing has been deployed yet");
		await expect(log).not.toContainText("network_mode_host");
		await expect(
			page.getByRole("list", { name: "Steps" }).locator("li.is-ok"),
		).toHaveCount(2);

		await page.getByRole("button", { name: "Review and deploy" }).click();
		const dialog = page.getByRole("dialog", {
			name: "Approve and deploy tape",
		});
		const approve = dialog.getByRole("button", { name: "Approve and deploy" });
		await expect(approve).toBeDisabled();
		await dialog.getByRole("checkbox").check();
		await approve.click();

		await expect(
			page.getByRole("heading", { name: "tape", level: 1 }),
		).toBeVisible({ timeout: 30_000 });
		await expect(page.getByText("Running").first()).toBeVisible();
		await expect(page.getByText("Needs your approval")).toHaveCount(0);
	});
});
