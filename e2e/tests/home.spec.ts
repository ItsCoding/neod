import type { WebSocketRoute } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, phoneDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Overview: the fixed status line and the grid of tiles. The grid's editing is in home-grid.spec.ts.
// Docker (with its seeded crash-looping stack) puts attention items on the page; Activity gives the CPU tile somewhere to go.
const WITH_ATTENTION = `${DOCKER_ONLY},activity,updates`;

test("home shows the seeded CPU load from the live subscription", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await expect(
		page.getByRole("heading", { name: "All systems operational" }),
	).toBeVisible();
	const cpu = page.getByRole("region", { name: "CPU" });
	await expect(cpu.getByText("23", { exact: true })).toBeVisible();
});

test("the status line names the state, the host and its uptime, the LAN address and the range of the load tiles", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/home");
	const frame = appFrame(page, "home");
	const status = frame.getByRole("region", { name: "System status" });
	await expect(
		status.getByRole("heading", { name: "All systems operational" }),
	).toBeVisible();
	await expect(
		frame.getByRole("heading", { level: 1, name: "Overview" }),
	).toHaveCount(isMobile ? 1 : 0);
	await expect(status.locator(".hm-host")).toContainText("up");
	await expect(
		status.getByRole("button", { name: "Copy LAN address" }),
	).toBeVisible();
	await expect(status.getByText("Last hour")).toBeVisible();
	await status.getByRole("button", { name: "6h", exact: true }).click();
	await expect(status.getByText("Last 6 hours")).toBeVisible();
});

test("the default layout shows the base tiles, in 4 columns when the window is wide and 2 on a phone", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/home");
	const frame = appFrame(page, "home");
	for (const name of ["CPU", "Memory", "Disk I/O", "Network"]) {
		await expect(
			frame.getByRole("region", { name, exact: true }),
		).toBeVisible();
	}
	// the default features have machines and no Docker, Activity or backups
	for (const name of ["Machines", "Reachability", "Disks"]) {
		await expect(
			frame.getByRole("region", { name, exact: true }),
		).toBeVisible();
	}
	for (const name of ["Stacks", "Backups"]) {
		await expect(frame.getByRole("region", { name, exact: true })).toHaveCount(
			0,
		);
	}
	await expect(
		frame
			.getByRole("region", { name: "CPU", exact: true })
			.getByText("23", { exact: true }),
	).toBeVisible();
	const grid = frame.locator(".hm-grid");
	if (isMobile) {
		await expect(grid).toHaveAttribute("data-columns", "2");
		await expect(grid).toHaveAttribute("data-class", "phone");
		return;
	}
	await page
		.getByRole("region", { name: "Overview", exact: true })
		.and(page.locator("section.wm-win"))
		.getByRole("button", { name: "Maximize" })
		.click();
	await expect(grid).toHaveAttribute("data-columns", "4");
	await expect(grid).toHaveAttribute("data-class", "desktop");
	// four load tiles in one row
	// (the tiles glide to their places, so the rows are read until they have settled)
	const loads = frame.locator(
		'.hm-tile[data-kind="cpu"], .hm-tile[data-kind="memory"], .hm-tile[data-kind="disk-io"], .hm-tile[data-kind="network"]',
	);
	await expect(loads).toHaveCount(4);
	await expect
		.poll(async () => {
			const tops = await loads.evaluateAll((els) =>
				els.map((el) => Math.round(el.getBoundingClientRect().top)),
			);
			return new Set(tops).size;
		})
		.toBe(1);
});

test("the Backups tile is not on the Overview where the host has no Backups app", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/home");
	const frame = appFrame(page, "home");
	await expect(
		frame.getByRole("region", { name: "Machines", exact: true }),
	).toBeVisible();
	await expect(
		frame.getByRole("region", { name: "Backups", exact: true }),
	).toHaveCount(0);
	await expect(frame.getByText("Backups are not available")).toHaveCount(0);
});

