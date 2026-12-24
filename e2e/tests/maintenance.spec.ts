import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, phoneDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The mock host's Debian VM (packages/host/src/mock/vm-seed.ts). On the mock host the VM is a pretend one
// (packages/host/src/mock/vm-apt.ts): nothing here runs sudo or apt on this machine.
const VM = "dev-debian-01";
const VM_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01";
const SUDO_PASSWORD = "vm-sudo-secret";

test.use({
	serverEnv: {
		NEO_FEATURES: "home,settings,updates,machines,terminal,terminal.vms",
		NEO_MOCK_VM_SUDO_PASSWORD: SUDO_PASSWORD,
		NEO_MOCK_VM_STEP_MS: "150",
	},
});

/** Opens Maintenance in the shell of the project's device; a target is a screen of the app (a window's, the phone's pushed one). */
async function openMaintenance(page: Page) {
	await gotoApp(page, "/maintenance");
	return appFrame(page, "maintenance");
}

test("Check all finds the host's packages; install them with the acknowledgement, see the reboot that waits and the run in the history", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const detail = await openMaintenance(page);

	// the mock host runs a check for a moment and finds three packages, two of them from the security archive
	await page.getByRole("button", { name: "Check all" }).click();
	const host = detail.getByTestId("mx-row-host:host");
	// each row says Checking… until its own result is in, and neo itself is not part of a check
	await expect(host).toContainText("Checking…");
	await expect(detail.getByTestId("mx-row-neo:neo")).not.toContainText(
		"Checking…",
	);
	await expect(host).toContainText(/3 updates/, { timeout: 30_000 });
	await expect(host).not.toContainText("Checking…");
	await host.click();
	await expect(detail.getByText("libssl3t64")).toBeVisible();
	await expect(detail.getByText("openssh-server")).toBeVisible();
	await expect(detail.getByText("Restarts services")).toBeVisible();
	// the one package `upgrade` keeps back here is a security kernel: it has its own sentence and is not also "held back"
	await expect(
		detail.getByText(
			"A security kernel waits (linux-image-amd64). Auto-update installs a security kernel only when the host is set to update by itself and may reboot; otherwise sudo apt upgrade installs it, and it runs after the next reboot.",
		),
	).toBeVisible();
	await expect(detail.getByText(/held back/)).toHaveCount(0);

	// installing needs the extra acknowledgement for the SSH server
	await detail.getByRole("button", { name: "Install 3 updates" }).click();
	const dialog = page.getByRole("dialog", { name: "Install 3 updates" });
	const install = dialog.getByRole("button", { name: "Install", exact: true });
	await expect(install).toBeDisabled();
	await dialog.getByRole("checkbox").check();
	await install.click();
	await expect(dialog).toHaveCount(0);

	// the run, then the reboot the upgrade leaves behind
	await expect(detail.getByText("A reboot is waiting")).toBeVisible({
		timeout: 30_000,
	});
	await detail.getByRole("button", { name: "Reboot…" }).click();
	const reboot = page.getByRole("dialog", { name: "Reboot the host?" });
	const go = reboot.getByRole("button", { name: "Reboot now" });
	await expect(go).toBeDisabled();
	await reboot.getByLabel("Type reboot to confirm").fill("reboot");
	await expect(go).toBeEnabled();
	await reboot.getByRole("button", { name: "Cancel" }).click();
	await expect(reboot).toHaveCount(0);

	// the recent runs list the installation, each with a log
	await expect(detail.getByText("Install updates").first()).toBeVisible();
});

