import type { CDPSession, Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// An idle neo window must not keep Chrome redrawing (the owner's YouTube lagged beside an open, idle neo): with the window
// focused and nothing changing, no CSS animation runs after a few seconds; with the window in the background none runs at all.
// The numbers (running animations, rAF callbacks, compositor frames over 3 s) are printed for the before/after table.

test.use({
	serverEnv: {
		NEO_FEATURES: `${DOCKER_ONLY},activity,machines.backups,settings.backups,docker.backups`,
	},
});

// The CDP calls (screencast, focus emulation, metrics) exist in Chromium only.
test.beforeEach(({ browserName }) => {
	test.skip(browserName !== "chromium", "Chromium only (CDP)");
});

/** The 7-view measurement sweep takes about 90 s: opt in with `NEO_E2E_IDLE_MEASURE=1` (like NEO_SHOTS_DIR for screenshots). */
const MEASURE = Boolean(process.env.NEO_E2E_IDLE_MEASURE);

interface Sample {
	/** Compositor frames Chrome produced in the window (the screencast only gets a frame when something changed). */
	frames: number;
	/** requestAnimationFrame callbacks that ran. */
	raf: number;
	/** CSS animations running at the end of the window, by name (infinite ones marked with `~`). */
	running: string[];
	recalcStyle: number;
	layout: number;
}

async function metric(cdp: CDPSession, name: string): Promise<number> {
	const { metrics } = await cdp.send("Performance.getMetrics");
	return metrics.find((m) => m.name === name)?.value ?? 0;
}

const WINDOW_MS = 3000;

/** Watches the page for 3 s without touching it. */
async function sample(page: Page, cdp: CDPSession): Promise<Sample> {
	let frames = 0;
	const onFrame = (frame: { sessionId: number }) => {
		frames += 1;
		void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId });
	};
	cdp.on("Page.screencastFrame", onFrame);
	await cdp.send("Page.startScreencast", {
		format: "jpeg",
		quality: 1,
		maxWidth: 160,
		maxHeight: 100,
		everyNthFrame: 1,
	});
	const recalc0 = await metric(cdp, "RecalcStyleCount");
	const layout0 = await metric(cdp, "LayoutCount");
	await page.evaluate(() => {
		(window as unknown as { __raf: number }).__raf = 0;
	});
	await page.waitForTimeout(WINDOW_MS);
	await cdp.send("Page.stopScreencast");
	cdp.off("Page.screencastFrame", onFrame);
	const recalc1 = await metric(cdp, "RecalcStyleCount");
	const layout1 = await metric(cdp, "LayoutCount");
	const inPage = await page.evaluate(() => ({
		raf: (window as unknown as { __raf: number }).__raf,
		running: document
			.getAnimations()
			.filter((a) => a instanceof CSSAnimation && a.playState === "running")
			.map((a) => {
				const name =
					(a as CSSAnimation).animationName ??
					(a as CSSTransition).transitionProperty ??
					"?";
				const infinite = a.effect?.getComputedTiming().iterations === Infinity;
				return `${infinite ? "~" : ""}${name}`;
			}),
	}));
	return {
		frames,
		raf: inPage.raf,
		running: inPage.running,
		recalcStyle: recalc1 - recalc0,
		layout: layout1 - layout0,
	};
}

function summarize(label: string, s: Sample): string {
	const counts = new Map<string, number>();
	for (const name of s.running) counts.set(name, (counts.get(name) ?? 0) + 1);
	const list = [...counts].map(([n, c]) => `${n}x${c}`).join(" ") || "none";
	return `IDLE-REDRAW ${label}: frames=${s.frames} raf=${s.raf} style=${s.recalcStyle} layout=${s.layout} running=${s.running.length} [${list}]`;
}

async function setUp(page: Page): Promise<CDPSession> {
	await page.addInitScript(() => {
		const w = window as unknown as { __raf: number };
		w.__raf = 0;
		const original = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = (cb) =>
			original((ts) => {
				w.__raf += 1;
				cb(ts);
			});
	});
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Performance.enable");
	// A headless window has no focus of its own; the idle watch asks `document.hasFocus()`.
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	return cdp;
}

/** Goes idle as a window does that lost the focus to another one: a `blur` on the window. */
async function blurWindow(page: Page, cdp: CDPSession) {
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
	await page.evaluate(() => {
		Object.defineProperty(document, "hasFocus", {
			configurable: true,
			value: () => false,
		});
		window.dispatchEvent(new Event("blur"));
	});
}