test.describe("with the Backups app", () => {
	test.use({ serverEnv: { NEO_FEATURES: "home,machines,settings.backups" } });

	test("the default layout has the Backups tile", async ({ page, server }) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/home");
		await expect(
			appFrame(page, "home").getByRole("region", {
				name: "Backups",
				exact: true,
			}),
		).toBeVisible();
	});
});

test.describe("with Docker and Activity", () => {
	test.use({ serverEnv: { NEO_FEATURES: WITH_ATTENTION } });

	test("tiles open their apps: CPU opens Activity, Machines opens Machines, Disks opens Disk", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/home");
		const home = appFrame(page, "home");
		await expect(
			home.getByRole("region", { name: "CPU", exact: true }),
		).toBeVisible();
		for (const [tile, app] of [
			["CPU", "activity"],
			["Machines", "machines"],
			["Disks", "disk"],
		] as const) {
			// the opened app covers the Overview (a window on the desktop, the screen on a phone)
			await gotoApp(page, "/home");
			// the corner: a tile with rows has links of its own in the middle
			await home
				.getByRole("link", { name: `Open ${tile}` })
				.click({ position: { x: 4, y: 4 } });
			await expect(appFrame(page, app)).toBeVisible();
		}
	});

	test("what needs attention is a short list: three rows, the rest behind N more, Open goes to the app", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/home");
		const home = appFrame(page, "home");
		const status = home.getByRole("region", { name: "System status" });
		await expect(
			status.getByRole("heading", { name: "Needs attention" }),
		).toBeVisible();
		const list = home.getByRole("region", { name: "Needs attention" });
		await expect(list.getByRole("listitem").first()).toBeVisible();
		expect(await list.getByRole("listitem").count()).toBeLessThanOrEqual(3);
		const more = list.getByRole("button", { name: /\d+ more/ });
		if ((await more.count()) > 0) {
			const before = await list.getByRole("listitem").count();
			await more.click();
			expect(await list.getByRole("listitem").count()).toBeGreaterThan(before);
			await list.getByRole("button", { name: "Show fewer" }).click();
			expect(await list.getByRole("listitem").count()).toBe(before);
		}
		await list.getByRole("link", { name: /Open/ }).first().click();
		await expect(appFrame(page, "docker")).toBeVisible();
	});

	test("the Stacks tile lists the crash looping stack first", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/home");
		const stacks = appFrame(page, "home").getByRole("region", {
			name: "Stacks",
			exact: true,
		});
		await expect(stacks.getByText(/crash looping/)).toBeVisible();
		await expect(stacks.getByRole("link", { name: /tracker/ })).toBeVisible();
	});
});

test("phone shows the bottom dock and no menu bar", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(!isMobile, "phone project only");
	await firstRunSetup(page, server);
	await expect(phoneDock(page)).toBeVisible();
	await expect(page.locator(".wm-menubar")).toHaveCount(0);
	await expect(page.locator(".wm-dock")).toHaveCount(0);
});

test("desktop shows the menu bar and the Dock and no phone dock", async ({
	page,
	server,
	isMobile,
}) => {
	test.skip(Boolean(isMobile), "desktop project only");
	await firstRunSetup(page, server);
	await expect(page.locator(".wm-menubar")).toBeVisible();
	await expect(page.locator(".wm-dock")).toBeVisible();
	await expect(phoneDock(page)).toHaveCount(0);
});

