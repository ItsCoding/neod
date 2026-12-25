import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Boxes, formulas, diagrams, tabs and columns in the built app: under the panel's own content security policy, nothing
// from outside, and a second tab of the browser sees the same. The cases run in the desktop project, except those whose
// title says "on the phone".

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });
const status = (page: Page) => page.getByRole("status", { name: "Status" });

async function newPage(page: Page, title: string) {
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	await expect(page).not.toHaveURL(from);
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	await expect(editor(page)).toBeVisible();
	await editor(page).click();
}

/** What the page did that it must not: a refused load, a request to another server, a dialog of a script. */
function watch(page: Page, origin: string) {
	const faults: string[] = [];
	page.on("request", (request) => {
		const url = request.url();
		if (!/^(blob|data):/.test(url) && new URL(url).origin !== origin)
			faults.push(`outside: ${url}`);
	});
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy"))
			faults.push(message.text());
	});
	page.on("pageerror", (error) => faults.push(error.message));
	page.on("dialog", (dialog) => {
		faults.push(`dialog: ${dialog.message()}`);
		void dialog.dismiss();
	});
	return faults;
}

/** A line of the "/" menu, chosen by its name. */
async function slash(page: Page, name: string) {
	await page.keyboard.type("/");
	const search = page.locator('[role="combobox"][aria-autocomplete="list"]');
	await search.pressSequentially(name);
	await page.getByRole("option", { name, exact: true }).click();
}

/** The cursor in the empty last line of the page. */
async function toEnd(page: Page) {
	await page.keyboard.press("ControlOrMeta+End");
}

