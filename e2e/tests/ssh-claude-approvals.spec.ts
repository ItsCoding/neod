import type { Page } from "@playwright/test";
import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";
import { bothHalvesTappable } from "../fixtures/view-switch.ts";

// Answering a dialog of Claude Code on a saved server, against the mock host's pretend computer: its Claude Code asks one
// permission dialog a moment after the session was switched on (`packages/host/src/mock/claude-server-approvals.ts`).

test.use({
	serverEnv: { NEO_FEATURES: "home,terminal,terminal.servers,settings" },
});

const dialog = (page: Page, name: string) =>
	page.getByRole("dialog", { name, exact: true });

/** Confirms the critical call whose dialog lists `summary`. */
async function confirm(page: Page, summary: string | RegExp) {
	const confirming = dialog(page, "Confirm it's you");
	await expect(confirming.getByText(summary)).toBeVisible();
	await confirming.getByLabel("Password").fill(PASSWORD);
	await confirming.getByRole("button", { name: "Confirm" }).click();
	await expect(confirming.getByText(summary)).toBeHidden();
}

/** web-02 with neod's own key and "Claude Code" switched on, and a session on it; returns the session's page. */
async function sessionOnServer(page: Page): Promise<string> {
	await page.goto("/terminal/servers?add=true");
	const add = dialog(page, "Add a server");
	await add.getByLabel("Name", { exact: true }).fill("web-02");
	await add.getByLabel("Address").fill("192.168.1.50");
	await add.getByLabel("User").fill("user");
	await add.getByRole("button", { name: "Check" }).click();
	await add.getByRole("button", { name: "Trust and continue" }).click();
	await add.getByLabel("Password of user").fill("mock-password");
	await add.getByRole("button", { name: "Set it up" }).click();
	await confirm(page, /^Save the server web-02 /);
	await confirm(page, "Put neod's key on web-02");
	await add.getByRole("button", { name: "Open a session" }).click();
	await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	const session = new URL(page.url()).pathname;

	const openDetails = async () => {
		await page.goto("/terminal/servers");
		await page
			.locator(".srv-item")
			.getByRole("button", { name: "web-02", exact: true })
			.click();
		return dialog(page, "web-02").getByRole("region", { name: "Claude Code" });
	};
	const section = await openDetails();
	await section.locator(".switch").click();
	await confirm(page, "Install neod's Claude Code plugin on web-02");
	await expect(
		section.getByRole("switch", { name: "Claude Code" }),
	).toBeChecked();
	// a session runs there: neod's listener is up within a moment
	await expect(async () => {
		await expect(
			(await openDetails()).getByText("neod hears from web-02."),
		).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 30_000 });
	return session;
}

test.beforeEach(async ({ page, server }) => {
	await pinDomTerminalRenderer(page.context());
	await firstRunSetup(page, server);
});

test("on the phone both halves of the Chat | Terminal switch can be tapped", async ({
	page,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone header is the phone's");
	await page.goto(await sessionOnServer(page));
	await bothHalvesTappable(page);
});

test("a dialog of Claude on a saved server is answered from the chat", async ({
	page,
}) => {
	const session = await sessionOnServer(page);
	await page.goto(`${session}?view=chat`);
	await expect(page.getByText("Answer dialogs from neod: off")).toBeVisible({
		timeout: 20_000,
	});
	await page.getByRole("button", { name: "Switch on" }).click();
	await expect(
		page.getByText(/Answer dialogs from neod: on until/),
	).toBeVisible();
	await expect(page.getByText(/cannot reach this/)).toBeHidden();

	const card = page.getByRole("region", { name: "Permission for Bash" });
	await expect(card).toContainText("npm run build", { timeout: 20_000 });
	// with a card open in a low window, the column of the chat shrinks: nothing of it lies over what is below it
	const below = async (text: string) => {
		const chat = await page.locator(".cv-chat").boundingBox();
		const line = await page.getByText(text).boundingBox();
		return (
			(line?.y ?? 0) +
			(line?.height ?? 0) -
			(chat?.y ?? 0) -
			(chat?.height ?? 0)
		);
	};
	await expect
		.poll(() => below("Typing through the terminal"))
		.toBeLessThanOrEqual(0.5);
	if (test.info().project.name === "desktop") {
		await page.setViewportSize({ width: 1440, height: 680 });
		await expect
			.poll(() => below("Typing through the terminal"))
			.toBeLessThanOrEqual(0.5);
		await page.setViewportSize({ width: 1440, height: 900 });
	}
	await card.getByRole("button", { name: "Allow" }).click();
	// a command is confirmed in the chat's own dialog
	await page.getByRole("button", { name: "Confirm", exact: true }).click();
	// the server's verdict goes over a connection neod cannot see to the end of: "sent", not "allowed"
	await expect(card.getByText(/^Allow sent/)).toBeVisible();

	await page.getByRole("button", { name: "Switch off" }).click();
	await expect(page.getByText("Answer dialogs from neod: off")).toBeVisible();
});
