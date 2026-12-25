import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { firstRunSetup } from "../fixtures/session.ts";
import { bothHalvesTappable } from "../fixtures/view-switch.ts";

// The phone header of a session on a machine that runs Claude Code (saved servers: `ssh-claude-approvals.spec.ts`; the
// header is one and the same). The mock host runs no Claude on a machine, so the answer of the look for one is set here.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,terminal.vms,settings,desktop",
	},
});

test("on the phone both halves of the Chat | Terminal switch can be tapped", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone header is the phone's");
	await pinDomTerminalRenderer(page.context());
	await page.route(/\/trpc\/[^?]*terminal\.claude\.probe/, async (route) => {
		const response = await route.fetch();
		const names = decodeURIComponent(new URL(route.request().url()).pathname)
			.split("/trpc/")[1]
			?.split(",");
		const answers = (await response.json()) as unknown[];
		for (const [at, name] of (names ?? []).entries())
			if (name === "terminal.claude.probe")
				answers[at] = { result: { data: { present: true, state: "idle" } } };
		await route.fulfill({ response, json: answers });
	});
	await firstRunSetup(page, server);
	await page.goto("/terminal/new?target=vm-web");
	const sheet = page.getByRole("dialog", { name: "New terminal session" });
	await sheet.getByLabel("Session name").fill("claude");
	await sheet.getByRole("button", { name: "Create session" }).click();
	await expect(page.locator(".trm-pstat")).toContainText(
		/Controller|Connected/,
	);
	await expect(page.locator(".trm-ph-n")).toContainText("claude");
	await bothHalvesTappable(page);
});