async function focusWindow(page: Page, cdp: CDPSession) {
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	await page.evaluate(() => {
		Object.defineProperty(document, "hasFocus", {
			configurable: true,
			value: () => true,
		});
		window.dispatchEvent(new Event("focus"));
	});
}

/** Window with a red dot (a Docker or machine row in error shows one) and the live dot, on top of whatever the view is. */
async function addStatusDots(page: Page) {
	await page.evaluate(() => {
		const holder = document.createElement("div");
		holder.id = "idle-probe";
		holder.style.cssText =
			"position:fixed;left:40px;bottom:40px;display:flex;gap:8px;z-index:9999";
		holder.innerHTML =
			'<span class="dot dot-error"></span><span class="live-dot"></span><span class="skel" style="width:60px"></span>';
		document.body.append(holder);
	});
}

const VIEWS: { name: string; open: (page: Page) => Promise<void> }[] = [
	{
		name: "desktop, Overview open",
		open: async (page) => {
			await page.goto("/desktop");
			await expect(appFrame(page, "home")).toBeVisible();
		},
	},
	{ name: "Backups", open: (page) => gotoApp(page, "/backups") },
	{ name: "Docker", open: (page) => gotoApp(page, "/docker") },
	{ name: "Activity", open: (page) => gotoApp(page, "/activity") },
	{ name: "Network", open: (page) => gotoApp(page, "/network") },
	{ name: "Machines", open: (page) => gotoApp(page, "/machines") },
	{
		name: "Overview with status dots",
		open: async (page) => {
			await gotoApp(page, "/home");
			await addStatusDots(page);
		},
	},
];

test("idle: focused, nothing loops after a few seconds; in the background nothing runs at all (measurement, opt in)", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	test.skip(!MEASURE, "slow (about 90 s): set NEO_E2E_IDLE_MEASURE=1");
	test.setTimeout(240_000);
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	const report: string[] = [];
	const failures: string[] = [];
	for (const view of VIEWS) {
		await view.open(page);
		await focusWindow(page, cdp);
		// Settle: entry animations and first loads are over, a spinner for a load in flight may still run.
		await page.waitForTimeout(6000);
		const focused = await sample(page, cdp);
		report.push(summarize(`${view.name} / focused`, focused));
		if (focused.running.some((n) => n.startsWith("~")))
			failures.push(`${view.name}: infinite animation while focused`);
		// Finite animations that a poll restarts may still run (they are in the report); only a loop is a failure.
		await expect(page.locator("html")).not.toHaveAttribute("data-idle", "");
		await blurWindow(page, cdp);
		await expect(page.locator("html")).toHaveAttribute("data-idle", "");
		await page.waitForTimeout(500);
		const blurred = await sample(page, cdp);
		report.push(summarize(`${view.name} / unfocused`, blurred));
		if (blurred.running.length > 0)
			failures.push(`${view.name}: animation running while unfocused`);
		if (blurred.raf > 0)
			failures.push(`${view.name}: rAF callbacks while unfocused`);
	}
	console.log(report.join("\n"));
	expect(failures).toEqual([]);
});

test("the window is idle again when the page goes to the background and awake when it returns", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	await page.goto("/desktop");
	await expect(appFrame(page, "home")).toBeVisible();
	await focusWindow(page, cdp);
	const html = page.locator("html");
	await expect(html).not.toHaveAttribute("data-idle", "");
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(html).toHaveAttribute("data-idle", "");
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "visible",
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(html).not.toHaveAttribute("data-idle", "");
	// The idle rule reaches pseudo-elements too (the error dot's ring): nothing runs, the status dots rest.
	await blurWindow(page, cdp);
	await addStatusDots(page);
	expect(
		await page.evaluate(() =>
			document
				.getAnimations()
				.every(
					(a) => !(a instanceof CSSAnimation) || a.playState !== "running",
				),
		),
	).toBe(true);
});

test("idle: no loop runs on the Overview while focused, and nothing runs when unfocused", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	await page.goto("/desktop");
	await expect(appFrame(page, "home")).toBeVisible();
	await focusWindow(page, cdp);
	await addStatusDots(page);
	await page.waitForTimeout(1500);
	const loops = () =>
		page.evaluate(() =>
			document
				.getAnimations()
				.filter((a) => a.effect?.getComputedTiming().iterations === Infinity)
				.filter((a) => a.playState === "running")
				.map((a) => (a as CSSAnimation).animationName),
		);
	// a loop on screen is allowed only for something that is loading; the mock host's Overview has none that lasts
	expect((await loops()).filter((n) => n !== "spin")).toEqual([]);
	await blurWindow(page, cdp);
	expect(
		await page.evaluate(
			() =>
				document
					.getAnimations()
					.filter((a) => a instanceof CSSAnimation && a.playState === "running")
					.length,
		),
	).toBe(0);
});

