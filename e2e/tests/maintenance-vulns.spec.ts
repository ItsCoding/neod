import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The mock host's Debian VM (packages/host/src/mock/vm-seed.ts). The scanner is a stand-in script (e2e/support/fake-trivy.sh)
// that reports one critical finding with a fix in libssl3t64, which is also what the mock VM has waiting.
const VM = "dev-debian-01";
const VM_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01";
const CVE = "CVE-2026-1111";

const scratch = mkdtempSync(join(tmpdir(), "neo-e2e-trivy-"));

test.use({
	serverEnv: {
		NEO_FEATURES: "home,settings,updates,machines,terminal,terminal.vms",
		NEO_MOCK_VM_STEP_MS: "150",
		NEO_TRIVY_BIN: fileURLToPath(
			new URL("../support/fake-trivy.sh", import.meta.url),
		),
		NEO_TRIVY_CACHE: join(scratch, "cache"),
		NEO_TMP: join(scratch, "tmp"),
	},
});

test("scan a VM, read the finding and where its fix is, ignore it and bring it back", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);

	// the VM has terminal access and has been looked into: its package list is what the scan reads
	const db = new DatabaseSync(server.dbPath);
	db.prepare(
		"INSERT INTO vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) VALUES (?, ?, 'neo', 22, ?, ?)",
	).run(VM_UUID, VM, Date.now(), `neo-vm-${VM_UUID}`);
	db.close();
	await gotoApp(page, "/maintenance");
	await page.getByRole("button", { name: "Check all" }).click();
	await expect(page.getByTestId(`mx-row-vm:${VM_UUID}`)).toContainText(
		/3 updates/,
		{ timeout: 30_000 },
	);

	// the Vulnerabilities section: scan now, then the finding appears
	await gotoApp(page, "/maintenance/vulnerabilities");
	await page.getByRole("button", { name: "Scan now" }).first().click();
	// the scan's log is under the scan line (in a sheet from the "Log" button on a phone) and stays until hidden
	const phone = (page.viewportSize()?.width ?? 1440) < 700;
	if (phone)
		await page.getByRole("button", { name: "Log", exact: true }).click();
	await expect(page.getByRole("log", { name: "Scanning log" })).toContainText(
		/Trivy 0\.76\.2, database from/,
		{ timeout: 30_000 },
	);
	if (phone) await page.keyboard.press("Escape");
	const finding = page.getByTestId(`mx-finding-${CVE}`);
	await expect(finding).toBeVisible({ timeout: 30_000 });
	await expect(finding).toContainText(VM);
	await expect(page.getByTestId("mx-scanline")).toContainText(/Last scan/, {
		timeout: 30_000,
	});

	// the finding: what it is, where the fix is (the update that waits in the VM), where to read more
	await finding
		.getByRole("button", { name: new RegExp(`Open ${CVE}`) })
		.click();
	const detail = page.getByTestId("mx-cve-detail");
	await expect(detail).toContainText("openssl: heap overflow");
	await expect(detail).toContainText("Critical 9.8");
	await expect(detail).toContainText(
		"The waiting update installs 3.5.1-1+deb13u1",
	);
	const source = detail.getByRole("link", {
		name: "avd.aquasec.com/nvd/cve-2026-1111",
	});
	await expect(source).toHaveAttribute("target", "_blank");
	await expect(source).toHaveAttribute("rel", "noopener noreferrer");
	await detail.getByRole("button", { name: "Install updates…" }).click();
	const install = page.getByRole("dialog", {
		name: new RegExp(`Install 3 updates in ${VM}`),
	});
	await expect(install).toBeVisible();
	await install.getByRole("button", { name: "Cancel" }).click();
	await expect(install).toHaveCount(0);
	// the finding is beside the list in the window, a screen pushed on the list on the phone
	if (phone)
		await page.getByRole("button", { name: "Back to Maintenance" }).click();
	else
		await appFrame(page, "maintenance")
			.getByRole("complementary", { name: CVE })
			.getByRole("button", { name: "Close" })
			.click();
	await expect(detail).toHaveCount(0);

	// ignore it with a note: it leaves the list; Show ignored brings it back, and Restore ends the ignoring
	await finding.getByRole("button", { name: "Ignore", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Ignore finding" });
	await dialog.getByLabel(/Note/).fill("only reachable from the host");
	await dialog.getByRole("button", { name: "Ignore", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	await expect(finding).toHaveCount(0);
	await page.getByRole("button", { name: "Show ignored" }).click();
	await expect(finding).toBeVisible();
	await expect(finding).toHaveClass(/is-ign/);
	await finding.getByRole("button", { name: "Restore" }).click();
	await expect(finding).not.toHaveClass(/is-ign/);
	await expect(
		finding.getByRole("button", { name: "Ignore", exact: true }),
	).toBeVisible();
});

test("Vulnerabilities is one of the Maintenance sections and its URL is /maintenance/vulnerabilities", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/maintenance/vulnerabilities");
	await expect(
		appFrame(page, "maintenance")
			.getByRole("navigation", { name: "Maintenance sections" })
			.getByRole("link", { name: /^Vulnerabilities/ }),
	).toBeVisible();
	await expect(page).toHaveURL(/\/maintenance\/vulnerabilities$/);
	// nothing has been scanned yet, or the first scan is already under way
	await expect(
		page.getByRole("button", { name: "Scan now" }).first(),
	).toBeVisible();
});

// The finding in the native shell: beside the list in a window, a screen pushed on the list on a phone. The desktop case runs in
// the desktop project and the case whose title says "on the phone" in the phone project.
test.describe("findings in the native shell", () => {
	test.beforeEach(({ isMobile }, testInfo) => {
		const phone = testInfo.title.includes("on the phone");
		test.skip(Boolean(isMobile) !== phone, "runs in the other project");
	});

	/** The VM has terminal access and has been looked into, then one scan: the finding is in the list. */
	async function scanned(page: Page, server: { dbPath: string }) {
		const db = new DatabaseSync(server.dbPath);
		db.prepare(
			"INSERT INTO vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) VALUES (?, ?, 'neo', 22, ?, ?)",
		).run(VM_UUID, VM, Date.now(), `neo-vm-${VM_UUID}`);
		db.close();
		await page.goto("/maintenance");
		await page.getByRole("button", { name: "Check all" }).click();
		await expect(page.getByTestId(`mx-row-vm:${VM_UUID}`)).toContainText(
			/3 updates/,
			{ timeout: 30_000 },
		);
		await page.goto("/maintenance/vulnerabilities");
		await page.getByRole("button", { name: "Scan now" }).first().click();
		await expect(page.getByTestId(`mx-finding-${CVE}`)).toBeVisible({
			timeout: 60_000,
		});
	}

	test("a finding opens beside the list and its address is the selection", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await scanned(page, server);
		await gotoApp(page, "/maintenance/vulnerabilities");
		const frame = appFrame(page, "maintenance");
		await frame
			.getByTestId(`mx-finding-${CVE}`)
			.getByRole("button", { name: new RegExp(`Open ${CVE}`) })
			.click();
		const pane = frame.getByRole("complementary", { name: CVE });
		await expect(pane).toContainText("openssl: heap overflow");
		// the list is still there beside it; Close clears the selection
		await expect(frame.getByTestId(`mx-finding-${CVE}`)).toBeVisible();
		await pane.getByRole("button", { name: "Close" }).click();
		await expect(pane).toHaveCount(0);

		// a deep link to the finding opens it
		await gotoApp(
			page,
			`/maintenance/vulnerabilities/${CVE}?kind=vm&ref=${VM_UUID}`,
		);
		await expect(
			appFrame(page, "maintenance").getByRole("complementary", { name: CVE }),
		).toContainText("openssl: heap overflow");
	});

	test("a finding on the phone is a screen pushed on the list; the navigation bar goes back", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await scanned(page, server);
		await gotoApp(page, "/maintenance/vulnerabilities");
		const frame = appFrame(page, "maintenance");
		await frame
			.getByTestId(`mx-finding-${CVE}`)
			.getByRole("button", { name: new RegExp(`Open ${CVE}`) })
			.click();
		await expect(frame.getByTestId("mx-cve-detail")).toContainText(
			"openssl: heap overflow",
		);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.getByRole("button", { name: "Back to Maintenance" }).click();
		await expect(frame.getByTestId(`mx-finding-${CVE}`)).toBeVisible();
	});
});
