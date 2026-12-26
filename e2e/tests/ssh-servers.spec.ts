import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Saved ssh servers against the mock host's pretend computers (`packages/host/src/mock/ssh-servers.ts`): nothing is dialled,
// a session is a local shell behind the same sign-in rules.

test.use({
	serverEnv: { NEO_FEATURES: "home,terminal,terminal.servers,settings" },
});

const SERVER_PASSWORD = "mock-password";
const SESSION_URL = /\/terminal\/[a-z0-9]{10}$/;

const dialog = (page: Page, name: string) =>
	page.getByRole("dialog", { name, exact: true });
const output = (page: Page) => page.locator(".xterm-rows");
const serverRow = (page: Page, name: string) =>
	page.locator(".srv-item").filter({
		has: page.getByRole("button", { name, exact: true }),
	});

/** Confirms the critical call whose dialog lists `summary` (two calls in a row open two dialogs). */
async function confirm(page: Page, summary: string | RegExp) {
	const confirming = dialog(page, "Confirm it's you");
	await expect(confirming.getByText(summary)).toBeVisible();
	await confirming.getByLabel("Password").fill(PASSWORD);
	await confirming.getByRole("button", { name: "Confirm" }).click();
	await expect(confirming.getByText(summary)).toBeHidden();
}

/** Add a server up to the sign-in step: the host key was shown and trusted. */
async function toSignIn(
	page: Page,
	name: string,
	address: string,
	jump?: string,
) {
	await page.goto("/terminal/servers?add=true");
	const add = dialog(page, "Add a server");
	await add.getByLabel("Name", { exact: true }).fill(name);
	await add.getByLabel("Address").fill(address);
	await add.getByLabel("User").fill("user");
	if (jump) await add.getByLabel("Jump host").selectOption({ label: jump });
	await add.getByRole("button", { name: "Check" }).click();
	await expect(
		add.getByText(`${name} answered with this host key`),
	).toBeVisible();
	await add.getByRole("button", { name: "Trust and continue" }).click();
	return add;
}

/** Add with neod's own key, set up with the account's password: two confirmed calls. */
async function addWithKey(
	page: Page,
	name: string,
	address: string,
	options: { password?: string; jump?: string } = {},
) {
	const add = await toSignIn(page, name, address, options.jump);
	await add
		.getByLabel("Password of user")
		.fill(options.password ?? SERVER_PASSWORD);
	await add.getByRole("button", { name: "Set it up" }).click();
	await confirm(page, new RegExp(`^Save the server ${name} `));
	await confirm(page, `Put neod's key on ${name}`);
	return add;
}

async function addWithPassword(page: Page, name: string, address: string) {
	const add = await toSignIn(page, name, address);
	await add.getByRole("radio", { name: /A saved password/ }).check();
	await add.getByLabel("Password of user").fill(SERVER_PASSWORD);
	await add.getByRole("button", { name: "Test", exact: true }).click();
	await confirm(page, new RegExp(`^Save the server ${name} `));
	await expect(add.getByText("Linux 6.12.0")).toBeVisible();
	return add;
}

async function openFromSheet(page: Page, name: string, address: string) {
	await dialog(page, "Add a server")
		.getByRole("button", { name: "Open a session" })
		.click();
	await expect(page).toHaveURL(SESSION_URL);
	await expect(output(page)).toContainText(
		`mock server ${name} (${address}): a local shell stands in for it`,
	);
	return new URL(page.url()).pathname;
}

test.beforeEach(async ({ page, server }) => {
	await pinDomTerminalRenderer(page.context());
	await firstRunSetup(page, server);
});

