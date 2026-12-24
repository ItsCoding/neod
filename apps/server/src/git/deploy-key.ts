import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitDraftId, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackGit } from "../db/schema.js";
import { fingerprintOf, generateEd25519 } from "../secrets/sshkey.js";
import type { SecretStore } from "../secrets/store.js";

const DAY_MS = 86_400_000;

export interface PublicKeyView {
	publicKey: string;
	fingerprint: string;
}

/** What a key file is for: the key of a stack, or the wizard's draft key. */
export type KeyOwner =
	{ kind: "stack"; stackId: string } | { kind: "draft"; draftId: string };

const privateName = (o: KeyOwner): string =>
	o.kind === "stack"
		? `stack/${o.stackId}/deploy-key`
		: `draft/${GitDraftId.parse(o.draftId)}/deploy-key`;
const draftPublicName = (draftId: string): string =>
	`draft/${GitDraftId.parse(draftId)}/deploy-key.pub`;

/** The fingerprint of an OpenSSH public key line (`ssh-ed25519 AAAA... comment`). */
function fingerprintOfLine(publicKey: string): string {
	const blob = publicKey.split(" ")[1] ?? "";
	return fingerprintOf(Buffer.from(blob, "base64"));
}

/**
 * Deploy keys (D15). The private part is sealed (`stack/<id>/deploy-key`, a wizard draft under `draft/<id>/deploy-key`),
 * only the public part and its fingerprint are shown. A key file exists only inside `withKeyFile`: mode 0600 in a
 * private 0700 folder that is removed in `finally`. The key never appears in argv, the environment or a log line.
 */
export class DeployKeys {
	constructor(
		private readonly db: Db,
		private readonly secrets: SecretStore,
		private readonly clock: () => number,
		private readonly tmpDir: () => string = tmpdir,
	) {}

	/** The public key of a stack; made on the first call. The stack's `stack_git` row must exist. */
	forStack(stackId: string, comment: string): PublicKeyView {
		const row = this.db
			.select()
			.from(stackGit)
			.where(eq(stackGit.stackId, stackId))
			.get();
		if (!row) throw new NeoError("NOT_FOUND", "this stack has no git source");
		if (
			row.deployKeyPublic &&
			row.deployKeyFp &&
			this.hasPrivate({ kind: "stack", stackId })
		)
			return { publicKey: row.deployKeyPublic, fingerprint: row.deployKeyFp };
		const key = generateEd25519(comment);
		this.secrets.put(privateName({ kind: "stack", stackId }), key.privateKey);
		this.db
			.update(stackGit)
			.set({ deployKeyPublic: key.publicKey, deployKeyFp: key.fingerprint })
			.where(eq(stackGit.stackId, stackId))
			.run();
		return { publicKey: key.publicKey, fingerprint: key.fingerprint };
	}

	/** The public key of a stack, or null when it has none yet (no key is made). */
	publicOf(stackId: string): PublicKeyView | null {
		const row = this.db
			.select()
			.from(stackGit)
			.where(eq(stackGit.stackId, stackId))
			.get();
		return row?.deployKeyPublic && row.deployKeyFp
			? { publicKey: row.deployKeyPublic, fingerprint: row.deployKeyFp }
			: null;
	}

	hasPrivate(owner: KeyOwner): boolean {
		return this.secrets.has(privateName(owner));
	}

	/** A key for a stack that does not exist yet. Without an id a new draft is made; with one, that draft is shown again. */
	draft(draftId?: string): PublicKeyView & { draftId: string } {
		if (draftId !== undefined) {
			const id = GitDraftId.parse(draftId);
			const publicKey = this.keepDraft(id);
			if (publicKey)
				return {
					draftId: id,
					publicKey,
					fingerprint: fingerprintOfLine(publicKey),
				};
		}
		this.sweepDrafts();
		const id = draftId ?? randomBytes(16).toString("base64url");
		const key = generateEd25519("neo-deploy-key@neo");
		this.secrets.put(
			privateName({ kind: "draft", draftId: id }),
			key.privateKey,
		);
		this.secrets.put(draftPublicName(id), key.publicKey);
		return {
			draftId: id,
			publicKey: key.publicKey,
			fingerprint: key.fingerprint,
		};
	}

	/**
	 * A setup that shows or holds this draft is still open: its day counts from now. Returns the public part, or null when
	 * there is no such draft. It never makes a key: one made unseen would be one the owner never added to the repository.
	 */
	keepDraft(draftId: string): string | null {
		const id = GitDraftId.parse(draftId);
		const name = privateName({ kind: "draft", draftId: id });
		const priv = this.secrets.get(name);
		const pub = this.secrets.get(draftPublicName(id));
		if (!priv || !pub) return null;
		this.secrets.put(name, priv.reveal());
		this.secrets.put(draftPublicName(id), pub.reveal());
		return pub.reveal();
	}

	/** The newest draft key that has not been used yet, for an access test that names none. Create never takes it. */
	newestDraftId(): string | null {
		const found = this.secrets
			.list("draft/")
			.filter((s) => s.name.endsWith("/deploy-key.pub"))
			.at(-1);
		return found ? (found.name.split("/")[1] ?? null) : null;
	}

	/** A draft key becomes the key of a new stack. Returns false when there is no such draft. */
	adoptDraft(draftId: string, stackId: string): boolean {
		const id = GitDraftId.parse(draftId);
		const priv = this.secrets.get(privateName({ kind: "draft", draftId: id }));
		const pub = this.secrets.get(draftPublicName(id));
		if (!priv || !pub) return false;
		this.secrets.put(privateName({ kind: "stack", stackId }), priv.reveal());
		this.db
			.update(stackGit)
			.set({
				deployKeyPublic: pub.reveal(),
				deployKeyFp: fingerprintOfLine(pub.reveal()),
			})
			.where(eq(stackGit.stackId, stackId))
			.run();
		this.secrets.delete(privateName({ kind: "draft", draftId: id }));
		this.secrets.delete(draftPublicName(id));
		return true;
	}

	/** The draft of a setup that was given up goes, private key included. No such draft: nothing to do. */
	dropDraft(draftId: string): void {
		const id = GitDraftId.parse(draftId);
		this.secrets.delete(privateName({ kind: "draft", draftId: id }));
		this.secrets.delete(draftPublicName(id));
	}

	/** Drafts that no setup has shown or kept for a day are deleted. */
	sweepDrafts(): void {
		const cutoff = this.clock() - DAY_MS;
		for (const s of this.secrets.list("draft/"))
			if (s.updatedAt < cutoff) this.secrets.delete(s.name);
	}

	/**
	 * Runs `fn` with the private key in a file (0600, in a private folder of its own). The folder is removed in
	 * `finally`, whatever `fn` does.
	 */
	async withKeyFile<T>(
		owner: KeyOwner,
		fn: (keyFile: string) => Promise<T>,
	): Promise<T> {
		const key = this.secrets.get(privateName(owner));
		if (!key)
			throw new NeoError(
				"NOT_FOUND",
				"There is no deploy key yet; make one and add its public part to the repository",
			);
		const base = this.tmpDir();
		mkdirSync(base, { recursive: true, mode: 0o700 });
		const dir = mkdtempSync(join(base, "neo-key-"));
		try {
			const file = join(dir, "id");
			writeFileSync(file, key.reveal(), { mode: 0o600 });
			return await fn(file);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
