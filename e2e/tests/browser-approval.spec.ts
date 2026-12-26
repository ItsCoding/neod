import { request as httpRequest } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// A new browser approved, refused or answered from a browser that is approved already (docs/browser-approval.md). The home
// network of the mock host offers approval from devices; a browser is a context of its own (its own cookies).

const NEW_PASSWORD = "staple gravel window tree";

/**
 * Only one browser per address may wait, and every browser here comes from 127.0.0.1. This sends a context's calls from
 * another loopback address, as a second machine would.
 */
async function fromAddress(
	context: BrowserContext,
	server: MockServer,
	address: string,
) {
	const { hostname, port } = new URL(server.baseURL);
	await context.route("**/trpc/**", async (route) => {
		const request = route.request();
		const { pathname, search } = new URL(request.url());
		const body = request.postDataBuffer();
		const answer = await new Promise<{
			status: number;
			headers: Record<string, string>;
			body: Buffer;
		}>((resolve, reject) => {
			void request.allHeaders().then((headers) => {
				const sent = httpRequest(
					{
						host: hostname,
						port,
						localAddress: address,
						method: request.method(),
						path: `${pathname}${search}`,
						headers,
					},
					(response) => {
						const chunks: Buffer[] = [];
						response.on("data", (chunk: Buffer) => chunks.push(chunk));
						response.on("end", () =>
							resolve({
								status: response.statusCode ?? 500,
								headers: Object.fromEntries(
									Object.entries(response.headers).map(([name, value]) => [
										name,
										// several cookies travel as one header per line
										Array.isArray(value) ? value.join("\n") : String(value),
									]),
								),
								body: Buffer.concat(chunks),
							}),
						);
					},
				);
				sent.on("error", reject);
				sent.end(body ?? undefined);
			}, reject);
		});
		await route.fulfill(answer);
	});
}

/** A browser neod does not know yet, signed in up to the wait for its approval. */
async function newBrowser(
	browser: Browser,
	server: MockServer,
	opts: { from?: string; password?: string } = {},
) {
	const context = await browser.newContext({ baseURL: server.baseURL });
	if (opts.from) await fromAddress(context, server, opts.from);
	const page = await context.newPage();
	await page.goto("/login");
	await page
		.getByLabel("Password", { exact: true })
		.fill(opts.password ?? PASSWORD);
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(
		page.getByRole("heading", { name: "Approve this browser" }),
	).toBeVisible();
	const command = await page
		.getByText(/sudo neo device approve [a-z0-9]{6}/)
		.textContent();
	const code = /approve ([a-z0-9]{6})/.exec(command ?? "")?.[1] ?? "";
	return { context, page, code };
}

const popup = (page: Page, name = "A new browser is waiting") =>
	page.getByRole("dialog", { name });

/** Types the code into the popup and presses Approve; `confirm` answers the check that it is the owner. */
async function approve(page: Page, code: string, confirm: boolean) {
	const dialog = page.getByRole("dialog", {
		name: /waiting/,
	});
	await dialog.getByLabel(/Code on the/).fill(code);
	await dialog.getByRole("button", { name: "Approve browser" }).click();
	if (!confirm) return;
	const check = page.getByRole("dialog", { name: "Confirm it's you" });
	await check.getByLabel("Password").fill(PASSWORD);
	await check.getByRole("button", { name: "Confirm" }).click();
}

const wrongFor = (code: string) => (code === "222222" ? "333333" : "222222");

