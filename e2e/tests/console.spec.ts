import { expect, test } from "../fixtures/mock-server.ts";
import {
	appFrame,
	dockButton,
	gotoApp,
	openFromDock,
	phoneDock,
} from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

// The mock host serves a fake RFB 3.8 server per running machine: an 800x600 framebuffer of one colour (0x1e3a5f).
test("console connects to the mock fake RFB server and shows the canvas", async ({
	page,
	server,
	isMobile,
}) => {
	const problems: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error")
			problems.push(`${message.text()} ${message.location().url}`);
	});
	page.on("pageerror", (error) => problems.push(error.message));
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/dev-debian-01/console");

	const screen = page.getByRole("region", { name: "Screen of dev-debian-01" });
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});
	await expect(page.getByText("Connected")).toBeVisible();
	const canvas = screen.locator("canvas");
	await expect(canvas).toBeVisible();
	// The framebuffer update has been drawn: the canvas holds the fake screen's colour, not a blank.
	await expect
		.poll(() =>
			canvas.evaluate((element) => {
				const c = element as HTMLCanvasElement;
				const pixel = c
					.getContext("2d")
					?.getImageData(
						Math.floor(c.width / 2),
						Math.floor(c.height / 2),
						1,
						1,
					).data;
				return pixel ? [pixel[0], pixel[1], pixel[2]] : null;
			}),
		)
		.toEqual([0x1e, 0x3a, 0x5f]);
	// The toolbar is live: Ctrl+Alt+Del on desktop, the helper-key button on the phone (it sits in the menu there).
	await expect(
		isMobile
			? page.getByRole("button", { name: "Show helper keys" })
			: page.getByRole("button", { name: /Ctrl\+Alt\+Del/ }),
	).toBeEnabled();
	expect(problems).toEqual([]);
});

test("a stopped machine offers Start instead of the console, and the console comes up after it", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/haos/console");
	await expect(
		page.getByRole("heading", { name: "haos is stopped" }),
	).toBeVisible();
	await page.getByRole("button", { name: "Start machine" }).click();
	const screen = page.getByRole("region", { name: "Screen of haos" });
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 20_000,
	});
});

test("the Overview thumbnail is the machine's screenshot", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/dev-debian-01");
	const image = page.getByRole("img", { name: "Screen of dev-debian-01" });
	await expect(image).toBeVisible();
	await expect
		.poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth))
		.toBeGreaterThan(0);
});

// 2c.3: "Send clipboard to the machine" reads the clipboard on the click and sends it as an RFB ClientCutText message
// (type 6) over the console socket; the mock's fake RFB server accepts it.
test("Send clipboard to the machine sends the browser clipboard to the console", async ({
	page,
	context,
	server,
	isMobile,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const sent: Buffer[] = [];
	page.on("websocket", (socket) => {
		socket.on("framesent", (frame) => {
			if (typeof frame.payload !== "string") sent.push(frame.payload);
		});
	});
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/dev-debian-01/console");
	const screen = page.getByRole("region", { name: "Screen of dev-debian-01" });
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});
	await page.evaluate(() =>
		navigator.clipboard.writeText("copied in the browser"),
	);
	const cutTexts = () =>
		sent
			.filter((frame) => frame[0] === 6)
			.map((frame) => frame.subarray(8).toString("latin1"));
	// nothing is sent by merely having the console open
	expect(cutTexts()).toEqual([]);
	if (isMobile) {
		await page.getByRole("button", { name: "More console actions" }).click();
		await page
			.getByRole("button", { name: "Send clipboard to the machine" })
			.click();
	} else {
		await page
			.getByRole("button", { name: "Send clipboard to the machine" })
			.click();
	}
	await expect.poll(cutTexts).toEqual(["copied in the browser"]);
	await expect(page.getByText("Clipboard sent to dev-debian-01")).toBeVisible();
});

test("a machine without the clipboard channel has no clipboard button", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	// haos is a stopped appliance without the channel: start it, then the console has no such button
	await gotoApp(page, "/machines/haos/console");
	await page.getByRole("button", { name: "Start machine" }).click();
	const screen = page.getByRole("region", { name: "Screen of haos" });
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 20_000,
	});
	if (isMobile)
		await page.getByRole("button", { name: "More console actions" }).click();
	await expect(
		page.getByRole("button", { name: "Send clipboard to the machine" }),
	).toHaveCount(0);
});

// The full-window console is a screen of the Machines window: the title bar goes, the window stays, Exit comes back.
test("Fill window fills the window with the console, and Exit or Esc comes back to the Console tab", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "a desktop window");
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/dev-debian-01/console");
	const frame = appFrame(page, "machines");
	const win = page.locator("section.wm-win", { has: frame });
	const screen = frame.getByRole("region", { name: "Screen of dev-debian-01" });
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});

	await frame.getByRole("button", { name: "Fill window" }).click();
	await expect(win).toHaveClass(/is-chromeless/);
	await expect(frame.locator(".mch-console.is-fill")).toBeVisible();
	// The same window, not another one; the screen kept its connection.
	await expect(page.locator('[data-app-frame="machines"]')).toHaveCount(1);
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});

	// The toolbar slides in from the top edge; Exit leaves the screen.
	await frame.locator(".mch-reveal").hover();
	await frame.getByRole("button", { name: "Exit fill" }).click();
	await expect(win).not.toHaveClass(/is-chromeless/);
	await expect(
		frame.getByRole("button", { name: "Fill window" }),
	).toBeVisible();

	// Esc does the same while the keyboard is not captured.
	await frame.getByRole("button", { name: "Fill window" }).click();
	await expect(win).toHaveClass(/is-chromeless/);
	await page.keyboard.press("Escape");
	await expect(win).not.toHaveClass(/is-chromeless/);
	await expect(
		frame.getByRole("button", { name: "Fill window" }),
	).toBeVisible();
});

test("on a phone: Machines in the dock, a machine, its console, Full screen hides the dock, Exit brings it back", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "phone only");
	await firstRunSetup(page, server);
	await page.goto("/desktop");
	await expect(phoneDock(page)).toBeVisible();
	await openFromDock(page, "Machines");
	const frame = appFrame(page, "machines");
	await frame
		.locator("article", { hasText: "dev-debian-01" })
		.getByRole("link", { name: "dev-debian-01" })
		.click();
	await expect(
		frame.getByRole("heading", { level: 1, name: "dev-debian-01" }),
	).toBeVisible();
	await frame.getByRole("link", { name: "Console" }).first().click();
	const screen = frame.getByRole("region", { name: "Screen of dev-debian-01" });
	await expect(screen).toHaveAttribute("data-state", "live", {
		timeout: 15_000,
	});

	await frame.getByRole("button", { name: "Full screen" }).click();
	await expect(phoneDock(page)).toBeHidden();
	await expect(screen).toBeVisible();
	await frame.getByRole("button", { name: "Show helper keys" }).click();
	await expect(
		frame.getByRole("toolbar", { name: "Helper keys" }),
	).toBeVisible();

	await frame.getByRole("button", { name: "Exit full screen" }).click();
	await expect(phoneDock(page)).toBeVisible();
	await expect(
		frame.getByRole("button", { name: "Full screen" }),
	).toBeVisible();
	await expect(dockButton(page, "Machines")).toBeVisible();
});
