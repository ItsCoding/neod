import { readFileSync } from "node:fs";
import { picturesOf } from "../../tests/support/fake-anthropic/rules.ts";
import {
	API_KEY,
	composer,
	expect,
	type FakeAnthropic,
	holdAnswer,
	isPhone,
	newChat,
	openAssistant,
	send,
	setSetting,
	test,
} from "../fixtures/assistant.ts";
import {
	DEBIAN_ISO,
	debianInstall,
	NEW_MACHINE,
	scripts,
} from "../fixtures/assistant-scenarios.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";

// The Assistant against NEO_HOST=mock and the fake Anthropic API (no call leaves the machine). The server talks to the fake through
// ANTHROPIC_BASE_URL; the mock host has a host shell that runs nothing and a scripted guest (e2e/support/assistant-host.mjs).
// Every flow runs at desktop width and at phone width (the two projects of the Playwright configuration).

const { text, call, screen } = scripts;
const MACHINE = "dev-debian-01";

type Page = Parameters<typeof send>[0];

/** The level of the chat: the three-way switch on the desktop, the "Autonomy and model" sheet on the phone. Auto asks first. */
async function setLevel(page: Page, level: "Ask" | "Normal" | "Auto") {
	if (isPhone(page)) {
		await page.getByRole("button", { name: /^(Ask|Normal|Auto) · / }).click();
		await page
			.getByRole("dialog", { name: "Autonomy and model" })
			.getByRole("button", { name: new RegExp(`^${level} `) })
			.click();
	} else {
		await page
			.getByRole("group", { name: "Autonomy" })
			.getByRole("button", { name: level, exact: true })
			.click();
	}
	if (level === "Auto") {
		const confirm = page.getByRole("dialog", {
			name: "Switch this chat to Auto?",
		});
		await expect(confirm).toBeVisible();
		await confirm.getByRole("button", { name: "Use Auto" }).click();
	}
	if (isPhone(page)) {
		const sheet = page.getByRole("dialog", { name: "Autonomy and model" });
		if (await sheet.isVisible())
			await sheet.getByRole("button", { name: "Close" }).click();
	}
}

/** The console pane: on the phone it is an overlay behind the header's Console button. */
async function openConsole(page: Page) {
	const toggle = page.getByRole("button", { name: "Console", exact: true });
	const pane = page.getByRole("complementary", { name: "Console" });
	// it also opens by itself, at the first screen step: a click that meets that closes it, and is made again
	await expect(async () => {
		if (!(await pane.isVisible())) await toggle.click();
		await expect(pane).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 30_000 });
}

/** Take over, Hand back: the header has them on the desktop; on the phone the console overlay covers the header and has its own. */
const controlButton = (page: Page, name: "Take over" | "Hand back") =>
	(isPhone(page)
		? page.getByRole("complementary", { name: "Console" })
		: page.locator("header.asst-hd")
	).getByRole("button", { name, exact: true });

const approvalCard = (page: Page) =>
	page.locator(".asst-ap", { hasText: "Needs your approval" });
const allow = (page: Page) =>
	page.getByRole("button", { name: "Allow", exact: true });

/** What the model was asked, as the fake recorded it: how many calls, and no rule of the real API broken. */
const clean = (fake: FakeAnthropic) => expect(fake.violations()).toEqual([]);

const FIVE = { timeout: 30_000 };