test("a server with a key: added, a session left and reopened, a file pasted, removed with its key", async ({
	page,
}) => {
	await page.goto("/terminal/servers");
	await expect(
		page.getByText("Save the servers you reach over ssh."),
	).toBeVisible();
	const signIn = await toSignIn(page, "web-02", "192.168.1.50");
	await expect(
		signIn.getByRole("note", { name: "What neod leaves on web-02" }),
	).toContainText("~/.ssh/authorized_keys");
	const add = await addWithKey(page, "web-02", "192.168.1.50");
	await expect(add.getByText("Linux 6.12.0")).toBeVisible();
	const session = await openFromSheet(page, "web-02", "192.168.1.50");

	await page.locator(".xterm-screen").click();
	await page.keyboard.type("echo hello-from-web");
	await page.keyboard.press("Enter");
	await expect(
		page
			.locator(".xterm-rows > div")
			.filter({ hasText: /^hello-from-web\s*$/ }),
	).toBeVisible();

	await page.getByTestId("attach-input").setInputFiles({
		name: "note.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("hello"),
	});
	await expect(page.getByText(/^Pasted as /)).toBeVisible();

	// leaving keeps it running: it is in the open sessions, with the server as its place
	await page.goto("/terminal/sessions");
	const openRow = page
		.getByRole("region", { name: "Open" })
		.getByRole("listitem")
		.filter({ hasText: "web-02" });
	await expect(openRow).toBeVisible();
	// a fresh load of this screen has the tabs' styles without having been on a session
	if (test.info().project.name === "desktop")
		await expect(page.locator(".trm-tabs")).toHaveCSS("display", "flex");
	await openRow.getByRole("link").click();
	await expect(page).toHaveURL(new RegExp(`${session}$`));
	await expect(output(page)).toContainText("hello-from-web");

	await page.goto("/terminal/servers");
	const row = serverRow(page, "web-02");
	await expect(row.getByText(/^Reached /)).toBeVisible();
	await expect(row.getByText(/1 session/)).toBeVisible();
	await row.getByRole("button", { name: "More actions for web-02" }).click();
	// a menu on the desktop, a sheet on a phone
	await page
		.getByRole("menuitem", { name: "Remove" })
		.or(
			dialog(page, "More actions for web-02").getByRole("button", {
				name: "Remove",
			}),
		)
		.click();
	const remove = dialog(page, "Remove “web-02”?");
	await expect(remove).toContainText(
		"Sessions kept in tmux on web-02 keep running there; neod no longer lists them.",
	);
	await remove.getByLabel("Also remove neod's key from web-02").check();
	await remove.getByRole("button", { name: "Remove server" }).click();
	await confirm(page, "Remove the server web-02");
	await expect(
		page.getByText("Save the servers you reach over ssh."),
	).toBeVisible();
});

test("without tmux on the server, the session is kept in neod and says so", async ({
	page,
}) => {
	const add = await addWithKey(page, "db-01", "192.168.1.51");
	await expect(add.getByText("no: sessions are kept in neod")).toBeVisible();
	await openFromSheet(page, "db-01", "192.168.1.51");
	await expect(page.getByRole("note")).toHaveText(
		"This session lives in neod: it ends if the connection to db-01 drops or neod restarts. Install tmux on db-01 to keep sessions there.",
	);
	// leaving the shell is no dropped connection
	await page.locator(".xterm-screen").click();
	await page.keyboard.type("exit");
	await page.keyboard.press("Enter");
	await expect(page.getByText("Process exited (code 0)")).toBeVisible();
	await expect(page.getByRole("button", { name: "Start again" })).toBeVisible();
	await expect(page.getByText(/dropped. This session/)).toHaveCount(0);
});

test("a server that stops being reachable, and one whose host key changed", async ({
	page,
}) => {
	// 10.0.0.5 is only reached through the jump host
	await addWithKey(page, "bastion", "bastion.example.com", {
		password: "mock-jump-password",
	});
	const add = await addWithKey(page, "inner", "10.0.0.5", { jump: "bastion" });
	await expect(add.getByText("Linux 6.12.0")).toBeVisible();
	const session = await openFromSheet(page, "inner", "10.0.0.5");

	await page.goto("/terminal/servers");
	await serverRow(page, "inner")
		.getByRole("button", { name: "inner", exact: true })
		.click();
	const details = dialog(page, "inner");
	await details.getByLabel("Jump host").selectOption({ label: "None" });
	await details.getByRole("button", { name: "Save", exact: true }).click();
	await details.getByRole("button", { name: "Close" }).first().click();
	const row = serverRow(page, "inner");
	await row.getByRole("button", { name: "Open session" }).click();
	await expect(row.getByText(/^Not reachable since /)).toBeVisible();

	await page.goto(session);
	const card = page.getByRole("alertdialog", { name: /^Not reachable since / });
	await expect(card).toBeVisible();
	await expect(card.getByRole("button", { name: "Try again" })).toBeVisible();
	await expect(
		card.getByRole("link", { name: "Open server settings" }),
	).toBeVisible();

	// 192.168.1.52 gets another host key once neod's key was put on it
	const changed = await addWithKey(page, "web-04", "192.168.1.52");
	await expect(
		changed.getByText(/answered with a different host key/),
	).toBeVisible();
	await page.goto("/terminal/servers");
	const web = serverRow(page, "web-04");
	await expect(web.getByText("Host key changed: not connected")).toBeVisible();
	await web.getByRole("button", { name: "Review host key" }).click();
	const review = dialog(page, "web-04");
	await expect(review.getByText(/^Trusted on /)).toBeVisible();
	await expect(review.getByText("Answered now")).toBeVisible();
	const trust = review.getByRole("button", { name: "Trust the new key" });
	await expect(trust).toBeEnabled();
	await trust.click();
	await confirm(page, "Trust the host key of web-04");
	await expect(trust).toBeHidden();
});