/** The text of the drawing that a picture shows. */
const drawing = (page: Page, nth = 0) =>
	page
		.getByRole("img", { name: /^Diagram \(/ })
		.nth(nth)
		.evaluate(async (img: HTMLImageElement) => {
			await img.decode();
			return { src: img.src, width: img.naturalWidth };
		});

test("boxes, formulas, a diagram, tabs and columns are made, drawn and synced, with nothing from outside", async ({
	page,
	context,
	server,
}) => {
	await firstRunSetup(page, server);
	const origin = new URL(server.baseURL).origin;
	const faults = watch(page, origin);
	await gotoApp(page, "/notes");
	await newPage(page, "Server notes");

	await page.keyboard.type(":::warning ");
	await page.keyboard.type("The pot gets very hot.");
	await expect(
		editor(page).getByRole("button", { name: "Warning", exact: true }),
	).toBeVisible();
	// its own frame, not the look of anything else of the app
	await expect(editor(page).locator("[data-box=warning]")).toHaveCSS(
		"border-top-width",
		"1px",
	);

	// the symbol stands beside the title, not above it
	const top = async (name: string | RegExp) =>
		(
			await editor(page)
				.getByRole("button", { name, exact: true })
				.boundingBox()
		)?.y ?? 0;
	expect(
		Math.abs((await top(/^Change the kind of box/)) - (await top("Warning"))),
	).toBeLessThan(8);

	await toEnd(page);
	await page.keyboard.press("Enter");
	await slash(page, "Diagram");
	await expect.poll(async () => (await drawing(page)).width).toBeGreaterThan(0);
	expect((await drawing(page)).src).toMatch(/^blob:/);
	// its colours are there: a box of the drawing is not left black
	const fill = await page.evaluate(
		async (src) => {
			const img = new Image();
			img.src = src;
			await img.decode();
			const canvas = document.createElement("canvas");
			canvas.width = img.naturalWidth;
			canvas.height = img.naturalHeight;
			const draw = canvas.getContext("2d");
			draw?.drawImage(img, 0, 0);
			// inside the first box, beside its word
			return [...(draw?.getImageData(16, 28, 1, 1).data ?? [])];
		},
		(await drawing(page)).src,
	);
	expect((fill[0] ?? 0) + (fill[1] ?? 0) + (fill[2] ?? 0)).toBeGreaterThan(60);

	await editor(page).locator("[data-slate-node=element]").last().click();
	await page.keyboard.type("Days are $$\\frac{free}{daily}$$ here.");
	await expect(editor(page).locator(".nt-math.is-inline .katex")).toBeVisible();
	await page.keyboard.press("Enter");
	await page.keyboard.type("$$ ");
	const field = page.getByRole("textbox", { name: "Formula (KaTeX)" });
	await expect(field).toBeFocused();
	await field.fill("T = \\sqrt{\\sum_{i=0}^{n} \\mathbb{R}_i}");
	await expect(editor(page).locator(".nt-math.is-block .katex")).toBeVisible();
	// the field keeps the keyboard while it writes
	await field.pressSequentially(" + 1", { delay: 50 });
	await expect(field).toHaveValue(/i} \+ 1$/);
	await field.press("Enter");

	// the fonts of the formulas come from the panel itself
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					[...document.fonts].filter(
						(f) => f.family.startsWith("KaTeX") && f.status === "loaded",
					).length,
			),
		)
		.toBeGreaterThan(1);
	expect(
		await page.evaluate(
			() => [...document.fonts].filter((f) => f.status === "error").length,
		),
	).toBe(0);

	await editor(page).locator("[data-slate-node=element]").last().click();
	await slash(page, "Tabs");
	await page.keyboard.type("Updates on Fridays.");
	await page.getByRole("tab", { name: "Tab 1" }).click();
	const name = page.getByRole("textbox", { name: "Name of the tab" });
	await name.fill("build-vm");
	await name.press("Enter");
	await page.getByRole("tab", { name: "Tab 2" }).click();
	await expect(editor(page).getByText("Updates on Fridays.")).toBeHidden();
	await page.getByRole("tab", { name: "build-vm" }).press("ArrowRight");
	await page.getByRole("tab", { name: "Tab 2" }).press("Alt+ArrowLeft");
	await expect(page.getByRole("tab").first()).toHaveText("Tab 2");
	await page.getByRole("tab", { name: "build-vm" }).click();
	await page
		.getByRole("tab", { name: "build-vm" })
		.dragTo(page.getByRole("tab", { name: "Tab 2" }));
	await expect(page.getByRole("tab").first()).toHaveText("build-vm");
	// from the bar into the tab and back, with the keyboard alone
	await page.getByRole("tab", { name: "build-vm" }).press("ArrowDown");
	await page.keyboard.type("From the bar. ");
	await expect(editor(page)).toContainText("From the bar.");
	await page.keyboard.press("Alt+F10");
	await expect(page.getByRole("tab", { name: "build-vm" })).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await page.getByRole("tab", { name: "Tab 2" }).press("Escape");
	await page.keyboard.type("Into the second. ");
	await expect(editor(page)).toContainText("Into the second.");
	await page.keyboard.press("Alt+F10");
	await page.getByRole("tab", { name: "Tab 2" }).press("ArrowLeft");

	await expect(status(page)).toContainText("Synced");
	const other = await context.newPage();
	const otherFaults = watch(other, origin);
	await other.goto(page.url());
	await expect(
		editor(other).getByRole("button", { name: "Warning", exact: true }),
	).toBeVisible();
	await expect(other.getByRole("tab", { name: "build-vm" })).toBeVisible();
	await expect(editor(other).locator(".katex")).toHaveCount(2);
	await expect
		.poll(async () => (await drawing(other)).width)
		.toBeGreaterThan(0);

	// folding is part of the page
	await editor(page)
		.getByRole("button", { name: "Warning", exact: true })
		.click();
	await expect(editor(other).getByText("The pot gets very hot.")).toBeHidden();
	await other.close();
	expect([...faults, ...otherFaults]).toEqual([]);
});