test.describe("chat and approvals", () => {
	test("on the phone the chat runs edge to edge, with no margin of the page around it", async ({
		page,
		server,
	}) => {
		test.skip(!isPhone(page), "the desktop page keeps its margins");
		await openAssistant(page, server);
		const box = await page.locator(".asst").first().boundingBox();
		const width = page.viewportSize()?.width ?? 0;
		expect(box?.x).toBe(0);
		expect(box?.width).toBe(width);
	});

	test("a chat streams the answer, shows the cost, and never gives the key to the page", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			{
				content: [
					{
						type: "text",
						text: "Three machines run here: dev-debian-01, win11-desktop and haos.",
					},
				],
				usage: { input_tokens: 1200, output_tokens: 80 },
			},
		]);
		await send(page, "What runs on this host?");
		await expect(
			page.getByText("Three machines run here: dev-debian-01"),
		).toBeVisible();
		// the chat is in the list with its title and a cost; the next message can follow
		await expect(composer(page)).toBeEnabled();
		// the cost is in the chat's row of the list: beside the thread on the desktop, the phone's root screen behind Back
		if (isPhone(page))
			await page.getByRole("button", { name: "Back to Assistant" }).click();
		await expect(page.getByText(/^\$0\.0\d/).first()).toBeVisible();
		expect(fake.requests()).toHaveLength(1);
		expect(fake.requests()[0]?.headers["x-api-key"]).toBe(API_KEY);
		clean(fake);
		// the key is sealed on the server: nothing in the page holds it, and Settings shows only its end
		expect(await page.content()).not.toContain(API_KEY);
		expect(
			JSON.stringify(await page.evaluate(() => ({ ...localStorage }))),
		).not.toContain(API_KEY);
	});

	test("without a key Send and the starter tiles are off, one banner offers Add a key, and it lands on the key field", async ({
		page,
		server,
	}) => {
		await openAssistant(page, server, { key: false });
		await composer(page).fill("Install Debian");
		await expect(page.getByRole("button", { name: "Send" })).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await expect(page.getByText("No Anthropic API key is set.")).toHaveCount(1);
		for (const tile of await page.locator(".asst-sg").all()) {
			await expect(tile).toBeDisabled();
		}
		await page.getByRole("button", { name: "Add a key" }).click();
		await expect(page.getByLabel("Add key")).toBeFocused();
	});

	test("in Normal a control call asks first; Allow runs it and the run continues", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			call(
				"machine_use",
				{ machine: MACHINE },
				"I will work in the Debian machine.",
			),
			text("The Debian machine is selected."),
		]);
		await send(page, "Use the Debian machine");
		const card = approvalCard(page);
		await expect(card).toBeVisible();
		await expect(card).toContainText(MACHINE);
		await expect(card.getByRole("button", { name: "Deny" })).toBeVisible();
		// the run waits: the model was asked once and is not asked again before the answer
		await page.waitForTimeout(800);
		expect(fake.requests()).toHaveLength(1);
		await expect(composer(page)).toBeDisabled();
		await allow(page).click();
		await expect(page.getByText("The Debian machine is selected.")).toBeVisible(
			FIVE,
		);
		await expect(page.locator(".asst-ap.is-done")).toContainText("Ran");
		expect(fake.requests()).toHaveLength(2);
		clean(fake);
	});

	test("Deny does not run the call and tells the model", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			call("machine_use", { machine: MACHINE }),
			text("Understood, I will not touch it."),
		]);
		await send(page, "Use the Debian machine");
		await expect(approvalCard(page)).toBeVisible();
		await page.getByRole("button", { name: "Deny", exact: true }).click();
		await expect(
			page.getByText("Understood, I will not touch it."),
		).toBeVisible(FIVE);
		await expect(page.locator(".asst-ap.is-done")).toContainText("Denied");
		const second = JSON.stringify(fake.requests()[1]?.body);
		expect(second).toContain("tool_result");
		clean(fake);
	});

	test("Allow for this chat adds the machine chip and the next control call runs without asking", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			call("machine_use", { machine: MACHINE }),
			screen("screenshot"),
			screen("left_click", { coordinate: [100, 100] }),
			text("Clicked once."),
		]);
		await send(page, "Click at the top left of the Debian machine");
		await expect(approvalCard(page)).toBeVisible();
		await page.getByRole("button", { name: "Allow for this chat" }).click();
		const chip = page.getByRole("button", {
			name: `Allowed for this chat: ${MACHINE}. Revoke`,
		});
		await expect(chip).toBeVisible(FIVE);
		// the click came after the grant and asked nothing
		await expect(page.getByText("Clicked once.")).toBeVisible(FIVE);
		await expect(page.getByText("Needs your approval")).toHaveCount(0);
		// the grant stays for the chat: a later message needs no card either
		fake.script([
			call("machine_use", { machine: MACHINE }),
			text("Selected again."),
		]);
		await send(page, "Select it again");
		await expect(page.getByText("Selected again.")).toBeVisible(FIVE);
		await expect(page.getByText("Needs your approval")).toHaveCount(0);
		// revoking takes the grant back: the next control call asks again
		await chip.click();
		await expect(chip).toHaveCount(0);
		fake.script([
			call("machine_use", { machine: MACHINE }),
			text("Selected a third time."),
		]);
		await send(page, "Select it once more");
		await expect(approvalCard(page)).toBeVisible();
		await page.getByRole("button", { name: "Deny", exact: true }).click();
		clean(fake);
	});

	test("Auto asks for confirmation once, then control calls run without asking", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		// Cancel leaves the level where it was
		if (isPhone(page)) {
			await page.getByRole("button", { name: /^Normal · / }).click();
			await page
				.getByRole("dialog", { name: "Autonomy and model" })
				.getByRole("button", { name: /^Auto / })
				.click();
		} else {
			await page
				.getByRole("group", { name: "Autonomy" })
				.getByRole("button", { name: "Auto", exact: true })
				.click();
		}
		const confirm = page.getByRole("dialog", {
			name: "Switch this chat to Auto?",
		});
		await expect(confirm).toContainText("including the host shell as root");
		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(confirm).toHaveCount(0);
		if (isPhone(page)) {
			const sheet = page.getByRole("dialog", { name: "Autonomy and model" });
			if (await sheet.isVisible())
				await sheet.getByRole("button", { name: "Close" }).click();
			await expect(
				page.getByRole("button", { name: /^Normal · / }),
			).toBeVisible();
		} else {
			await expect(
				page.getByRole("button", { name: "Normal", exact: true }),
			).toHaveAttribute("aria-pressed", "true");
		}
		await setLevel(page, "Auto");
		fake.script([
			call("machine_use", { machine: MACHINE }),
			text("Selected without asking."),
		]);
		await send(page, "Use the Debian machine");
		await expect(page.getByText("Selected without asking.")).toBeVisible(FIVE);
		await expect(page.getByText("Needs your approval")).toHaveCount(0);
		clean(fake);
	});

	test("a host shell call waits as 'Run on host' and is never shown as run before the owner answers", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			call("host_shell", { command: "df -h /" }, "I will look at the disk."),
			text("The disk is fine."),
		]);
		await send(page, "How full is the disk?");
		const card = approvalCard(page);
		await expect(card).toBeVisible();
		await expect(card).toContainText("Run on host (root-equivalent)");
		await expect(card).toContainText("$ df -h /");
		await expect(card.getByText(/^Ran/)).toHaveCount(0);
		await page.waitForTimeout(800);
		// nothing ran, and the host shell was not even asked
		expect(() => readFileSync(server.shellLog, "utf8")).toThrow();
		await page.getByRole("button", { name: "Deny", exact: true }).click();
		await expect(page.getByText("The disk is fine.")).toBeVisible(FIVE);
		await expect(page.locator(".asst-ap.is-done")).toContainText("Not run");
		await expect(page.locator(".asst-ap.is-done")).not.toContainText("Ran");
		expect(() => readFileSync(server.shellLog, "utf8")).toThrow();
		// Allow: the command runs on the host (the fake shell), and only then the card says Ran
		fake.script([
			call("host_shell", { command: "uptime" }),
			text("Up for a while."),
		]);
		await send(page, "And the uptime?");
		await expect(page.getByText("Run on host (root-equivalent)")).toBeVisible();
		await allow(page).click();
		await expect(page.getByText("Up for a while.")).toBeVisible(FIVE);
		await expect(page.getByText("Ran on host (root-equivalent)")).toBeVisible();
		expect(readFileSync(server.shellLog, "utf8")).toContain(
			'"command":"uptime"',
		);
		clean(fake);
	});
});