test("idle: what mounts while the window is unfocused is visible and on screen (animations end, they are not frozen at frame 0)", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	await page.goto("/desktop");
	await expect(appFrame(page, "home")).toBeVisible();
	await focusWindow(page, cdp);
	await blurWindow(page, cdp);
	const html = page.locator("html");
	await expect(html).toHaveAttribute("data-idle", "");

	// a window: opened from the Dock while idle
	await page
		.getByRole("toolbar", { name: "Dock", exact: true })
		.getByRole("button", { name: "Docker", exact: true })
		.click();
	const dockerWin = page
		.locator("section.wm-win")
		.filter({ has: page.locator('[data-app-frame="docker"]') });
	await expect(dockerWin).toBeVisible();

	// a toast, a dialog and an indeterminate bar, mounted with the markup the app uses
	await page.evaluate(() => {
		const holder = document.createElement("div");
		holder.id = "idle-mount";
		holder.innerHTML = `
			<div class="toasts"><div class="toast-group"><div class="toast" id="m-toast">Backup finished</div></div></div>
			<div class="dlg-scrim"><div class="dlg" id="m-dlg" role="dialog" aria-label="Probe">A dialog</div></div>
			<div class="progress is-indeterminate" id="m-bar" style="position:fixed;left:40px;top:40px;width:200px"><i></i></div>`;
		document.body.append(holder);
	});
	await expect(html).toHaveAttribute("data-idle", "");

	const state = (selector: string) =>
		page
			.locator(selector)
			.first()
			.evaluate((el) => {
				const r = el.getBoundingClientRect();
				const inView =
					r.width > 0 &&
					r.height > 0 &&
					r.left >= 0 &&
					r.top >= 0 &&
					r.right <= window.innerWidth &&
					r.bottom <= window.innerHeight;
				const parent = el.parentElement?.getBoundingClientRect();
				return {
					opacity: getComputedStyle(el).opacity,
					inView,
					// the bar's child must overlap its track (a sweep left at translateX(-100%) would be clipped away)
					inParent: parent
						? r.right > parent.left && r.left < parent.right
						: true,
					running: el
						.getAnimations({ subtree: true })
						.filter(
							(a) => a instanceof CSSAnimation && a.playState === "running",
						).length,
				};
			});
	for (const selector of [
		'section.wm-win:has([data-app-frame="docker"])',
		"#m-toast",
		"#m-dlg",
	]) {
		const s = await state(selector);
		expect(s, selector).toEqual({
			opacity: "1",
			inView: true,
			inParent: true,
			running: 0,
		});
	}
	// the bar of unknown progress has no sweep while idle: it is full and dimmed, so that it does not read as progress
	const bar = await state("#m-bar > i");
	expect(bar.inParent).toBe(true);
	expect(bar.running).toBe(0);
	expect(bar.opacity).toBe("0.55");
	const fill = await page
		.locator("#m-bar > i")
		.evaluate((el) => el.getBoundingClientRect().width);
	expect(fill).toBeCloseTo(200, 0);
	await expect(html).toHaveAttribute("data-idle", "");
});

test("idle: focus inside an iframe, then leaving the browser, goes idle; coming back wakes the window", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	await page.goto("/desktop");
	await expect(appFrame(page, "home")).toBeVisible();
	// the focus is the real one here (emulated by the browser, `setUp` turned it on), `document.hasFocus` is not overridden
	// a real iframe takes the focus (a web app in a window does the same): the parent gets a blur, but the document keeps focus
	await page.evaluate(() => {
		const frame = document.createElement("iframe");
		frame.id = "idle-frame";
		frame.style.cssText =
			"position:fixed;left:0;bottom:0;width:120px;height:80px;z-index:9999";
		document.body.append(frame);
		frame.focus();
		frame.contentWindow?.focus();
	});
	const html = page.locator("html");
	await expect
		.poll(() => page.evaluate(() => document.activeElement?.id))
		.toBe("idle-frame");
	await page.waitForTimeout(1200);
	await expect(html).not.toHaveAttribute("data-idle", "");
	// the user switches to another app: the parent gets no event at all, only `document.hasFocus()` changes
	// (a headless page cannot lose its focus for real, so the answer is switched by hand and no event is sent)
	const setFocused = (focused: boolean) =>
		page.evaluate((value) => {
			Object.defineProperty(document, "hasFocus", {
				configurable: true,
				value: () => value,
			});
		}, focused);
	await setFocused(false);
	await expect(html).toHaveAttribute("data-idle", "", { timeout: 4000 });
	// and comes back into the iframe
	await setFocused(true);
	await expect(html).not.toHaveAttribute("data-idle", "", { timeout: 4000 });
});