test("a server that takes only a password: saved, a wrong one refused, and no key instead", async ({
	page,
}) => {
	const add = await toSignIn(page, "nas-01", "192.168.1.53");
	await expect(
		add.getByRole("radio", { name: /A saved password/ }),
	).toBeChecked();
	await expect(
		add.getByRole("radio", { name: /A key neod makes/ }),
	).toBeDisabled();
	await add.getByLabel("Password of user").fill(SERVER_PASSWORD);
	await add.getByRole("button", { name: "Test", exact: true }).click();
	await confirm(page, /^Save the server nas-01 /);
	await openFromSheet(page, "nas-01", "192.168.1.53");

	await page.goto("/terminal/servers");
	await serverRow(page, "nas-01")
		.getByRole("button", { name: "nas-01", exact: true })
		.click();
	const details = dialog(page, "nas-01");
	await expect(details.getByText(/^Saved since /)).toBeVisible();
	const field = details.getByLabel("Password of user");
	await field.fill("not-the-password");
	await details.getByRole("button", { name: "Change password" }).click();
	await confirm(page, "Save the password of user on nas-01");
	await expect(details.getByText("Wrong user or password.")).toBeVisible();
	await expect(field).toHaveValue("");

	await details.getByRole("button", { name: "Use a key instead" }).click();
	await confirm(page, /^Put neod's key on nas-01 /);
	await expect(details.getByText(/The password stays saved\./)).toBeVisible();

	// another address: the saved password and the host key were for the old one
	await details.getByLabel("Address").fill("192.168.1.54");
	await expect(
		details.getByText(
			"The saved password and the trusted host key of nas-01 are cleared; check the server again.",
		),
	).toBeVisible();
	await details.getByRole("button", { name: "Save", exact: true }).click();
	await expect(details.getByText("No password is saved.")).toBeVisible();
});

test("a saved password that stops working: the tab waits, then connects once it is entered again", async ({
	page,
}) => {
	await addWithPassword(page, "build-01", "192.168.1.57");
	await dialog(page, "Add a server")
		.getByRole("button", { name: "Open a session" })
		.click();
	await expect(page).toHaveURL(SESSION_URL);
	const session = new URL(page.url()).pathname;
	const card = page.getByRole("alertdialog", {
		name: "Saved password refused: not signed in",
	});
	await expect(card).toContainText(
		"build-01 refused the saved password for user.",
	);
	await expect(card.getByRole("button", { name: "Try again" })).toHaveCount(0);

	await card.getByRole("link", { name: "Open server settings" }).click();
	const details = dialog(page, "build-01");
	await details.getByLabel("Password of user").fill("mock-new-password");
	await details.getByRole("button", { name: "Enter the password" }).click();
	await confirm(page, "Save the password of user on build-01");
	await expect(details.getByText(/^Saved since /)).toBeVisible();

	await page.goto(session);
	await expect(output(page)).toContainText("mock server build-01");
});

test("servers that ask for more than a password say so, and nothing is saved", async ({
	page,
}) => {
	for (const [name, address, text] of [
		["otp-01", "192.168.1.54", /asks for a one-time code at every login/],
		["old-01", "192.168.1.56", /asks to change the password of user/],
	] as const) {
		const add = await toSignIn(page, name, address);
		await add.getByRole("radio", { name: /A saved password/ }).check();
		await add.getByLabel("Password of user").fill(SERVER_PASSWORD);
		await add.getByRole("button", { name: "Test", exact: true }).click();
		await confirm(page, new RegExp(`^Save the server ${name} `));
		await expect(add.getByText(text)).toBeVisible();
		await expect(add.getByLabel("Password of user")).toHaveValue("");
	}
	await page.goto("/terminal/servers");
	await expect(
		page.getByText("Save the servers you reach over ssh."),
	).toBeVisible();
});

// Files on a saved server, over the mock host's pretend SFTP server: the Files app's own window (the desktop) and screens
// (the phone).
test.describe("its files", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: "home,terminal,terminal.servers,settings,desktop",
		},
	});

	/** Chooses from a row's actions: a menu on the desktop, a sheet on a phone. */
	async function act(page: Page, name: string, action: RegExp) {
		await appFrame(page, "files")
			.getByRole("button", { name: `Actions for ${name}` })
			.click();
		await page
			.getByRole("menuitem", { name: action })
			.or(
				dialog(page, `Actions for ${name}`).getByRole("button", {
					name: action,
				}),
			)
			.click();
	}

	test("listed under Servers and browsed: upload, download, rename, delete; what a server cannot do is left out", async ({
		page,
		isMobile,
	}) => {
		const add = await addWithKey(page, "web-02", "192.168.1.50");
		await expect(add.getByText("Linux 6.12.0")).toBeVisible();

		await gotoApp(page, "/files");
		const files = appFrame(page, "files");
		if (isMobile) {
			await files
				.getByRole("list", { name: "Servers" })
				.getByRole("link", { name: /web-02/ })
				.click();
			await files
				.getByRole("list", { name: "Places" })
				.getByRole("link", { name: /^Home/ })
				.click();
		} else
			await files
				.getByRole("navigation", { name: "Servers" })
				.getByRole("button", { name: "web-02" })
				.click();
		const banner = files.getByRole("region", { name: "Remote files" });
		await expect(banner).toContainText("user@192.168.1.50 · over SFTP");
		const row = (name: string) => files.getByRole("row", { name, exact: true });
		await expect(row("README.txt")).toBeVisible();

		await files.getByTestId("fb-picker").setInputFiles({
			name: "note.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("from the browser"),
		});
		await expect(row("note.txt")).toBeVisible();

		const downloading = page.waitForEvent("download");
		await act(page, "note.txt", /^Download$/);
		const download = await downloading;
		expect(download.suggestedFilename()).toBe("note.txt");
		expect(readFileSync(await download.path(), "utf8")).toBe(
			"from the browser",
		);

		await act(page, "note.txt", /^Rename/);
		const rename = dialog(page, "Rename");
		await rename.getByLabel("New name").fill("renamed.txt");
		await rename.getByRole("button", { name: "Rename" }).click();
		await expect(row("renamed.txt")).toBeVisible();
		await expect(row("note.txt")).toHaveCount(0);

		await act(page, "renamed.txt", /^Delete/);
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Delete file" })
			.click();
		await expect(row("renamed.txt")).toHaveCount(0);

		await files.getByRole("button", { name: "Actions for logs" }).click();
		const offered = (name: RegExp) =>
			page
				.getByRole("menuitem", { name })
				.or(dialog(page, "Actions for logs").getByRole("button", { name }));
		await expect(offered(/^Info$/)).toBeVisible();
		await expect(offered(/^Download as zip$/)).toHaveCount(0);
		await expect(offered(/^Copy to/)).toHaveCount(0);
	});

	test("opened from the Files button of a session on the server", async ({
		page,
		isMobile,
	}) => {
		test.skip(Boolean(isMobile), "the phone's Terminal has its own bar");
		const add = await addWithKey(page, "web-02", "192.168.1.50");
		await expect(add.getByText("Linux 6.12.0")).toBeVisible();
		await openFromSheet(page, "web-02", "192.168.1.50");
		await page.getByRole("button", { name: /^Files/ }).click();
		const files = appFrame(page, "files");
		await expect(
			files.getByRole("region", { name: "Remote files" }),
		).toContainText("web-02");
		await expect(
			files.getByRole("button", { name: "Open this folder in the terminal" }),
		).toBeVisible();
	});
});