test.describe("running, stopping and taking over", () => {
	test("Take over pauses the run and keeps the Assistant off the machine; Hand back continues it", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(90_000);
		await openAssistant(page, server);
		await setLevel(page, "Auto");
		fake.script([
			call("machine_use", { machine: MACHINE }),
			screen("screenshot"),
			text("Back at work, the screen is as you left it."),
		]);
		// the second answer waits at the fake: the run is busy, with the machine chosen, when the owner takes over
		const held = holdAnswer(fake, 2);
		await send(page, "Look at the Debian machine");
		await expect(page.getByText(/Use machine/).first()).toBeVisible(FIVE);
		await openConsole(page);
		await controlButton(page, "Take over").click();
		await expect(page.getByText("Pausing at the next step")).toBeVisible();
		held.release();
		await expect(page.getByText("You have control")).toBeVisible(FIVE);
		// (the phone hides the hint line, so the text is read, not looked for)
		await expect(
			page.getByRole("complementary", { name: "Console" }).getByRole("status"),
		).toContainText(
			"Mouse and keyboard go to dev-debian-01. The Assistant is paused.",
		);
		// the Assistant does nothing while the owner holds the console: no further model call
		await page.waitForTimeout(1500);
		expect(fake.requests()).toHaveLength(2);
		await controlButton(page, "Hand back").click();
		await expect(
			page.getByText("Back at work, the screen is as you left it."),
		).toBeVisible(FIVE);
		expect(fake.requests()).toHaveLength(3);
		await expect(page.getByText("You have control")).toHaveCount(0);
		clean(fake);
	});

	test("Stop ends a run while a tool is running", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(90_000);
		await openAssistant(page, server);
		await setLevel(page, "Auto");
		fake.script([
			call("machine_use", { machine: MACHINE }),
			// waits for a shutdown that never comes (two minutes at most)
			call("machine_wait", { machine: MACHINE, until: "shutdown" }),
			text("This answer must never be asked for."),
		]);
		await send(page, "Wait until the Debian machine shuts down");
		await expect(page.getByText(/Wait for machine/).first()).toBeVisible(FIVE);
		await expect.poll(() => fake.requests().length).toBe(2);
		await page
			.getByRole("button", { name: "Stop", exact: true })
			.first()
			.click();
		// the run ends, the composer is free again and the model is not asked again
		await expect(composer(page)).toBeEnabled(FIVE);
		await expect(page.getByText(/Stopped/).first()).toBeVisible();
		await page.waitForTimeout(800);
		expect(fake.requests()).toHaveLength(2);
		await expect(
			page.getByText("This answer must never be asked for."),
		).toHaveCount(0);
		// and the Assistant can be asked something else
		fake.script([text("Ready for the next task.")]);
		await send(page, "Never mind");
		await expect(page.getByText("Ready for the next task.")).toBeVisible(FIVE);
		clean(fake);
	});

	test("another chat waits while one runs: the composer says so, Open it and stop it work", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		const held = fake.holdNext();
		fake.script([text("Chat A is done.")]);
		await send(page, "Chat A: think for a while");
		await expect(page.getByText("Working").first()).toBeVisible();
		await newChat(page);
		const busy = page
			.getByRole("status")
			.filter({ hasText: "The Assistant is working in" });
		await expect(busy).toContainText("Chat A: think for a while");
		await expect(composer(page)).toBeDisabled();
		await expect(composer(page)).toHaveAttribute(
			"placeholder",
			"Waiting for the other chat to finish",
		);
		// "Open it" goes to the chat that works
		await busy.getByRole("button", { name: "Open it" }).click();
		await expect(
			page.getByText("Chat A: think for a while").first(),
		).toBeVisible();
		await newChat(page);
		await expect(busy).toBeVisible();
		// "stop it" ends that run from here; the composer is free
		await busy.getByRole("button", { name: "stop it" }).click();
		await expect(composer(page)).toBeEnabled(FIVE);
		held.release();
		fake.script([text("Chat B is answered.")]);
		await send(page, "Chat B: a quick question");
		await expect(page.getByText("Chat B is answered.")).toBeVisible(FIVE);
		clean(fake);
	});
});

