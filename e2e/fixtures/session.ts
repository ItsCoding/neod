import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import type { MockServer } from "./mock-server.ts";

export const PASSWORD = "correct horse battery";

// The server's CLI (`tsc -b apps/server` builds it; the `pnpm e2e` script does that first).
const CLI_ENTRY = fileURLToPath(
	new URL("../../apps/server/dist/cli/neo.js", import.meta.url),
);

/**
 * What the owner does on the NUC for a device that waits for its approval: `neo device approve` against the server's database. With
 * `button` it is `neo device approve --button`, which is what `neo-power` runs for a single press of the power button (it only
 * approves a device whose network asks for the button). The approval row exists a moment after the browser sent the password, so this
 * asks until something is waiting. Returns what the CLI printed.
 */
/** The code the waiting page shows; "none" while nothing waits, which the CLI answers like any unknown code. */
function waitingCode(server: MockServer): string {
	const db = new DatabaseSync(server.dbPath, { readOnly: true });
	try {
		// the newest one: the browser the test has just sent the password from
		const row = db
			.prepare(
				"select code from login_request where state = 'waiting' order by created_at desc limit 1",
			)
			.get();
		return String(row?.code ?? "none");
	} finally {
		db.close();
	}
}

export async function approveNewDevice(
	server: MockServer,
	opts: { button?: boolean } = {},
): Promise<string> {
	const deadline = Date.now() + 15_000;
	for (;;) {
		try {
			return execFileSync(
				process.execPath,
				[
					CLI_ENTRY,
					"device",
					"approve",
					opts.button ? "--button" : waitingCode(server),
				],
				{
					env: { ...process.env, NEO_DB: server.dbPath },
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				},
			).trim();
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
	}
}

/** Runs `neo <args>` against the server's database, as `sudo neo` does on the NUC; returns what it printed. */
export function neoCli(server: MockServer, ...args: string[]): string {
	return execFileSync(process.execPath, [CLI_ENTRY, ...args], {
		env: { ...process.env, NEO_DB: server.dbPath },
		encoding: "utf8",
	}).trim();
}

/** The sentence a device that waits for the NUC's approval shows first (the button is the LAN's way). */
export const PRESS_BUTTON = "Press the host's power button briefly.";

/** The same wait where the owner's other devices can approve too (the home network, unless it was changed). */
export const PRESS_OR_RUN =
	"Or press the power button on the server, or run this there:";

/**
 * Opens the app at `/` as a fresh install is opened, follows the redirect to setup, runs it with the startup
 * token, and lands on home: setup signs the owner in with the password it was given, and the first browser is a new device, so the NUC
 * approves it (the power button, stood in for by `neo device approve --button`) before home opens.
 */
export async function firstRunSetup(
	page: Page,
	server: MockServer,
	opts: {
		/** With the gateway built, setup has a names step: `skip` takes "Set up later" and goes on. */
		names?: "skip";
	} = {},
) {
	await page.goto("/");
	await expect(page).toHaveURL(/\/setup$/);
	await page.getByLabel("Setup token").fill(server.setupToken);
	await page.getByLabel("Admin password", { exact: true }).fill(PASSWORD);
	await page.getByLabel("Confirm password").fill(PASSWORD);
	await page.getByRole("button", { name: "Create admin" }).click();
	// The first browser is a device like any other: the NUC approves it.
	await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	await approveNewDevice(server, { button: true });
	if (opts.names === "skip") {
		await expect(
			page.getByRole("heading", { name: "Names and certificate" }),
		).toBeVisible();
		await page.getByLabel(/Set up later in Settings/).check();
		await page.getByRole("button", { name: "Continue without names" }).click();
	}
	await expect(page).toHaveURL(/\/home$/);
}

/**
 * Signs in on the login page with the password only (two-factor off), on the LAN. A browser the NUC does not know yet waits for its
 * approval: the host's power button, stood in for by `neo device approve --button`.
 *
 * `askedOn` is an approved browser that stays open and is used afterwards. neod asks there about the new one, with a card on the
 * desktop and a sheet over the page on the phone: the question is waited for before the approval, so that it comes every time,
 * and what it says then is closed as the owner closes it.
 */
export async function signIn(
	page: Page,
	server: MockServer,
	password = PASSWORD,
	opts: { askedOn?: Page } = {},
) {
	await page.goto("/login");
	await page.getByLabel("Password", { exact: true }).fill(password);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.getByText(PRESS_OR_RUN)).toBeVisible();
	const { askedOn } = opts;
	if (askedOn)
		await expect(
			askedOn.getByRole("dialog", { name: "A new browser is waiting" }),
		).toBeVisible();
	await approveNewDevice(server, { button: true });
	await expect(page).toHaveURL(/\/home$/);
	if (!askedOn) return;
	const answered = askedOn.getByRole("dialog", { name: "Already approved" });
	await expect(answered).toContainText("was approved with the power button");
	await answered.getByRole("button", { name: "Close", exact: true }).click();
	await expect(answered).toHaveCount(0);
}

/**
 * Answers the "Confirm it's you" dialog that a critical call opens (set up two-factor, save the access policy, create an API token)
 * with the password. With two-factor on it also needs `code`.
 */
export async function confirmWithPassword(page: Page, code?: string) {
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	if (code) await confirm.getByLabel("Code", { exact: true }).fill(code);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(confirm).toHaveCount(0);
}

/**
 * Log out > confirm; ends on the login page. On the desktop it is in the menu bar's account menu, on the phone under All apps
 * (the app library's footer).
 */
export async function signOut(page: Page) {
	const account = page.getByRole("button", { name: "Account menu" });
	if (await account.count()) {
		await account.click();
		await page.getByRole("menuitem", { name: /Log out/ }).click();
	} else {
		await page
			.getByRole("navigation", { name: "Dock" })
			.getByRole("button", { name: "All apps", exact: true })
			.click();
		await page.getByRole("button", { name: "Log out", exact: true }).click();
	}
	await page
		.getByRole("dialog", { name: "Log out of neod?" })
		.getByRole("button", { name: "Log out", exact: true })
		.click();
	await expect(page).toHaveURL(/\/login$/);
}

/** First-run setup with the names step done: base domain example.test and the fake Cloudflare token (gateway built). */
export async function firstRunSetupWithNames(
	page: Page,
	server: MockServer,
	token: string,
) {
	await page.goto("/");
	await expect(page).toHaveURL(/\/setup$/);
	await page.getByLabel("Setup token").fill(server.setupToken);
	await page.getByLabel("Admin password", { exact: true }).fill(PASSWORD);
	await page.getByLabel("Confirm password").fill(PASSWORD);
	await page.getByRole("button", { name: "Create admin" }).click();
	await expect(page.getByText(PRESS_BUTTON)).toBeVisible();
	await approveNewDevice(server, { button: true });
	await expect(
		page.getByRole("heading", { name: "Names and certificate" }),
	).toBeVisible();
	await page.getByLabel("Base domain").fill("example.test");
	await page.getByLabel("Cloudflare API token").fill(token);
	await page.getByRole("button", { name: "Test token" }).click();
	await expect(page.getByText("Token works for example.test")).toBeVisible();
	await page
		.getByRole("button", { name: "Set up names and certificate" })
		.click();
	await expect(page).toHaveURL(/\/home$/);
}