test("Claude Code on a server: off until it is switched on, confirmed, and off again", async ({
	page,
}) => {
	const add = await addWithKey(page, "web-02", "192.168.1.50");
	await expect(add.getByText("Linux 6.12.0")).toBeVisible();
	await openFromSheet(page, "web-02", "192.168.1.50");
	const openDetails = async () => {
		await page.goto("/terminal/servers");
		await serverRow(page, "web-02")
			.getByRole("button", { name: "web-02", exact: true })
			.click();
		return dialog(page, "web-02").getByRole("region", { name: "Claude Code" });
	};
	const section = await openDetails();
	const toggle = section.getByRole("switch", { name: "Claude Code" });
	await expect(toggle).not.toBeChecked();
	await expect(section).toContainText(
		"Installs neod's plugin for the user “user” on this server.",
	);

	await section.locator(".switch").click();
	await confirm(page, "Install neod's Claude Code plugin on web-02");
	await expect(toggle).toBeChecked();
	// a session runs there: neod's listener is up within a moment
	await expect(async () => {
		await expect(
			(await openDetails()).getByText("neod hears from web-02."),
		).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 30_000 });

	await section.locator(".switch").click();
	await confirm(page, "Switch Claude Code off for web-02");
	await expect(toggle).not.toBeChecked();
	await expect(section.getByText(/may still be there/)).toHaveCount(0);
});