test.describe("cost, limits and failures", () => {
	test("the chat and month cost warnings are banners; nothing is blocked", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		await setSetting(page, "Warn when the month passes", 7);
		fake.script([
			{
				content: [{ type: "text", text: "A very long answer." }],
				// 1,000,000 output tokens at Sonnet's $10 per million: $10, past both warnings
				usage: { input_tokens: 1000, output_tokens: 1_000_000 },
			},
		]);
		await send(page, "Write a lot");
		await expect(page.getByText("A very long answer.")).toBeVisible();
		const chatBanner = page
			.getByRole("status")
			.filter({ hasText: "This chat has cost $10" });
		await expect(chatBanner).toContainText("no hard cap");
		await expect(chatBanner).toContainText("Change the $5 warning");
		const monthBanner = page
			.getByRole("status")
			.filter({ hasText: "This month has cost $10" });
		await expect(monthBanner).toContainText("past your $7 warning");
		await expect(monthBanner).toContainText("Nothing is blocked");
		// a banner can be dismissed, and the Assistant still answers
		await chatBanner.getByRole("button", { name: "Dismiss" }).click();
		await expect(chatBanner).toHaveCount(0);
		fake.script([text("Still answering.")]);
		await send(page, "Go on");
		await expect(page.getByText("Still answering.")).toBeVisible(FIVE);
		clean(fake);
	});

	test("the step limit stops the run with a banner, and 'continue with 30 more steps' finishes the job", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		await setSetting(page, "Maximum steps per run", 2);
		fake.script([
			call("machines_list", {}),
			call("machines_list", {}),
			call("machines_list", {}),
			text("Counted the machines after the extra steps."),
		]);
		await send(page, "Count the machines three times");
		const banner = page
			.getByRole("alert")
			.filter({ hasText: "Step limit reached." });
		await expect(banner).toBeVisible(FIVE);
		await expect(banner).toContainText("The run used 2 of 2 steps");
		expect(fake.requests()).toHaveLength(2);
		await banner
			.getByRole("button", { name: "Continue with 30 more steps" })
			.click();
		await expect(
			page.getByText("Counted the machines after the extra steps."),
		).toBeVisible(FIVE);
		expect(fake.requests()).toHaveLength(4);
		await expect(
			page.getByRole("alert").filter({ hasText: "Step limit reached." }),
		).toHaveCount(0);
		clean(fake);
	});

	test("a request that would carry too many screenshots ends the run with its sentence", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(150_000);
		await openAssistant(page, server);
		await setLevel(page, "Auto");
		const shots = (count: number) => ({
			content: Array.from(
				{ length: count },
				() => screen("screenshot").content[0],
			),
		});
		fake.script([
			call("machine_use", { machine: MACHINE }),
			// 41 + 41 pictures: the request after the second batch would carry 82, more than the bound of 80
			shots(41) as never,
			shots(41) as never,
			text("This answer must never be asked for."),
		]);
		await send(page, "Take a lot of screenshots");
		await expect(
			page
				.getByRole("alert")
				.filter({
					hasText:
						"This chat has too many screenshots or files to continue. Start a new chat.",
				})
				.first(),
		).toBeVisible({ timeout: 120_000 });
		expect(fake.requests()).toHaveLength(3);
		await expect(
			page.getByText("This answer must never be asked for."),
		).toHaveCount(0);
		await expect(composer(page)).toBeEnabled();
		clean(fake);
	});
});

