import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import {
	type FakeAnthropic,
	startFakeAnthropic,
} from "../../tests/support/fake-anthropic/server.ts";
import { test as base, startMockServer } from "./mock-server.ts";
import { firstRunSetup } from "./session.ts";

export { expect } from "@playwright/test";
export {
	computerCall,
	type FakeAnthropic,
	type FakeTurn,
} from "../../tests/support/fake-anthropic/server.ts";

/** The key every Assistant spec stores. The fake Anthropic refuses any other (`expectKey`). */
export const API_KEY = "sk-ant-e2e-FakeKeyAbcdefghijklmnopqrstuv";

/** The features the Assistant specs run with: the machines, the terminal (the host shell's rule) and the Assistant. */
export const ASSISTANT_FEATURES = "home,machines,terminal,settings,assistant";

const PRELOAD = fileURLToPath(
	new URL("../support/assistant-host-preload.mjs", import.meta.url),
);

/**
 * A test with a fake Anthropic API per test and a server that talks to it (`ANTHROPIC_BASE_URL`, no product change: the SDK reads
 * it). The mock host is decorated with a host shell that runs nothing and a scripted guest (`e2e/support/assistant-host.mjs`).
 * No call leaves the machine.
 */
export const test = base.extend<{ fake: FakeAnthropic }>({
	fake: async ({ browserName: _browser }, use) => {
		const fake = await startFakeAnthropic(0, { expectKey: API_KEY });
		await use(fake);
		await fake.close();
	},
	server: async ({ fake, serverEnv }, use) => {
		const server = await startMockServer({
			NEO_FEATURES: ASSISTANT_FEATURES,
			...serverEnv,
			ANTHROPIC_BASE_URL: `${fake.url}/v1`,
			NEO_E2E_ASSISTANT: "1",
			E2E_NODE_ARGS: `--import ${PRELOAD}`,
		});
		await use(server);
		await server.stop();
	},
});

/**
 * Holds the `n`th answer of the script (the one asked for as request number `n`) until `release()`; the answers before it go
 * straight through. The fake's own `holdNext` holds the next answer only, so a run that must stay busy at a later step arms
 * `n` holds in a row and lets the first `n - 1` go at once.
 */
export function holdAnswer(fake: FakeAnthropic, n: number) {
	const holds = Array.from({ length: n }, () => fake.holdNext());
	for (const hold of holds.slice(0, -1)) hold.release();
	const last = holds.at(-1);
	if (!last) throw new Error("holdAnswer needs n >= 1");
	return last;
}

/** The text box of the composer. */
export const composer = (page: Page) =>
	page.getByRole("textbox", { name: "Message the Assistant" });

/** Types a message and sends it. */
export async function send(page: Page, text: string) {
	await composer(page).fill(text);
	await page.getByRole("button", { name: "Send" }).click();
}

/** Sets up the owner, opens the Assistant and stores the API key through its settings (the key check is not pressed: it would ask the real API). */
export async function openAssistant(
	page: Page,
	server: Parameters<typeof firstRunSetup>[1],
	opts: { key?: boolean } = {},
) {
	await firstRunSetup(page, server);
	await page.goto("/assistant");
	await expect(assistantFrame(page)).toBeVisible();
	// the desktop's window opens on a new chat; the phone's app on its chat list
	if (isPhone(page)) await newChat(page);
	await expect(composer(page)).toBeVisible();
	if (opts.key !== false) await storeKey(page);
}

/** The phone shows one screen at a time (the chat list is its root); the desktop has the list beside the thread. */
export const isPhone = (page: Page) =>
	(page.viewportSize()?.width ?? 1440) < 700;

/** The frame of the Assistant app (a window on the desktop, the full screen app on the phone). */
export const assistantFrame = (page: Page) =>
	page.locator('[data-app-frame="assistant"]').first();

/** Starts a fresh chat: the rail's button on the desktop; on the phone the chat list is the root, so a chat goes back to it first. */
export async function newChat(page: Page) {
	if (isPhone(page) && (await composer(page).count()))
		await page.getByRole("button", { name: "Back to Assistant" }).click();
	await assistantFrame(page)
		.getByRole("button", { name: "New chat", exact: true })
		.click();
	await expect(composer(page)).toBeVisible();
}

/** Opens the settings pane of the Assistant (from the chat list; on the phone a chat goes back to the list first). */
export async function openSettings(page: Page) {
	const frame = assistantFrame(page);
	if (isPhone(page)) {
		if (await composer(page).count())
			await page.getByRole("button", { name: "Back to Assistant" }).click();
		await frame
			.getByRole("complementary", { name: "Chats" })
			.getByRole("button", { name: "Assistant settings", exact: true })
			.click();
		await expect(frame.getByText("Default model")).toBeVisible();
	} else {
		await frame
			.getByRole("button", { name: "Assistant settings", exact: true })
			.click();
		await expect(
			frame.getByRole("button", { name: "Back to the chat" }),
		).toBeVisible();
	}
}

/** Leaves a pane for the chat: the pane's own way back on the desktop; on the phone back to the list, then a new chat. */
export async function backToChat(page: Page) {
	if (isPhone(page)) {
		await page.getByRole("button", { name: "Back to Assistant" }).click();
		await assistantFrame(page)
			.getByRole("button", { name: "New chat", exact: true })
			.click();
	} else {
		await assistantFrame(page)
			.getByRole("button", { name: "Back to the chat" })
			.click();
	}
	await expect(composer(page)).toBeVisible();
}

/** Stores the API key in the settings pane (the key check is not pressed: it would ask the real API). */
export async function storeKey(page: Page) {
	await openSettings(page);
	await page.getByLabel("Add key").fill(API_KEY);
	await page.getByRole("button", { name: "Save key" }).click();
	await expect(page.getByText(/ends in/i).first()).toBeVisible();
	await backToChat(page);
}

/** Sets a number of the settings pane (it is closed again). */
export async function setSetting(page: Page, label: string, value: number) {
	await openSettings(page);
	const field = page.getByLabel(label);
	await field.fill(String(value));
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText("Unsaved changes")).toHaveCount(0);
	await backToChat(page);
}