test("a VM that has terminal access: its packages, sudo asks for a password, the install runs with a live log", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);

	// not enrolled: the row says what is missing and where to fix it
	let detail = await openMaintenance(page);
	const row = detail.getByTestId(`mx-row-vm:${VM_UUID}`);
	await expect(row).toBeVisible();
	await row.click();
	await expect(detail).toContainText(/Not covered/);
	await expect(
		detail.getByRole("link", { name: "Enroll for terminal access" }),
	).toBeVisible();

	// the enrolment itself needs a real ssh login; the spec records what it would have stored
	const db = new DatabaseSync(server.dbPath);
	db.prepare(
		"INSERT INTO vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) VALUES (?, ?, 'neo', 22, ?, ?)",
	).run(VM_UUID, VM, Date.now(), `neo-vm-${VM_UUID}`);
	db.close();

	detail = await openMaintenance(page);
	await page.getByRole("button", { name: "Check all" }).click();
	await expect(detail.getByTestId(`mx-row-vm:${VM_UUID}`)).toContainText(
		/3 updates/,
		{ timeout: 30_000 },
	);
	await detail.getByTestId(`mx-row-vm:${VM_UUID}`).click();
	await expect(detail.getByText("openssh-server")).toBeVisible();
	await expect(detail.getByText(/package lists are/)).toBeVisible();

	// sudo wants a password: none, a wrong one, then the right one
	await detail.getByRole("button", { name: "Install 3 updates" }).click();
	const dialog = page.getByRole("dialog", {
		name: new RegExp(`Install 3 updates in ${VM}`),
	});
	await dialog.getByRole("button", { name: "Install", exact: true }).click();
	await expect(dialog.getByText(/sudo needs a password/)).toBeVisible({
		timeout: 20_000,
	});
	const field = dialog.getByLabel(/sudo password/);
	await expect(field).toBeFocused();
	await field.fill("not-the-password");
	await dialog.getByRole("button", { name: "Install", exact: true }).click();
	await expect(dialog.getByText("sudo refused the password")).toBeVisible({
		timeout: 20_000,
	});
	await expect(field).toHaveValue("");
	await field.fill(SUDO_PASSWORD);
	await dialog.getByRole("button", { name: "Install", exact: true }).click();
	await expect(dialog).toHaveCount(0, { timeout: 20_000 });

	// the run goes on on the target's screen with its live log, and the machine waits for a reboot afterwards
	const log = detail.getByRole("log", { name: /Installing updates in/ });
	await expect(log).toContainText("Setting up openssh-server", {
		timeout: 30_000,
	});
	await expect(detail.getByText(`A reboot is waiting in ${VM}`)).toBeVisible({
		timeout: 30_000,
	});
	// the password is nowhere on the page
	await expect(page.locator("body")).not.toContainText(SUDO_PASSWORD);
});

test("the neod row points to Settings for the self-update", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const frame = await openMaintenance(page);
	await frame.getByTestId("mx-row-neo:neo").click();
	await frame.getByRole("link", { name: /Open Settings/ }).click();
	await expect(page).toHaveURL(/\/settings\/updates$/);
});