test.describe("working in a machine", () => {
	test("Debian install scenario: create from the ISO, start, look and click through, ask, run, report", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(120_000);
		await openAssistant(page, server);
		fake.script(debianInstall());
		await send(page, "Install Debian 13 on a new machine");
		// create, start, use and the screen steps ask nothing: this chat made the machine. The exec on another machine asks.
		const card = approvalCard(page);
		await expect(card).toBeVisible({ timeout: 60_000 });
		await expect(card).toContainText("machine_exec");
		await expect(card).toContainText(MACHINE);
		await expect(
			page.locator("button.asst-tool", { hasText: "Create machine" }),
		).toContainText(/done/);
		await expect(
			page.getByRole("button", {
				name: `Allowed for this chat: ${NEW_MACHINE}. Revoke`,
			}),
		).toBeVisible();
		await allow(page).click();
		await expect(
			page.getByText(
				`The machine ${NEW_MACHINE} was created from ${DEBIAN_ISO}`,
			),
		).toBeVisible(FIVE);
		// the screenshots the model took are in the thread, each one a step with its picture
		await expect(
			page.locator(`img[alt^="Screen of ${NEW_MACHINE}"]`).first(),
		).toBeVisible();
		expect(
			await page.locator(`img[alt^="Screen of ${NEW_MACHINE}"]`).count(),
		).toBeGreaterThanOrEqual(3);
		// the model read the guest's answer and the pictures
		const last = fake.requests().at(-1);
		expect(JSON.stringify(last?.body)).toContain(
			"Debian GNU/Linux 13 (trixie)",
		);
		expect(
			last?.body ? picturesOf(last.body).length : 0,
		).toBeGreaterThanOrEqual(3);
		clean(fake);
		// the machine exists on the host
		await page.goto("/machines");
		await expect(page.getByText(NEW_MACHINE).first()).toBeVisible();
	});

	test("the console pane follows the run: the machine, the ring where the Assistant clicked, the last action", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(90_000);
		await openAssistant(page, server);
		await setLevel(page, "Auto");
		fake.script([
			call("machine_use", { machine: MACHINE }),
			screen("screenshot"),
			screen("left_click", { coordinate: [400, 300] }),
			text("Done."),
		]);
		// the last answer waits at the fake, so the run is still active while the ring is looked at
		const held = holdAnswer(fake, 4);
		await send(page, "Click the middle of the screen");
		await openConsole(page);
		const pane = page.getByRole("complementary", { name: "Console" });
		await expect(pane).toContainText(MACHINE, FIVE);
		await expect(pane.getByText("Assistant is driving")).toBeVisible();
		await expect(pane.getByText("Last action:")).toBeVisible(FIVE);
		// the marker sits where the model clicked: (400, 300) of the 800 x 600 screen is the middle of the screen area
		const marker = pane.locator(".asst-con-mk");
		await expect(marker).toHaveCount(1);
		await expect(pane.locator(".asst-con-chip")).toHaveText("Click");
		const at = await marker.boundingBox();
		const area = await pane.locator(".asst-con-wrap").boundingBox();
		if (!at || !area) throw new Error("no box");
		expect(Math.abs(at.x - (area.x + area.width / 2))).toBeLessThan(8);
		expect(Math.abs(at.y - (area.y + area.height / 2))).toBeLessThan(8);
		await expect(
			pane.getByText("Click", { exact: false }).last(),
		).toBeVisible();
		// when the run is over there is no marker any more
		held.release();
		await expect(page.getByText("Done.")).toBeVisible(FIVE);
		await expect(pane.getByText("No run is active")).toBeVisible();
		await expect(pane.locator(".asst-con-mk")).toHaveCount(0);
	});

	// A tool that failed with a sentence for the model ("There is no machine named ...") shows that sentence while the run is
	// active: the live part is `output-available` with `output.failed`, and `toolView` reads its `text` (A11 finding 1, WEB3).
	test("a failed tool call shows its own sentence while the run is active", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(60_000);
		await openAssistant(page, server);
		await setLevel(page, "Auto");
		fake.script([
			call("machine_use", { machine: "no-such-machine" }),
			text("It is not there."),
		]);
		holdAnswer(fake, 2);
		await send(page, "Use the machine no-such-machine");
		const row = page.getByRole("button", { name: /^Use machine/ });
		await expect(row).toBeVisible(FIVE);
		await expect(row).toContainText(
			'There is no machine named "no-such-machine".',
		);
	});

	// A step of a VM tool is drawn once while the run is active, not once from the tool's own `data-step` and once from the stored
	// step of the turn; the thread keeps the stored card (A11 finding 2, WEB3).
	test("a VM step is drawn once while the run is active", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(60_000);
		await openAssistant(page, server);
		await setLevel(page, "Auto");
		fake.script([
			call("machine_use", { machine: MACHINE }),
			screen("screenshot"),
			text("Done."),
		]);
		const held = holdAnswer(fake, 3);
		await send(page, "Look at the screen");
		await expect(
			page.getByRole("button", { name: /^Screen/ }).first(),
		).toBeVisible(FIVE);
		await page.waitForTimeout(500);
		await expect(
			page.locator("figure", { hasText: `Use ${MACHINE}` }),
		).toHaveCount(1);
		// Two steps (use, then the screenshot), one card each, numbered 1 and 2, the same while the run is active and after it.
		const numbers = page.locator("figure.asst-step .asst-sn");
		await expect(numbers).toHaveText(["1", "2"]);
		held.release();
		await expect(page.getByText("Done.")).toBeVisible(FIVE);
		await expect(numbers).toHaveText(["1", "2"]);
	});
});