test("Claude Code on a server: its conversation as a chat, written to, and kept while the server is away", async ({
	page,
}) => {
	const add = await addWithKey(page, "web-02", "192.168.1.50");
	await expect(add.getByText("Linux 6.12.0")).toBeVisible();
	const session = await openFromSheet(page, "web-02", "192.168.1.50");
	await page.goto("/terminal/servers");
	await serverRow(page, "web-02")
		.getByRole("button", { name: "web-02", exact: true })
		.click();
	const section = dialog(page, "web-02").getByRole("region", {
		name: "Claude Code",
	});
	await section.locator(".switch").click();
	await confirm(page, "Install neod's Claude Code plugin on web-02");
	await expect(section.getByRole("switch")).toBeChecked();

	// the switch to the chat, as for a machine
	await page.goto(session);
	await page.getByRole("button", { name: "Chat", exact: true }).click({
		timeout: 40_000,
	});
	const chat = page.locator(".cv-chat");
	await expect(
		chat.getByText("Is the disk of this computer nearly full?"),
	).toBeVisible();

	const box = chat.locator("textarea").first();
	const send = chat.getByRole("button", { name: "Send", exact: true });
	await box.fill("hello from the panel");
	await send.click();
	await expect(chat.getByText("You wrote 20 characters.")).toBeVisible({
		timeout: 20_000,
	});

	// the pretend computer stops answering for a moment: the chat stays, says so, and goes on by itself
	await box.fill("mock: sleep");
	await send.click();
	await expect(chat.getByText("web-02 is away, retrying")).toBeVisible({
		timeout: 20_000,
	});
	await expect(chat.getByText("You wrote 20 characters.")).toBeVisible();
	await expect(chat.getByText("You wrote 11 characters.")).toBeVisible({
		timeout: 40_000,
	});
	await expect(chat.getByText("web-02 is away, retrying")).toHaveCount(0);
	await expect(chat.getByText("You wrote 11 characters.")).toHaveCount(1);
});

test.describe("VS Code on a server", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: "home,terminal,terminal.servers,settings,vscode",
		},
	});

	const OFF =
		"VS Code is off for web-02. Switch it on under Servers › web-02 › VS Code.";

	test("off until its switch, which the greyed entry names; confirmed, and off again", async ({
		page,
		isMobile,
	}) => {
		const add = await addWithKey(page, "web-02", "192.168.1.50");
		await expect(add.getByText("Linux 6.12.0")).toBeVisible();
		const session = await openFromSheet(page, "web-02", "192.168.1.50");
		const menu = async () => {
			await page.goto(session);
			await expect(output(page)).toContainText("a local shell stands in");
			// the phone's header keeps the VS Code entries in its "More" menu
			await page
				.getByRole("button", {
					name: isMobile ? "More" : "Open in VS Code",
					exact: true,
				})
				.click();
		};
		const openDetails = async () => {
			await page.goto("/terminal/servers");
			await serverRow(page, "web-02")
				.getByRole("button", { name: "web-02", exact: true })
				.click();
			return dialog(page, "web-02").getByRole("region", { name: "VS Code" });
		};

		await menu();
		await expect(page.getByText(OFF)).toBeVisible();

		const section = await openDetails();
		const toggle = section.getByRole("switch", { name: "VS Code" });
		await expect(toggle).not.toBeChecked();
		await expect(section).toContainText(
			"Installs a VS Code server for the user “user” on this server, runs it only while it is used, and lets neod's key open connections to that program",
		);
		await section.locator(".switch").click();
		await confirm(page, "Switch VS Code on for web-02");
		await expect(toggle).toBeChecked();

		// on: what is missing on the mock host is the gateway, as for a machine
		await menu();
		await expect(
			page.getByText(/needs the Desktop view and the gateway/),
		).toBeVisible();
		await expect(page.getByText(OFF)).toHaveCount(0);

		const again = await openDetails();
		await again.locator(".switch").click();
		await confirm(page, "Switch VS Code off for web-02");
		await expect(
			again.getByRole("switch", { name: "VS Code" }),
		).not.toBeChecked();
		await expect(again.getByText(/Still on web-02/)).toHaveCount(0);
	});
});