// The same host in the native shell: a window on a desktop, the app full screen on a phone. The desktop cases run in the desktop
// project and the cases whose title says "on the phone" in the phone project.
test.describe("Maintenance in the native shell", () => {
	test.beforeEach(({ isMobile }, testInfo) => {
		const phone = testInfo.title.includes("on the phone");
		test.skip(Boolean(isMobile) !== phone, "runs in the other project");
	});

	test("the sidebar lists the targets and a target is a hero screen with its actions", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/maintenance");
		const frame = appFrame(page, "maintenance");
		const win = page.locator("section.wm-win").filter({ has: frame });

		// Check all is the window's action; the sidebar has the sections, then the targets
		await win.getByRole("button", { name: "Check all" }).click();
		const host = frame.getByTestId("mx-row-host:host");
		await expect(host).toContainText(/3 updates/, { timeout: 30_000 });
		const sidebar = frame.getByRole("navigation", {
			name: "Maintenance sections",
		});
		await expect(
			sidebar.getByRole("link", { name: /^Overview/ }),
		).toBeVisible();
		await expect(sidebar.getByText("Targets")).toBeVisible();
		// neo itself is the last target (it is named by its version)
		await expect(
			sidebar.locator('a[href="/maintenance/targets/neo%3Aneo"]'),
		).toBeVisible();

		// the row opens the target's screen in the same window: hero, facts, the actions of a host, the packages
		await host.click();
		const hero = frame.locator("section.hero");
		await expect(hero).toBeVisible();
		await expect(hero.getByText("Security", { exact: true })).toBeVisible();
		await expect(
			hero.getByRole("link", { name: "Open terminal" }),
		).toBeVisible();
		await expect(frame.getByText("libssl3t64")).toBeVisible();
		await expect(
			page.locator("section.wm-win").filter({ has: frame }),
		).toHaveCount(1);

		// installing asks for the acknowledgement of the SSH server, as it always did; Cancel leaves it as it was
		await hero.getByRole("button", { name: "Install 3 updates" }).click();
		const dialog = page.getByRole("dialog", { name: "Install 3 updates" });
		await expect(
			dialog.getByRole("button", { name: "Install", exact: true }),
		).toBeDisabled();
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(dialog).toHaveCount(0);

		// the hero's back link goes up to the Overview; the neo row keeps its link to Settings
		await hero.getByRole("link", { name: "Overview" }).click();
		await frame.getByTestId("mx-row-neo:neo").click();
		await expect(
			frame.getByRole("link", { name: /Open Settings/ }),
		).toBeVisible();
	});

	test("Maintenance on the phone: a target is pushed on the Overview and the navigation bar goes back", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/maintenance");
		const frame = appFrame(page, "maintenance");
		await expect(
			frame.getByRole("heading", { name: "Maintenance", level: 1 }),
		).toBeVisible();
		await expect(phoneDock(page)).toBeVisible();
		await page.getByRole("button", { name: "Check all" }).click();
		const host = frame.getByTestId("mx-row-host:host");
		await expect(host).toContainText(/3 updates/, { timeout: 30_000 });
		await host.click();
		await expect(frame.locator("section.hero")).toBeVisible();
		// a screen, not a sheet
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(
			frame.getByRole("button", { name: "Install 3 updates" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Back to Maintenance" }).click();
		await expect(frame.getByTestId("mx-row-host:host")).toBeVisible();
	});
});

// The mock host's registry has a newer jellyfin/jellyfin:10.10.3 (the dummy's one image update). Updating it from Maintenance must
// take the row, the count, the Dock badge's number and the attention list along without a reload: they are read again when the
// update job ends, and the server has refreshed its stored check of the image by then.
test.describe("an updated image", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: `${DOCKER_ONLY},updates`,
			NEO_MOCK_VM_STEP_MS: "150",
		},
	});

	test("leaves the Maintenance overview and its count when the update ends, without a reload", async ({
		page,
		server,
		isMobile,
	}) => {
		await firstRunSetup(page, server);
		const detail = await openMaintenance(page);
		await page.getByRole("button", { name: "Check all" }).click();
		const row = detail.getByTestId("mx-row-image:jellyfin/jellyfin:10.10.3");
		await expect(row).toBeVisible({ timeout: 30_000 });
		await expect(row).toContainText("A newer image is at the registry");

		// the queries the verdict is made of are asked for again once the update ends (maintenance.status is only the classic page's)
		const asked = new Set<string>();
		// (the Dock's badge is on the desktop only)
		const verdict = [
			"maintenance.overview",
			"attention.list",
			...(isMobile ? [] : ["maintenance.badge"]),
		];
		await row.click();
		await detail.getByRole("button", { name: "Update image…" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toBeVisible();
		page.on("request", (r) => {
			if (r.method() === "POST") return;
			for (const name of verdict) if (r.url().includes(name)) asked.add(name);
		});
		await dialog.getByRole("button", { name: /Update and redeploy/ }).click();
		await expect
			.poll(() => verdict.filter((name) => !asked.has(name)), {
				timeout: 30_000,
			})
			.toEqual([]);

		// the image is no row any more, and nothing was reloaded
		await expect(row).toHaveCount(0, { timeout: 15_000 });
		await expect(
			detail.getByText("A newer image is at the registry"),
		).toHaveCount(0);
	});
});