test("approve: the popup, a wrong code, the code, and the list says who approved", async ({
	browser,
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const other = await newBrowser(browser, server);
	await expect(popup(page)).toBeVisible();
	await expect(popup(page)).toContainText("Home network");

	// closed, it is found again in what needs attention
	await popup(page).getByRole("button", { name: "Close for now" }).click();
	await expect(popup(page)).toBeHidden();
	await page.goto("/home");
	await expect(page.getByText("A new browser is waiting")).toBeVisible();
	await expect(popup(page)).toBeHidden();
	await page
		.getByRole("link", { name: "Open A new browser is waiting" })
		.click();
	await expect(popup(page)).toBeVisible();

	await approve(page, wrongFor(other.code), true);
	await expect(popup(page).getByRole("alert")).toHaveText(
		"That is not the code. 2 tries left.",
	);
	// the confirmation is kept for this browser
	await approve(page, other.code, false);
	await expect(popup(page, "Browser approved")).toBeVisible();
	await expect(other.page).toHaveURL(/\/home$/);

	await popup(page, "Browser approved")
		.getByRole("button", { name: "See known browsers" })
		.click();
	await expect(page.getByText(/approved by /).first()).toBeVisible();
	await expect(
		page.getByRole("heading", { name: "Browser approvals" }),
	).toBeVisible();
	await other.context.close();
});

test("the settings per network: the note stands apart and every choice can be read", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	// what an update from a version without approval from devices leaves behind
	const db = new DatabaseSync(server.dbPath);
	try {
		db.exec("pragma busy_timeout = 5000");
		db.exec(
			`insert into setting (key, value, updated_at) values ('signin.devicesNote', 'true', ${Date.now()})`,
		);
	} finally {
		db.close();
	}
	await gotoApp(page, "/settings/access");
	const note = page
		.getByRole("status")
		.or(page.locator(".banner"))
		.filter({ hasText: "New: approve a browser from your devices" })
		.first();
	await expect(note).toBeVisible();
	const heading = page.getByRole("heading", { name: "Sign-in", exact: true });
	const above = await note.boundingBox();
	const below = await heading.boundingBox();
	if (!above || !below) throw new Error("not on screen");
	expect(below.y - (above.y + above.height)).toBeGreaterThanOrEqual(12);

	for (const network of ["Home network", "Tailscale", "Internet"]) {
		const choice = page.getByLabel(`New browsers on ${network}`);
		await choice.selectOption("device-button");
		const fits = await choice.evaluate((node) => {
			const select = node as HTMLSelectElement;
			const style = getComputedStyle(select);
			const pen = document.createElement("canvas").getContext("2d");
			if (!pen) return false;
			pen.font = style.font;
			const words = select.options[select.selectedIndex]?.text ?? "";
			return (
				pen.measureText(words).width <=
				select.clientWidth -
					Number.parseFloat(style.paddingLeft) -
					Number.parseFloat(style.paddingRight)
			);
		});
		expect(fits, network).toBe(true);
	}
});

test("refuse: that was not me, then change the password", async ({
	browser,
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const other = await newBrowser(browser, server);
	await popup(page).getByRole("button", { name: "That was not me" }).click();
	await expect(
		other.page.getByRole("heading", { name: "This browser was not approved" }),
	).toBeVisible();

	await popup(page, "Refused")
		.getByRole("button", { name: "Change password" })
		.click();
	await page.getByLabel("Password now").fill(PASSWORD);
	await page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
	await page.getByLabel("New password again").fill(NEW_PASSWORD);
	await page.getByRole("button", { name: "Change password" }).click();
	await expect(page.getByText("Password changed")).toBeVisible();
	await expect(page.getByText("Refused, not you")).toBeVisible();

	// the old password opens nothing any more, the new one leads to the wait
	await other.page.getByRole("button", { name: "Back to sign in" }).click();
	await other.page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await other.page.getByRole("button", { name: "Sign in" }).click();
	await expect(other.page.getByText("Invalid credentials")).toBeVisible();
	await other.page.getByLabel("Password", { exact: true }).fill(NEW_PASSWORD);
	await other.page.getByRole("button", { name: "Sign in" }).click();
	await expect(
		other.page.getByRole("heading", { name: "Approve this browser" }),
	).toBeVisible();
	await other.context.close();
});

test("two browsers wait: the code goes to the one picked, and another device says who answered", async ({
	browser,
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	// a second approved device to answer beside the first
	const laptop = await newBrowser(browser, server);
	await approve(page, laptop.code, true);
	await expect(laptop.page).toHaveURL(/\/home$/);
	await popup(page, "Browser approved")
		.getByRole("button", { name: "Done" })
		.click();

	const first = await newBrowser(browser, server);
	const second = await newBrowser(browser, server, { from: "127.0.0.2" });
	await expect(first.page.getByText(/The power button is off/)).toBeVisible();
	const both = popup(page, "2 browsers are waiting");
	await expect(both).toBeVisible();
	await expect(popup(laptop.page, "2 browsers are waiting")).toBeVisible();

	await both.getByRole("radio").nth(1).check();
	// the confirmation of a moment ago was spent on the approval it let through
	await approve(page, second.code, true);
	await expect(popup(page, "Browser approved")).toBeVisible();
	await expect(second.page).toHaveURL(/\/home$/);
	await popup(page, "Browser approved")
		.getByRole("button", { name: "Done" })
		.click();

	// one is left, on both devices: refused on the first, the second says so
	await expect(popup(laptop.page)).toBeVisible();
	await popup(page).getByRole("button", { name: "That was not me" }).click();
	await expect(popup(laptop.page, "Already refused")).toContainText(
		"Nothing was approved.",
	);
	await expect(
		first.page.getByRole("heading", { name: "This browser was not approved" }),
	).toBeVisible();
	for (const made of [laptop, first, second]) await made.context.close();
});
