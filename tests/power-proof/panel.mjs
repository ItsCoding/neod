// The owner at the page: a real Chromium on the runner that opens the guest's panel, by its https name (through the forwarded port) or by the plain
// address behind an ssh tunnel. What it clicks is what e2e/tests/power-logs.spec.ts clicks on the mock host.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { IMAGES, OWNER_PASSWORD, PAGE_PORT, PANEL } from "./vm.mjs";

/** neod takes a session from these origins only: `localhost` at its own port. */
const PLAIN = "http://localhost:8080";

export class Panel {
	password = OWNER_PASSWORD;

	/** `plain`: by the plain address, not by the https name. */
	static async open(vm, group, { plain = false } = {}) {
		const panel = new Panel();
		panel.vm = vm;
		panel.at = plain ? PLAIN : `https://${PANEL}`;
		if (plain) panel.tunnel();
		panel.browser = await chromium.launch({
			args: [
				"--ignore-certificate-errors",
				`--host-resolver-rules=MAP ${PANEL}:443 127.0.0.1:${PAGE_PORT}`,
			],
		});
		const context = await panel.browser.newContext({
			ignoreHTTPSErrors: true,
			viewport: { width: 1280, height: 900 },
		});
		panel.page = await context.newPage();
		group.panels.push(panel);
		await panel.signIn();
		return panel;
	}

	/** The way to the plain address. It ends when the guest goes: called again after a start. */
	tunnel() {
		this.ssh?.kill();
		this.ssh = spawn(
			"ssh",
			[
				...["-N", "-i", join(IMAGES, "ssh_key"), "-p", String(this.vm.port)],
				...["-o", "StrictHostKeyChecking=no", "-o", "BatchMode=yes"],
				...["-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"],
				...["-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=5"],
				...["-L", "127.0.0.1:8080:127.0.0.1:8080"],
				"user@127.0.0.1",
			],
			{ stdio: "ignore" },
		);
	}

	async signIn() {
		const { page } = this;
		for (let tries = 0; ; tries++) {
			const there = await page
				.goto(`${this.at}/login`)
				.then(() => true)
				.catch(() => false);
			if (there) break;
			if (tries === 30) throw new Error(`${this.at} does not open`);
			await page.waitForTimeout(1000);
		}
		await page.getByLabel("Password", { exact: true }).fill(this.password);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		const command = page.getByText(/neo device approve \S+/).first();
		await command.waitFor({ timeout: 30_000 });
		const code = /neo device approve (\S+)/.exec(
			await command.textContent(),
		)[1];
		assert.match(code, /^[A-Za-z0-9-]+$/);
		this.vm.ssh(`sudo neo device approve ${code}`);
		await page.waitForURL((url) => url.pathname !== "/login", {
			timeout: 60_000,
		});
	}

	get settings() {
		return this.page.locator('[data-app-frame="settings"]').first();
	}

	async power() {
		await this.page.goto(`${this.at}/settings/power`);
		await this.here();
	}
	/** Power & services is on the screen, with nothing over it, and has its facts: neod answers this browser. */
	async here(limitS = 60) {
		const timeout = limitS * 1000;
		// the page itself is still there under the cover
		await this.page
			.locator(".pw-cover")
			.waitFor({ state: "detached", timeout });
		await this.settings.getByText("Running for").waitFor({ timeout });
	}

	/** Opens "Restart X?" or "Shut down X?" and waits until it knows what that would stop. */
	async ask(action = "Restart") {
		await this.settings
			.getByRole("button", { name: `${action}…`, exact: true })
			.click();
		const dialog = this.page.getByRole("dialog", {
			name: new RegExp(`^${action} .+\\?$`),
		});
		await dialog.getByText("What stops").waitFor({ timeout: 60_000 });
		return dialog;
	}

	/** Ticks, types the name, presses the button and gives the password; what the password prompt said. */
	async order(dialog, action = "Restart") {
		for (const tick of await dialog.getByRole("checkbox").all())
			await tick.check();
		const title = await dialog.locator("h2").first().textContent();
		const name = title.slice(action.length + 1, -1);
		await dialog.getByLabel(`Type ${name} to confirm`).fill(name);
		await dialog.getByRole("button", { name: action, exact: true }).click();
		const prompt = this.page.getByRole("dialog", { name: "Confirm it's you" });
		await prompt.waitFor({ timeout: 20_000 });
		const said = await prompt.innerText();
		await prompt.getByLabel("Password").fill(this.password);
		await prompt.getByRole("button", { name: "Confirm" }).click();
		await prompt.waitFor({ state: "detached", timeout: 30_000 });
		return { name, said };
	}

	cover(limitS = 300) {
		const cover = this.page.locator(".pw-cover");
		return cover.waitFor({ timeout: limitS * 1000 }).then(() => cover);
	}

	/** The unlock page of an encrypted server, which has to come by itself; types the password there. */
	async unlock(password, limitS = 400) {
		const field = this.page.locator("input#pw");
		await field.waitFor({ timeout: limitS * 1000 });
		await field.fill(password);
		await this.page.locator("button#go").click();
	}
	/** The unlock page opens neod by itself once it is back, at its first page. */
	async opened(limitS = 300) {
		const timeout = limitS * 1000;
		await this.page.locator("input#pw").waitFor({ state: "detached", timeout });
		await this.page
			.getByRole("button", { name: "Account menu" })
			.waitFor({ timeout });
		await this.power();
	}

	async picture(file) {
		await this.page
			?.screenshot({ path: file, timeout: 10_000 })
			.catch(() => {});
	}

	async close() {
		this.ssh?.kill();
		await this.browser?.close();
	}
}

/** Until `look` is true, without holding the browser up. */
export async function eventually(what, look, limitS = 60, everyMs = 500) {
	const end = Date.now() + limitS * 1000;
	while (!(await look())) {
		if (Date.now() > end) throw new Error(`not within ${limitS} s: ${what}`);
		await new Promise((done) => setTimeout(done, everyMs));
	}
}
