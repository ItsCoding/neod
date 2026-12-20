import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createTokenService, type TokenService } from "./service.js";

// The kinds of a token (migration 0053): `mcp` is Claude Code's, `drop-upload` the iPhone Shortcut's.

let db: ReturnType<typeof openDb>;
let tokens: TokenService;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	tokens = createTokenService(db, () => 1_800_000_000_000);
});
afterEach(() => db.$client.close());

describe("token kinds", () => {
	test("a token without a kind is an MCP token", () => {
		const { id } = tokens.create({
			name: "laptop",
			ceiling: "control",
			allowShell: false,
			lifetime: "90d",
		});
		expect(tokens.get(id)?.kind).toBe("mcp");
		expect(tokens.list()[0]?.kind).toBe("mcp");
	});

	test("an upload-only token is stored with the read ceiling and no shell, whatever is asked", () => {
		const { id, token } = tokens.create({
			name: "iPhone",
			ceiling: "always",
			allowShell: true,
			lifetime: "none",
			kind: "drop-upload",
		});
		expect(token).toMatch(/^neo_[a-z2-7]{52}$/);
		expect(tokens.get(id)).toMatchObject({
			kind: "drop-upload",
			ceiling: "read",
			allowShell: false,
			expiresAt: null,
		});
	});

	test("authenticate returns the row with its kind, so each endpoint can check it", () => {
		const mcp = tokens.create({
			name: "claude",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
		});
		const drop = tokens.create({
			name: "phone",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
			kind: "drop-upload",
		});
		expect(tokens.authenticate(mcp.token)?.kind).toBe("mcp");
		expect(tokens.authenticate(drop.token)?.kind).toBe("drop-upload");
	});

	test("list can be told a kind and shows the kind of every token", () => {
		tokens.create({
			name: "a",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
		});
		tokens.create({
			name: "b",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
			kind: "drop-upload",
		});
		expect(
			tokens
				.list()
				.map((t) => [t.name, t.kind])
				.sort(),
		).toEqual([
			["a", "mcp"],
			["b", "drop-upload"],
		]);
		expect(tokens.list("drop-upload").map((t) => t.name)).toEqual(["b"]);
		expect(tokens.list("mcp").map((t) => t.name)).toEqual(["a"]);
	});

	test("the name is unique across kinds among tokens that are not revoked", () => {
		tokens.create({
			name: "same",
			ceiling: "read",
			allowShell: false,
			lifetime: "none",
		});
		expect(() =>
			tokens.create({
				name: "same",
				ceiling: "read",
				allowShell: false,
				lifetime: "none",
				kind: "drop-upload",
			}),
		).toThrow(/exists/);
	});
});