test("phone: only a hidden page is idle, losing the focus is not", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "phone project only");
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	await page.goto("/home");
	await expect(appFrame(page, "home")).toBeVisible();
	await blurWindow(page, cdp);
	await page.waitForTimeout(300);
	await expect(page.locator("html")).not.toHaveAttribute("data-idle", "");
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(page.locator("html")).toHaveAttribute("data-idle", "");
});

test("reduced motion: no animation repeats and nothing runs for long", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await page.emulateMedia({ reducedMotion: "reduce" });
	await firstRunSetup(page, server);
	const cdp = await setUp(page);
	await page.goto("/desktop");
	await expect(appFrame(page, "home")).toBeVisible();
	await focusWindow(page, cdp);
	await addStatusDots(page);
	await page.evaluate(() => {
		const bar = document.createElement("div");
		bar.id = "idle-bar";
		bar.className = "progress is-indeterminate";
		bar.style.cssText = "position:fixed;left:40px;top:40px;width:200px";
		bar.innerHTML = "<i></i>";
		document.body.append(bar);
	});
	await page.waitForTimeout(1500);
	// no sweep, so no 35 % bar that would read as progress: a full-width, dimmed, striped bar
	const bar = await page.locator("#idle-bar > i").evaluate((el) => ({
		fill: el.getBoundingClientRect().width / 200,
		opacity: Number(getComputedStyle(el).opacity),
		striped: getComputedStyle(el).backgroundImage.includes("gradient"),
	}));
	expect(bar.fill).toBeCloseTo(1, 1);
	expect(bar.opacity).toBeLessThan(1);
	expect(bar.striped).toBe(true);
	const infinite = await page.evaluate(() =>
		document
			.getAnimations()
			.filter((a) => a.effect?.getComputedTiming().iterations === Infinity)
			.map((a) => (a as CSSAnimation).animationName),
	);
	expect(infinite).toEqual([]);
	const running = await page.evaluate(
		() =>
			document.getAnimations().filter((a) => a.playState === "running").length,
	);
	expect(running).toBe(0);
});

test.describe("the traffic globe", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: `${DOCKER_ONLY},activity`,
			NEO_MOCK_FLOWS: "e2e",
			NEO_NETFLOWS_LEARNING_MS: "10000",
		},
	});

	test("its animation loop runs while the window is focused and stops while it is not, and a resize while unfocused still draws one frame", async ({
		page,
		server,
		isMobile,
	}) => {
		test.skip(Boolean(isMobile), "desktop project only");
		test.setTimeout(120_000);
		await firstRunSetup(page, server);
		const cdp = await setUp(page);
		await page.goto("/network/traffic");
		await page
			.getByRole("button", { name: "Turn on", exact: true })
			.click({ timeout: 30_000 });
		await page
			.getByRole("dialog", { name: "Turn on network flows" })
			.getByRole("button", { name: "Turn on", exact: true })
			.click();
		await expect(page.locator(".nf-globe canvas").first()).toBeVisible({
			timeout: 30_000,
		});
		await focusWindow(page, cdp);
		await page.waitForTimeout(2000);
		const focused = await sample(page, cdp);
		console.log(summarize("traffic globe / focused", focused));
		await blurWindow(page, cdp);
		await page.waitForTimeout(500);
		const blurred = await sample(page, cdp);
		console.log(summarize("traffic globe / unfocused", blurred));
		// a resize clears the canvas: while unfocused the globe still draws one still frame (not the loop)
		await page.evaluate(() => {
			(window as unknown as { __raf: number }).__raf = 0;
			const box = document.querySelector<HTMLElement>(".nf-globe");
			if (box) box.style.width = `${Math.round(box.clientWidth * 0.8)}px`;
		});
		await page.waitForTimeout(800);
		const afterResize = await page.evaluate(
			() => (window as unknown as { __raf: number }).__raf,
		);
		expect(afterResize).toBeGreaterThan(0);
		expect(afterResize).toBeLessThan(10);
		await focusWindow(page, cdp);
		await page.waitForTimeout(500);
		const back = await sample(page, cdp);
		console.log(summarize("traffic globe / focused again", back));
		// the loop is off: at most a still frame now and then for new data (focused it is ~180 in 3 s)
		expect(blurred.raf).toBeLessThan(10);
		expect(blurred.running).toEqual([]);
		expect(back.raf).toBeGreaterThan(30);
	});
});