test("a hostile diagram and formula do nothing", async ({ page, server }) => {
	await firstRunSetup(page, server);
	const faults = watch(page, new URL(server.baseURL).origin);
	// every picture the page makes of a drawing is kept, to be read below
	await page.addInitScript(() => {
		const made: Blob[] = [];
		Object.assign(window, { made });
		const create = URL.createObjectURL;
		URL.createObjectURL = (blob) => {
			made.push(blob as Blob);
			return create.call(URL, blob);
		};
	});
	await gotoApp(page, "/notes");
	await newPage(page, "Hostile");

	const lines = [
		'%%{init: {"securityLevel":"loose","themeCSS":"*{background:url(https://example.com/a.png)}"}}%%',
		"flowchart TD",
		'  A["<img src=https://example.com/x.png onerror=alert(1)><script>alert(2)</script>"] --> B',
		'  A@{ img: "https://example.com/i.png", label: "x" }',
		'  click B "javascript:alert(3)"',
	];
	await slash(page, "Diagram");
	await page.keyboard.press("ControlOrMeta+a");
	// pasted, so that no bracket is closed or indented for us
	await page.evaluate((text) => {
		const data = new DataTransfer();
		data.setData("text/plain", text);
		document.activeElement?.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData: data,
				bubbles: true,
				cancelable: true,
			}),
		);
	}, lines.join("\n"));
	await expect(editor(page)).toContainText("javascript:alert(3)");
	await expect(
		page
			.getByRole("img", { name: /^Diagram \(/ })
			.or(editor(page).getByText("Cannot draw this yet")),
	).toBeVisible();
	await page.waitForLoadState("networkidle");
	const pictures = await page.evaluate(() =>
		Promise.all(
			(window as unknown as { made: Blob[] }).made
				.filter((blob) => blob.type === "image/svg+xml")
				.map((blob) => blob.text()),
		),
	);
	expect(pictures.join("")).not.toMatch(
		/<image|<script|<foreignObject|javascript:|url\(\s*["']?http|onerror=/,
	);
	await expect(editor(page).locator("a, script, iframe")).toHaveCount(0);
	expect(faults).toEqual([]);
});

test("boxes, a diagram and tabs can be read and used on the phone", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const faults = watch(page, new URL(server.baseURL).origin);
	await gotoApp(page, "/notes");
	await newPage(page, "Phone");
	await page.keyboard.type(":::tip ");
	await page.keyboard.type("A tray of water.");
	await expect(
		editor(page).getByRole("button", { name: "Tip", exact: true }),
	).toBeVisible();
	await editor(page).locator("[data-slate-node=element]").last().click();
	await slash(page, "Diagram");
	await expect.poll(async () => (await drawing(page)).width).toBeGreaterThan(0);
	await editor(page).locator("[data-slate-node=element]").last().click();
	await slash(page, "Tabs");
	await page.getByRole("tab", { name: "Tab 2" }).tap();
	await expect(page.getByRole("tab", { name: "Tab 2" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	// nothing is wider than the screen
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		),
	).toBeLessThanOrEqual(0);
	expect(faults).toEqual([]);
});

test("a formula or a diagram nested hundreds deep is said, and the page stays usable", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Deep");
	const formula = async (tex: string) => {
		await toEnd(page);
		await page.keyboard.type("$$ ");
		const field = page.getByRole("textbox", { name: "Formula (KaTeX)" });
		await expect(field).toBeFocused();
		await field.fill(tex);
		await field.press("Enter");
	};
	await formula(`${"\\sqrt{".repeat(280)}x${"}".repeat(280)}`);
	await expect(editor(page)).toContainText("nested too deeply");
	// the deepest that is drawn
	await formula(`${"\\sqrt{".repeat(29)}x${"}".repeat(29)}`);
	await expect(editor(page).locator(".katex")).toBeVisible({ timeout: 5000 });

	await toEnd(page);
	await slash(page, "Diagram");
	const source = editor(page).locator("pre").last();
	await expect(source).toBeVisible();
	await source.click();
	await page.keyboard.press("ControlOrMeta+a");
	const lines = [
		"flowchart TD",
		...Array.from({ length: 300 }, (_, i) => `subgraph s${i}`),
		"a-->b",
		...Array.from({ length: 300 }, () => "end"),
	];
	await page.keyboard.insertText(lines.join("\n"));

	await expect(editor(page)).toContainText("subgraph s299");
	// reloaded, with all of it in the page
	await expect(status(page)).toContainText("Synced");
	await page.reload();
	await expect(editor(page)).toContainText("nested too deeply");
	// longer than the worker is given to draw
	await page.waitForTimeout(8000);
	await editor(page).click();
	await toEnd(page);
	await page.keyboard.type("still here");
	await expect(editor(page)).toContainText("still here");
});

