import {
	ASSISTANT_FEATURES,
	expect,
	isPhone,
	openAssistant,
	send,
	test,
} from "../fixtures/assistant.ts";
import { scripts } from "../fixtures/assistant-scenarios.ts";

// What came of each tool call, by its kind, in one chat against the mock host and the fake Anthropic API.

const { text, call } = scripts;

test.use({
	serverEnv: { NEO_FEATURES: `${ASSISTANT_FEATURES},docker` },
});

/** The compose file of the mock's jellyfin with another port and a password in it. */
const COMPOSE = `services:
  jellyfin:
    image: jellyfin/jellyfin:10.10.3
    environment:
      - TZ=\${TZ}
      - API_TOKEN=not-to-be-seen-1234
    expose:
      - 8097
    volumes:
      - jellyfin_config:/config
      - jellyfin_cache:/cache
  vaapi-helper:
    image: ghcr.io/jellyfin/jellyfin-vaapi-helper:1.2
volumes:
  jellyfin_config: {}
  jellyfin_cache: {}
`;

test("each result is shown by its kind, and the text stays under Show raw", async ({
	page,
	server,
	fake,
}) => {
	test.slow();
	await openAssistant(page, server);
	fake.script([
		call("machines_list", {}),
		call("host_shell", { command: "uptime" }),
		call("stack_update", { name: "jellyfin", compose: COMPOSE }),
		call("stack_deploy", { name: "jellyfin" }),
		call("host_status", {}),
		text("All done."),
	]);
	await send(page, "Look around, then update jellyfin.");

	// whatever asks is allowed, until the answer is there
	const allow = page.getByRole("button", { name: "Allow", exact: true });
	const done = page.getByText("All done.");
	await expect(async () => {
		if (await allow.isVisible()) await allow.click();
		await expect(done).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 90_000 });

	const row = (name: RegExp) =>
		page.locator("button.asst-tool", { hasText: name });
	const under = (name: RegExp) =>
		page.locator(".asst-m-tool", { has: row(name) }).locator(".asst-res");

	// a list: a table, opened by hand
	const machines = row(/Machines/);
	await expect(machines).toContainText(/\d+ of \d+ machines run/);
	await expect(machines).toHaveAttribute("aria-expanded", "false");
	await machines.click();
	await expect(
		under(/Machines/)
			.locator("th")
			.first(),
	).toHaveText("Name");

	// a host command: inside its card, the command once
	const card = page.locator(".asst-ap", { hasText: "$ uptime" });
	await expect(card.locator(".asst-res")).toContainText("fake host output for");
	await expect(card.getByText("$ uptime")).toHaveCount(1);
	await expect(card.locator(".asst-res")).toContainText(/on neo-host.*Done/);

	// a change: open by itself, what went and what came; the password is in neither
	const change = under(/Change stack/);
	await expect(row(/Change stack/)).toContainText(/lines? changed in /);
	await expect(
		change.locator(".asst-res-ln.is-add", { hasText: "8097" }),
	).toHaveCount(1);
	await expect(
		change.locator(".asst-res-ln.is-del", { hasText: "8096" }),
	).toHaveCount(1);
	await expect(
		change.locator(".asst-res-ln.is-add", { hasText: "API_TOKEN=[redacted]" }),
	).toHaveCount(1);
	await expect(change).not.toContainText("not-to-be-seen");
	// under it only what is meant for a person, with the way to the stack
	await expect(change).toContainText(
		"Saved as a draft. It runs when you deploy it.",
	);
	await expect(change).not.toContainText("stack_deploy");
	await expect(
		change.getByRole("link", { name: "Open the stack" }),
	).toHaveAttribute("href", "/docker/jellyfin");
	await change.getByRole("button", { name: "Show raw" }).click();
	await expect(change.locator(".asst-res-raw")).toContainText("jellyfin");
	await change.getByRole("button", { name: "Show result" }).click();

	// a job: it ends, and leads to its log
	const deploy = row(/Deploy/);
	await expect(deploy).toContainText(/done/);
	if ((await deploy.getAttribute("aria-expanded")) !== "true")
		await deploy.click();
	const link = under(/Deploy/).getByRole("link", {
		name: "Open the job",
	});
	await expect(link).toHaveAttribute("href", /^\/settings\/about\?job=/);
	await expect(under(/Deploy/)).toContainText(/\d+ of \d+ containers up\./);

	// what the server knows as data: names and values
	await row(/Server status/).click();
	await expect(under(/Server status/).locator("dt")).toContainText([
		"Name",
		"Operating system",
	]);

	// nothing widens the page; on the phone a line has room for a finger
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
	if (isPhone(page))
		expect((await machines.boundingBox())?.height).toBeGreaterThanOrEqual(44);

	await link.click();
	const log = page.getByRole("dialog", { name: /^Log · / });
	await expect(log).toBeVisible();

	// and again: closing the log takes the job out of the address, so the link leads there once more
	await log.getByRole("button", { name: "Close" }).last().click();
	await expect(page).not.toHaveURL(/job=/);
	if (isPhone(page)) {
		await page.getByRole("button", { name: "Assistant" }).click();
		if (!(await deploy.isVisible()))
			await page
				.getByText("Look around, then update jellyfin.")
				.first()
				.click();
	} else
		await page
			.getByRole("toolbar", { name: "Dock" })
			.getByRole("button", { name: "Assistant" })
			.click();
	if ((await deploy.getAttribute("aria-expanded")) !== "true")
		await deploy.click();
	await link.click();
	await expect(log).toBeVisible();
});