// The mock host cannot cut a move, so the two answers about a machine that both boxes define are given to the real app here.
test("a machine on two boxes: the buttons stand in the order of the text, on a phone too", async ({
	page,
	server,
	isMobile,
}) => {
	const item = {
		id: "machine-move:11111111-2222-4333-8444-555555555555",
		level: "error",
		title: "mv-1 is defined on box 1 and box 2",
		detail: "It runs on box 2.",
		href: "/machines",
		action: "settle-move",
	};
	const choice = (box: string, n: number) => ({
		id: `keep:${box}`,
		label: `Keep the one on box ${n}`,
		will: `mv-1 stays on box ${n}.`,
	});
	const answers: Record<string, unknown> = {
		"attention.list": [item],
		"machines.moveSettlePlan": {
			name: "mv-1",
			facts: [
				"box 1: mv-1 is defined here (stopped).",
				"box 2: mv-1 is defined here (running: it runs here).",
			],
			choices: [choice("local", 1), choice("box-0000000a", 2)],
			warning: null,
			refused: null,
			away: [],
			seen: "0123456789abcdef",
		},
	};
	await page.route(
		/\/trpc\/[^?]*(attention\.list|moveSettlePlan)/,
		async (route) => {
			const response = await route.fetch();
			const names = new URL(route.request().url()).pathname
				.split("/trpc/")[1]
				?.split(",") as string[];
			const body = (await response.json()) as unknown[];
			for (const [i, name] of names.entries())
				if (name in answers) body[i] = { result: { data: answers[name] } };
			await route.fulfill({ response, status: 200, json: body });
		},
	);
	// the live list would put the host's own, empty one over the answer above
	await page.routeWebSocket(/\/trpc$/, (ws) => {
		const host = ws.connectToServer();
		ws.onMessage((message) => {
			if (!String(message).includes("attention.watch")) host.send(message);
		});
	});
	await firstRunSetup(page, server);
	await gotoApp(page, "/home");
	await appFrame(page, "home")
		.getByRole("button", { name: "Settle this move…" })
		.click();
	const dialog = page.getByRole("dialog");
	// the sheet glides in, and the two places are read one after the other
	await expect(
		dialog.getByRole("button", { name: "Keep the one on box 2" }),
	).toBeVisible();
	await dialog.evaluate((el) =>
		Promise.all(
			el.getAnimations({ subtree: true }).map((running) => running.finished),
		),
	);
	const one = await dialog
		.getByRole("button", { name: "Keep the one on box 1" })
		.boundingBox();
	const two = await dialog
		.getByRole("button", { name: "Keep the one on box 2" })
		.boundingBox();
	if (!one || !two) throw new Error("a button is not drawn");
	if (isMobile) expect(one.y).toBeLessThan(two.y);
	else expect(one.x).toBeLessThan(two.x);
});

test("home shows Reconnecting, dims its tiles and makes them unclickable when the live socket drops, then recovers", async ({
	page,
	server,
}) => {
	const sockets: WebSocketRoute[] = [];
	await page.routeWebSocket(/\/trpc$/, (ws) => {
		sockets.push(ws);
		ws.connectToServer();
	});
	await firstRunSetup(page, server);
	// Wait for the live snapshot: the history query alone also shows 23 %, and a drop before it is "Connecting".
	const live = page.getByRole("heading", { name: "All systems operational" });
	await expect(live).toBeVisible();
	await expect(page.getByRole("link", { name: "Open CPU" })).toBeVisible();

	// tRPC waits about a second before it reconnects, a window too short to catch reliably with polling. So the
	// page records the state as it changes, and the test waits for that record.
	await page.evaluate(() => {
		const w = window as unknown as {
			sawReconnecting: boolean;
			sawDim: boolean;
		};
		w.sawReconnecting = false;
		w.sawDim = false;
		new MutationObserver(() => {
			if (
				document.querySelector(".hm-b1")?.textContent?.includes("Reconnecting")
			)
				w.sawReconnecting = true;
			if (
				document.querySelector(".hm-grid.is-dim") &&
				!document.querySelector('.hm-tile a[aria-label="Open CPU"]')
			)
				w.sawDim = true;
		}).observe(document.body, {
			subtree: true,
			childList: true,
			characterData: true,
			attributes: true,
		});
	});
	sockets.at(-1)?.close();

	await page.waitForFunction(
		() => (window as unknown as { sawReconnecting: boolean }).sawReconnecting,
	);
	expect(
		await page.evaluate(
			() => (window as unknown as { sawDim: boolean }).sawDim,
		),
	).toBe(true);
	await expect(live).toBeVisible();
	await expect(page.getByRole("region", { name: "CPU" })).toContainText("23");
	await expect(page.getByRole("link", { name: "Open CPU" })).toBeVisible();
	expect(sockets.length).toBeGreaterThan(1);
});
