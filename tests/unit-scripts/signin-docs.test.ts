import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// What the owner must have read before they rely on the sign-in from outside stays in its pages.

const read = (name: string) =>
	readFileSync(
		fileURLToPath(new URL(`../../docs/${name}`, import.meta.url)),
		"utf8",
	).replace(/\s+/g, " ");

describe("the pages about the sign-in from outside", () => {
	const page = read("app-login-provider.md");

	test("say what a restore does to passkeys, secrets and who has which app", () => {
		for (const part of [
			"your own passkeys for outside do not work until you have looked through them and confirmed",
			"sudo neo app-login provider passkey confirm",
			"a secret you made anew after the backup is the old one again",
		])
			expect(page, part).toContain(part);
		expect(read("app-login.md")).toContain(
			"your own passkeys for outside wait until you confirm them",
		);
		expect(read("backups-disaster-recovery.md")).toContain(
			"passkeys for outside wait until you confirm them",
		);
	});

	test("say what somebody holds who takes over the public service, and what to do then", () => {
		for (const part of [
			"holds the private signing keys and every app secret",
			"can sign anybody in to every app, you included",
			"sudo neo app-login provider rotate-key --now",
			"a new secret for every app",
		])
			expect(page, part).toContain(part);
	});

	test("say that the Cloudflare app hands the decision to Cloudflare's policies", () => {
		for (const part of [
			"decided by your policies at Cloudflare, not by neod",
			"Write none that lets in anybody who signed in this way",
		])
			expect(page, part).toContain(part);
	});

	test("say what the activity log keeps", () => {
		expect(page).toContain("which app, from which address");
	});
});