test("a kind of diagram that was never loaded waits for the connection", async ({
	page,
	context,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Kinds");
	await slash(page, "Diagram");
	const drawn = page.getByRole("img", { name: /^Diagram \(/ });
	await expect(drawn).toBeVisible();

	await context.setOffline(true);
	await editor(page).locator("pre").first().click();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.insertText(
		"mindmap\n  root((beans))\n    sow\n    water",
	);
	const fault = editor(page).locator(".nt-diagram-fault");
	await expect(fault).toContainText("has not been loaded on this device");

	await context.setOffline(false);
	await expect(drawn).toHaveAccessibleName(/mindmap/, { timeout: 15_000 });
});

// Every letter typed right after the keyboard comes back into the text has to be there: nothing waits here between the
// key that goes back and the typing.
test("no letter is lost on the way back into the text", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Back");
	const keys = page.keyboard;
	await slash(page, "Tabs");
	await keys.type("first. ");
	const panel = (name: string) =>
		editor(page).locator(".nt-tab-panel").filter({ hasText: name });

	// from the bar, to the other tab and back again, by each of the three keys
	const ways = ["Escape", "ArrowDown", "Alt+F10", "Escape"];
	for (const [turn, way] of ways.entries()) {
		await keys.press("Alt+F10");
		await keys.press(turn % 2 ? "ArrowLeft" : "ArrowRight");
		await keys.press(way);
		await keys.type(`Word${turn}. `);
		await expect(panel(`Word${turn}. `)).toBeVisible();
	}
	// Tab 1 is the one shown
	await expect(panel("first.")).toContainText("Word3. Word1. first. ");
	await page.getByRole("tab", { name: "Tab 2" }).click();
	await expect(panel("Word0.")).toContainText("Word2. Word0. ");
	// the shown one pressed again asks for its name; another one is still shown when it is pressed then
	await page.getByRole("tab", { name: "Tab 2" }).click();
	await expect(
		page.getByRole("textbox", { name: "Name of the tab" }),
	).toBeFocused();
	await page.getByRole("tab", { name: "Tab 1" }).click();
	await expect(panel("first.")).toBeVisible();

	// Alt+arrow and Enter in the name field leave the keyboard on the bar, and it does not come back there later
	await newPage(page, "Back after moving");
	await slash(page, "Tabs");
	await page.getByRole("tab", { name: "Tab 1" }).press("Alt+ArrowRight");
	await expect(page.getByRole("tab", { name: "Tab 1" })).toBeFocused();
	await keys.press("Escape");
	await keys.type("Moved. ");
	await expect(panel("Moved.")).toContainText("Moved. ");

	// from the lists of "/" and "@"
	await newPage(page, "Back from a list");
	for (const sign of ["/", "@"]) {
		await keys.type(`aa ${sign}`);
		await keys.press("Escape");
		await keys.type(`bb${sign} `);
		await expect(editor(page)).toContainText(`aa ${sign}bb${sign} `);
		await keys.press("Enter");
	}
	await slash(page, "Heading 2");
	await keys.type("Chosen. ");
	await expect(editor(page).locator("h2")).toHaveText("Chosen. ");

	// from the field of a date and from the find bar
	await newPage(page, "Back from a date");
	await keys.type("aa // bb");
	for (const key of ["Enter", "Escape"]) {
		await editor(page)
			.getByRole("button", { name: /^Date / })
			.click();
		await page.getByLabel("Day").focus();
		await keys.press(key);
		await keys.type(`${key}Date. `);
		await expect(editor(page)).toContainText(`${key}Date. `);
	}
	await keys.press("ControlOrMeta+f");
	await keys.type("bb");
	await keys.press("Escape");
	await keys.type("Found. ");
	await expect(editor(page)).toContainText("Found. ");

	// from the field of a formula
	await newPage(page, "Back from a formula");
	await keys.type("aa $$x^2$$ bb");
	for (const key of ["Enter", "Escape"]) {
		await editor(page)
			.getByRole("button", { name: "Edit the formula x^2" })
			.click();
		const field = page.getByRole("textbox", { name: "Formula (KaTeX)" });
		await expect(field).toBeFocused();
		await keys.press(key);
		await keys.type(`${key}Typed. `);
		await expect(editor(page)).toContainText(`${key}Typed. `);
	}
});
