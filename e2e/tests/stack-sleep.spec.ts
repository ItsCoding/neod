import { rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { stackEntry } from "../fixtures/docker.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// Sleep when idle on the mock host. The mock has no Caddy: the spec answers for the stack's private name itself and asks
// neo's waker what the gate of a sleeping route asks (gateway/caddy-sleep.ts; the real Caddy is covered by
// gateway/caddy-sleep.caddy.test.ts).
test.use({ serverEnv: { NEO_FEATURES: DOCKER_FEATURES } });

const HOST = "jellyfin.lab.example.test";
const APP = "<!doctype html><title>app</title><h1>Jellyfin app</h1>";

/** The gate of the sleeping route, for every request the browser makes to the name. */
async function gate(page: Page, socketPath: string, slot: string) {
	await page.route(`https://${HOST}/**`, async (route) => {
		const asked = route.request();
		const headers = await asked.allHeaders();
		const passed = Object.fromEntries(
			["accept", "sec-fetch-mode", "sec-fetch-site", "sec-purpose"].flatMap(
				(name) => (headers[name] ? [[name, headers[name] as string]] : []),
			),
		);
		const answer = await new Promise<{
			status: number;
			headers: Record<string, string>;
			body: string;
		}>((resolve, reject) => {
			const req = request(
				{
					socketPath,
					path: `/wake${new URL(asked.url()).pathname}`,
					headers: {
						...passed,
						host: HOST,
						"x-neo-wake": slot,
						"x-neo-wake-tier": "internal",
						"x-neo-wake-method": asked.method(),
						"x-neo-wake-client": "192.168.1.30",
					},
				},
				(res) => {
					let body = "";
					res.on("data", (chunk) => {
						body += chunk;
					});
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							headers: res.headers as Record<string, string>,
							body,
						}),
					);
				},
			);
			req.on("error", reject);
			req.end();
		});
		if (answer.headers["x-neo-proceed"] === "1")
			return route.fulfill({ contentType: "text/html", body: APP });
		return route.fulfill(answer);
	});
}

test("sleep when idle: the card, Sleep now, the waiting page, badges and history", async ({
	page,
	server,
}) => {
	// two visits wait out the waker's eight seconds and a deploy
	test.setTimeout(120_000);
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);

	await gotoApp(page, "/docker/jellyfin/settings");
	const card = page
		.locator(".card")
		.filter({ has: page.getByRole("switch", { name: "Sleep when idle" }) });
	await expect(
		card.getByText("Publish a private or Cloudflare URL first."),
	).toBeVisible();
	await expect(card.getByRole("switch")).toBeDisabled();

	await gotoApp(page, "/docker/jellyfin/publishing");
	await page.getByRole("button", { name: "Add internal name" }).click();
	const dialog = page.getByRole("dialog", { name: "Add internal name" });
	await dialog.getByRole("button", { name: "Add name" }).click();
	await expect(dialog).toHaveCount(0);

	// the name gets its address on the next deploy
	await gotoApp(page, "/docker/jellyfin/settings");
	await expect(
		card.getByText("Deploy the stack again so that its URL reaches it."),
	).toBeVisible();
	await page.getByRole("button", { name: "Redeploy" }).click();
	const deploy = page.getByRole("dialog");
	await deploy.getByRole("button", { name: "Redeploy" }).click();
	await expect(deploy.getByText(/Deployed as r\d/)).toBeVisible({
		timeout: 30_000,
	});
	await deploy.getByRole("button", { name: "Close" }).first().click();

	await gotoApp(page, "/docker/jellyfin/settings");
	await expect(card.getByRole("switch")).toBeEnabled({ timeout: 30_000 });
	await card.locator("label.switch").click();
	await expect(card.getByRole("status", { name: "Sleep state" })).toHaveText(
		"Running",
	);
	await expect(card.getByText(/Background jobs stop with it/)).toBeVisible();
	await card.getByRole("button", { name: "Pause", exact: true }).click();
	await expect(card.getByText(/Pause keeps all memory in use/)).toBeVisible();
	await card.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(card.getByText(/Pause keeps all memory/)).toHaveCount(0);

	// the slot of the private route, as the gateway's configuration would carry it
	const view = await (
		await page.request.get(
			`/trpc/stacks.sleep.get?input=${encodeURIComponent('{"name":"jellyfin"}')}`,
		)
	).json();
	const slot = view.result.data.urls[0].slot as string;

	await card.getByRole("button", { name: "Sleep now" }).click();
	await expect(card.getByRole("status", { name: "Sleep state" })).toHaveText(
		"Asleep",
	);
	await gotoApp(page, "/docker");
	await expect(stackEntry(page, "jellyfin")).toContainText("Asleep");

	// a visit: the app is held back, so the visitor gets the waiting page, which reloads into the app
	const sleepDir = join(server.dir, "sleep");
	await writeFile(join(sleepDir, "not-ready"), "");
	const visitor = await page.context().newPage();
	await gate(visitor, join(sleepDir, "wake.sock"), slot);
	await visitor.goto(`https://${HOST}/library`);
	await expect(
		visitor.getByRole("heading", { name: "Waking jellyfin…" }),
	).toBeVisible({ timeout: 20_000 });
	await rm(join(sleepDir, "not-ready"));
	await expect(
		visitor.getByRole("heading", { name: "Jellyfin app" }),
	).toBeVisible({ timeout: 20_000 });
	expect(visitor.url()).toBe(`https://${HOST}/library`);
	await visitor.close();

	await gotoApp(page, "/docker/jellyfin/settings");
	await expect(card.getByRole("status", { name: "Sleep state" })).toHaveText(
		"Running",
	);
	await card.getByText("Wake history (30 days)").click();
	await expect(card.getByText("LAN 1")).toBeVisible();
	await expect(card.getByText("1 wake", { exact: true })).toBeVisible();
});