// The same Assistant in the native shell (`/desktop`): a window on the desktop, a full-screen app on the phone. The scenarios above
// run the page of the classic layout; these check where the rail, the thread, the panes and the console live in the new one.
test.describe("in the native shell", () => {
	/** The key is stored through the page (as above), then the app opens in the shell of the project's device. */
	async function openNative(
		page: Page,
		server: Parameters<typeof openAssistant>[1],
		href: string,
	) {
		await openAssistant(page, server);
		await gotoApp(page, href);
	}
	const frame = (page: Page) => appFrame(page, "assistant");
	const chatList = (page: Page) =>
		frame(page).getByRole("complementary", { name: "Chats" });

	test("a window has the chat rail in its sidebar and the chat beside it; the answer streams in and the row menu exports and deletes the chat", async ({
		page,
		server,
		fake,
	}) => {
		test.skip(isPhone(page), "the window is the desktop's");
		await openNative(page, server, "/assistant");
		const side = frame(page).locator(".nx-side");
		await expect(
			side.getByRole("complementary", { name: "Chats" }),
		).toBeVisible();
		await expect(
			frame(page)
				.locator(".nx-main")
				.getByRole("complementary", { name: "Chats" }),
		).toHaveCount(0);
		fake.script([
			text("Three machines run here: dev-debian-01, win11-desktop and haos."),
		]);
		await send(page, "What runs on this host?");
		await expect(
			page.getByText("Three machines run here: dev-debian-01"),
		).toBeVisible();
		// the address moved to the chat while the answer streamed, and the window is still the one window
		await expect(
			page.locator("section.wm-win").filter({ has: frame(page) }),
		).toHaveCount(1);
		const row = side.getByRole("button", { name: /^What runs on this host/ });
		await expect(row).toHaveAttribute("aria-current", "true");

		// the three-dot menu: Export as Markdown saves the chat, Delete asks first
		await side
			.getByRole("button", { name: /^Actions for What runs on this host/ })
			.click();
		const download = page.waitForEvent("download");
		await page.getByRole("menuitem", { name: /Export as Markdown/ }).click();
		expect((await download).suggestedFilename()).toMatch(/\.md$/);
		await side
			.getByRole("button", { name: /^Actions for What runs on this host/ })
			.click();
		await page.getByRole("menuitem", { name: /Delete/ }).click();
		const confirm = page.getByRole("dialog", { name: "Delete this chat?" });
		await confirm.getByRole("button", { name: "Delete chat" }).click();
		await expect(row).toHaveCount(0);
		clean(fake);
	});

	test("an approval card is answered in the window, and Memory and Settings are screens of it with the rail kept", async ({
		page,
		server,
		fake,
	}) => {
		test.skip(isPhone(page), "the window is the desktop's");
		await openNative(page, server, "/assistant");
		fake.script([
			call(
				"machine_use",
				{ machine: MACHINE },
				"I will work in the Debian machine.",
			),
			text("The Debian machine is selected."),
		]);
		await send(page, "Use the Debian machine");
		const card = approvalCard(page);
		await expect(card).toContainText(MACHINE);
		await allow(page).click();
		await expect(page.getByText("The Debian machine is selected.")).toBeVisible(
			FIVE,
		);

		const side = frame(page).locator(".nx-side");
		await side.getByRole("button", { name: "Memory", exact: true }).click();
		await expect(
			frame(page).getByRole("button", { name: "Back to the chat" }),
		).toBeVisible();
		await expect(chatList(page)).toBeVisible();
		await side.getByRole("button", { name: "House rules" }).click();
		await expect(frame(page).getByLabel("House rules").first()).toBeVisible();
		// Back to the chat returns to the chat that was open, with its answer
		await frame(page).getByRole("button", { name: "Back to the chat" }).click();
		await expect(
			page.getByText("The Debian machine is selected."),
		).toBeVisible();
		clean(fake);
	});

	test("a window dragged narrow keeps the way back from a chat and from a pane to the chat list", async ({
		page,
		server,
		fake,
	}) => {
		test.skip(isPhone(page), "the window is the desktop's");
		await openNative(page, server, "/assistant");
		fake.script([text("Nothing is running.")]);
		await send(page, "What runs here?");
		await expect(page.getByText("Nothing is running.")).toBeVisible();
		// the west edge dragged far to the right stops at the window's minimum width, below the wide threshold
		const win = page.locator("section.wm-win").filter({ has: frame(page) });
		const edge = await win.locator("[data-edge=w]").boundingBox();
		if (!edge) throw new Error("no west edge handle");
		await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
		await page.mouse.down();
		await page.mouse.move(edge.x + 2000, edge.y + edge.height / 2, {
			steps: 8,
		});
		await page.mouse.up();
		await expect(frame(page).locator(".nx-side")).toHaveCount(0);
		// the chat: no rail beside it, the header has the way back to the list
		await expect(page.getByText("Nothing is running.")).toBeVisible();
		await frame(page).getByRole("button", { name: "Back to the list" }).click();
		await expect(chatList(page)).toBeVisible();
		await expect(
			chatList(page).getByRole("button", { name: "New chat" }),
		).toBeVisible();
		// a pane: its header has the way back too
		for (const name of ["Memory", "House rules", "Assistant settings"]) {
			await chatList(page).getByRole("button", { name, exact: true }).click();
			await frame(page)
				.getByRole("button", { name: "Back to the list" })
				.click();
			await expect(chatList(page)).toBeVisible();
		}
		// New chat opens a new chat, and that has the way back as well
		await chatList(page).getByRole("button", { name: "New chat" }).click();
		await expect(
			frame(page).getByRole("textbox", { name: "Message the Assistant" }),
		).toBeVisible();
		await expect(
			frame(page).getByRole("button", { name: "Back to the list" }),
		).toBeVisible();
		clean(fake);
	});

	test("a deep link opens a pane in the window", async ({ page, server }) => {
		test.skip(isPhone(page), "the window is the desktop's");
		await openNative(page, server, "/assistant/settings");
		await expect(frame(page).getByText("Default model")).toBeVisible();
		await expect(chatList(page)).toBeVisible();
	});

	test("on the phone the chat list is the root, a new chat and a chat are pushed on it, the console is a screen, and Back returns", async ({
		page,
		server,
		fake,
	}) => {
		test.skip(!isPhone(page), "the phone's screens");
		await openNative(page, server, "/assistant");
		// the root is the list: the rail, with its large title, and no composer
		await expect(chatList(page)).toBeVisible();
		await expect(page.locator(".nx-large")).toContainText("Assistant");
		await expect(composer(page)).toHaveCount(0);
		await frame(page).getByRole("button", { name: "New chat" }).click();
		fake.script([
			text("Three machines run here: dev-debian-01, win11-desktop and haos."),
		]);
		await send(page, "What runs on this host?");
		await expect(
			page.getByText("Three machines run here: dev-debian-01"),
		).toBeVisible();

		// the console is a screen of its own, immersive, with the way back to the chat
		await page.getByRole("button", { name: "Console", exact: true }).click();
		const console_ = frame(page).getByRole("complementary", {
			name: "Console",
		});
		await expect(console_).toBeVisible();
		await expect(page.locator("header.nx-nav")).toHaveCount(0);
		await console_.getByRole("button", { name: "Close the console" }).click();
		await expect(console_).toHaveCount(0);
		await expect(composer(page)).toBeVisible();

		// Back (the navigation bar) goes up to the list, which holds the chat; the chat opens again from it
		await page.getByRole("button", { name: "Back to Assistant" }).click();
		await expect(chatList(page)).toBeVisible();
		await expect(composer(page)).toHaveCount(0);
		await chatList(page)
			.getByRole("button", { name: /^What runs on this host/ })
			.click();
		await expect(
			page.getByText("Three machines run here: dev-debian-01"),
		).toBeVisible();
		clean(fake);
	});

	test("on the phone Memory, House rules and Settings are screens pushed on the list", async ({
		page,
		server,
	}) => {
		test.skip(!isPhone(page), "the phone's screens");
		await openNative(page, server, "/assistant");
		await chatList(page)
			.getByRole("button", { name: "Assistant settings", exact: true })
			.click();
		await expect(frame(page).getByText("Default model")).toBeVisible();
		await page.getByRole("button", { name: "Back to Assistant" }).click();
		await expect(chatList(page)).toBeVisible();
		await chatList(page)
			.getByRole("button", { name: "Memory", exact: true })
			.click();
		await expect(frame(page).getByLabel("Search memory").first()).toBeVisible();
		await page.getByRole("button", { name: "Back to Assistant" }).click();
		await expect(chatList(page)).toBeVisible();
	});
});
