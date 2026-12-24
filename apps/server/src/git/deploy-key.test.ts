import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { stackGit } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { DeployKeys } from "./deploy-key.js";

let db: Db;
let secrets: SecretStore;
let keys: DeployKeys;
let tmp: string;
let now = 1_800_000_000_000;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), () => now);
	tmp = mkdtempSync(join(tmpdir(), "neo-keys-test-"));
	keys = new DeployKeys(
		db,
		secrets,
		() => now,
		() => tmp,
	);
	db.insert(stackGit)
		.values({ stackId: "s1", hookId: "h".repeat(22) })
		.run();
});
afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

describe("deploy keys", () => {
	test("a stack's key is made once; the public part is stored, the private part is sealed", () => {
		const a = keys.forStack("s1", "neo-app@neo");
		expect(a.publicKey).toMatch(/^ssh-ed25519 AAAA\S+ neo-app@neo$/);
		expect(a.fingerprint).toMatch(/^SHA256:/);
		expect(keys.forStack("s1", "neo-app@neo")).toEqual(a);
		expect(keys.publicOf("s1")).toEqual(a);
		const stored = db.select().from(stackGit).get();
		expect(JSON.stringify(stored)).not.toContain("PRIVATE KEY");
		expect(secrets.has("stack/s1/deploy-key")).toBe(true);
	});

	test("the key file is 0600 in a private folder, exists only inside the call, and is gone after a failure", async () => {
		keys.forStack("s1", "neo-app@neo");
		let seen = "";
		await keys.withKeyFile({ kind: "stack", stackId: "s1" }, async (file) => {
			seen = file;
			expect(statSync(file).mode & 0o777).toBe(0o600);
			expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
			expect(readFileSync(file, "utf8")).toContain("BEGIN OPENSSH PRIVATE KEY");
			expect(file).toMatch(/neo-key-/);
		});
		expect(existsSync(seen)).toBe(false);
		await expect(
			keys.withKeyFile({ kind: "stack", stackId: "s1" }, async (file) => {
				seen = file;
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(existsSync(seen)).toBe(false);
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("a stack without a key says so instead of making one silently", async () => {
		await expect(
			keys.withKeyFile({ kind: "stack", stackId: "s1" }, async () => 1),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a draft key is shown again by its id and becomes the stack's key on create", () => {
		const draft = keys.draft();
		expect(draft.draftId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
		expect(keys.draft(draft.draftId)).toEqual(draft);
		expect(keys.newestDraftId()).toBe(draft.draftId);
		expect(keys.adoptDraft(draft.draftId, "s1")).toBe(true);
		expect(keys.publicOf("s1")).toEqual({
			publicKey: draft.publicKey,
			fingerprint: draft.fingerprint,
		});
		expect(keys.hasPrivate({ kind: "draft", draftId: draft.draftId })).toBe(
			false,
		);
		expect(keys.hasPrivate({ kind: "stack", stackId: "s1" })).toBe(true);
		expect(keys.adoptDraft(draft.draftId, "s1")).toBe(false);
	});

	test("a draft id is validated: it cannot name another secret", () => {
		expect(() => keys.draft("../stack/s1")).toThrow();
		expect(() => keys.adoptDraft("a/b", "s1")).toThrow();
	});

	test("an open setup keeps its key past a day: each sign of life starts the day again", () => {
		const open = keys.draft();
		const left = keys.draft();
		for (let day = 0; day < 3; day++) {
			now += 23 * 3_600_000;
			keys.keepDraft(open.draftId);
			keys.sweepDrafts();
		}
		expect(keys.draft(open.draftId)).toEqual(open);
		expect(secrets.list(`draft/${left.draftId}/`)).toEqual([]);
	});

	test("showing a draft again counts its day from then", () => {
		const open = keys.draft();
		now += 23 * 3_600_000;
		expect(keys.draft(open.draftId)).toEqual(open);
		now += 2 * 3_600_000;
		keys.sweepDrafts();
		expect(keys.hasPrivate({ kind: "draft", draftId: open.draftId })).toBe(
			true,
		);
	});

	test("keeping never makes a key: a draft that is gone stays gone", () => {
		const old = keys.draft();
		now += 25 * 3_600_000;
		keys.sweepDrafts();
		keys.keepDraft(old.draftId);
		keys.keepDraft("never-made-aaaaaaaa");
		expect(secrets.list("draft/")).toEqual([]);
		expect(() => keys.keepDraft("../stack/s1")).toThrow();
	});

	test("drafts older than a day are deleted when the next one is made", () => {
		const old = keys.draft();
		now += 25 * 3_600_000;
		const fresh = keys.draft();
		expect(keys.hasPrivate({ kind: "draft", draftId: old.draftId })).toBe(
			false,
		);
		expect(keys.hasPrivate({ kind: "draft", draftId: fresh.draftId })).toBe(
			true,
		);
	});
});
