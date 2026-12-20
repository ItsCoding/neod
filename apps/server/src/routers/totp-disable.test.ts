import { CONFIRM_MESSAGE, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appRouter } from "./index.js";

// totp.disable: where the password path is off (passwordless, or the session's network is Passkey only) it needs the passkey
// confirmation of Auth.disableTotp, and an API token or an Assistant run never gets there (it has no confirmation to give).
// Where the password is allowed the router passes password and code on as before. Auth.disableTotp itself is tested with the
// real passkeys in auth/passkey-signin.test.ts.

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

function caller(
	over: {
		passwordOff: boolean;
		tokenId?: string;
		assistant?: boolean;
	},
	disableTotp = vi.fn(async () => {}),
) {
	const ctx = {
		session: {
			id: "s1",
			ownerId: "owner-1",
			network: "lan",
			...(over.tokenId !== undefined && { tokenId: over.tokenId }),
		},
		...(over.assistant && { assistant: { runId: "r1" } }),
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { apiTokens: { isActive: () => true } },
		deps: {
			db,
			host: {},
			clock: () => 1,
			auth: {
				isActive: () => true,
				anyLive: () => true,
				passkeys: { passwordOffIn: () => over.passwordOff },
				disableTotp,
			},
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
	return { c: appRouter.createCaller(ctx), disableTotp };
}

describe("totp.disable", () => {
	test("where the password is allowed: the password and the code go to Auth.disableTotp as before", async () => {
		const { c, disableTotp } = caller({ passwordOff: false });
		await c.totp.disable({ password: "pw", code: "123456" });
		expect(disableTotp).toHaveBeenCalledWith(
			expect.objectContaining({ id: "s1" }),
			"pw",
			"123456",
			"127.0.0.1",
			true,
		);
	});

	test("where the password is off: no password is needed in the call, Auth.disableTotp asks for the passkey confirmation", async () => {
		const { c, disableTotp } = caller({ passwordOff: true });
		await c.totp.disable({});
		expect(disableTotp).toHaveBeenCalledWith(
			expect.objectContaining({ id: "s1" }),
			undefined,
			undefined,
			"127.0.0.1",
			true,
		);
	});

	test("an API token session and an Assistant run are passed on as not the panel: Auth.disableTotp refuses them itself (auth/passkey-signin.test.ts)", async () => {
		for (const over of [{ tokenId: "t1" }, { assistant: true }]) {
			const { c, disableTotp } = caller({ passwordOff: true, ...over });
			await c.totp.disable({});
			expect(disableTotp).toHaveBeenCalledWith(
				expect.objectContaining({ id: "s1" }),
				undefined,
				undefined,
				"127.0.0.1",
				false,
			);
		}
	});

	test("Auth.disableTotp's refusal of a caller that is not the panel reaches the caller as FORBIDDEN", async () => {
		const { c } = caller(
			{ passwordOff: true, assistant: true },
			vi.fn(async () => {
				throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
			}),
		);
		await expect(c.totp.disable({})).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: CONFIRM_MESSAGE,
		});
	});

	test("a malformed code is still an input error", async () => {
		const { c, disableTotp } = caller({ passwordOff: false });
		await expect(
			c.totp.disable({ password: "pw", code: "12" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(disableTotp).not.toHaveBeenCalled();
	});
});
