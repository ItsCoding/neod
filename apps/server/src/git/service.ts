import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import {
	type AttentionItem,
	type CreateStackInput,
	type GitAccessInput,
	type GitAccessResult,
	type GitDeployKeyInput,
	type GitDeployKeyResult,
	type GitDropDraftKeyInput,
	NeoError,
	type PullNowResult,
	type StackDetail,
	type WebhookSecretResult,
} from "@neo/shared";
import { eq, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackGit, webhookDelivery } from "../db/schema.js";
import type { SecretStore } from "../secrets/store.js";
import { stackHref } from "../stacks/attention.js";
import { acknowledgeable } from "../stacks/risk.js";
import type { StackService } from "../stacks/service.js";
import type { StackRow } from "../stacks/store.js";
import type { DeployKeys, KeyOwner } from "./deploy-key.js";
import type { GitSource, RepoSpec } from "./source.js";
import { DUMMY_SECRET, verifyWebhook } from "./webhook.js";

const WEEK_MS = 7 * 86_400_000;
const HOOK_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_BACKOFF_S = 3600;

export type GitStackRow = typeof stackGit.$inferSelect;

/** What the webhook route answers, and why it refused (for the audit; never shown to the caller). */
export interface HookAnswer {
	status: 200 | 202 | 401 | 500;
	body: { result?: string; error?: string };
	/** Set when the delivery was refused; the route audits it (throttled). */
	refused?: "unknown-hook" | "bad-signature" | "no-secret";
	hookId: string | null;
}

export interface GitStacksOptions {
	db: Db;
	stacks: StackService;
	secrets: SecretStore;
	keys: DeployKeys;
	source: GitSource;
	clock: () => number;
	/** The public hostname that routes `/hooks/*` to neo (3.11/3.12); null until Cloudflare has one. */
	hooksHostname?: () => string | null;
	onError?: (error: unknown) => void;
}

type GitSpecRow = StackRow & {
	source: Extract<StackRow["source"], { kind: "git" }>;
};
const isGit = (row: StackRow): row is GitSpecRow => row.source.kind === "git";

/**
 * Everything git about a stack except running git: the `stack_git` rows (webhook id, polling state, public deploy key),
 * the webhook handler, the access test and "pull now". `attach` hooks it into the stack service (creation, deletion,
 * the detail view).
 */
export class GitStacks {
	constructor(private readonly o: GitStacksOptions) {}

	attach(): void {
		const { stacks } = this.o;
		stacks.createSteps = async (row, input) => this.onCreate(row, input);
		stacks.onDeleted((row) => this.onDeleted(row));
		stacks.onDetached((row) => this.onDetached(row));
		stacks.detailExtras = (row) => this.extrasOf(row);
	}

	// ---- rows ----

	row(stackId: string): GitStackRow | undefined {
		return this.o.db
			.select()
			.from(stackGit)
			.where(eq(stackGit.stackId, stackId))
			.get();
	}

	byHook(hookId: string): GitStackRow | undefined {
		return this.o.db
			.select()
			.from(stackGit)
			.where(eq(stackGit.hookId, hookId))
			.get();
	}

	private ensure(stackId: string): GitStackRow {
		const existing = this.row(stackId);
		if (existing) return existing;
		this.o.db
			.insert(stackGit)
			.values({ stackId, hookId: randomBytes(16).toString("base64url") })
			.run();
		return this.row(stackId) as GitStackRow;
	}

	private patch(stackId: string, set: Partial<GitStackRow>): void {
		this.o.db
			.update(stackGit)
			.set(set)
			.where(eq(stackGit.stackId, stackId))
			.run();
	}

	private onDeleted(row: StackRow): void {
		const git = this.row(row.id);
		this.o.db.delete(stackGit).where(eq(stackGit.stackId, row.id)).run();
		if (git)
			this.o.db
				.delete(webhookDelivery)
				.where(eq(webhookDelivery.hookId, git.hookId))
				.run();
	}

	/**
	 * A stack was detached from git (`StackService.detachFromGit`, the source is a directory already): everything only a
	 * git source needs goes. The rows and secrets first, each step on its own, so one failure leaves the others done; the
	 * files of the project folder are not touched. A webhook for the old id finds a stack that is not git and is refused.
	 */
	private onDetached(row: StackRow): string[] {
		// What the owner is told when a step fails: what is still there, and that it is not used any more.
		const steps: [string, () => void][] = [
			[
				"The webhook and polling records were not all deleted; they are no longer used.",
				() => this.onDeleted(row),
			],
			[
				"The deploy key was not deleted from neod's secret store; it is still stored (sealed) and no longer used.",
				() => this.o.secrets.delete(`stack/${row.id}/deploy-key`),
			],
			[
				"The webhook secret was not deleted from neod's secret store; it is still stored (sealed) and no longer used.",
				() => this.o.secrets.delete(`stack/${row.id}/webhook-secret`),
			],
			[
				"The git access token was not deleted from neod's secret store; it is still stored (sealed) and no longer used.",
				() => this.o.secrets.delete(`stack/${row.id}/git-token`),
			],
			[
				"neod's copy of the git history was not all deleted; it is no longer used and can be removed by hand.",
				() => {
					const layout = this.o.stacks.layoutOf(row);
					if (layout.gitDir)
						rmSync(layout.gitDir, { recursive: true, force: true });
					rmSync(layout.runningCommit, { force: true });
					rmSync(layout.runningCommitNext, { force: true });
				},
			],
		];
		const warnings: string[] = [];
		for (const [warning, step] of steps) {
			try {
				step();
			} catch (error) {
				this.o.onError?.(error);
				warnings.push(warning);
			}
		}
		return warnings;
	}

	/** `create` of a git stack: the row, the project folder (the deploy job writes into it) and the deploy key. */
	private async onCreate(
		row: StackRow,
		input: CreateStackInput,
	): Promise<void> {
		if (!isGit(row)) return;
		const layout = this.o.stacks.layoutOf(row);
		/** Set when this call made the project folder: a refusal takes only that one away again. */
		let made: string | undefined;
		try {
			// 2775 like an inline project: group neo writes, the setgid bit is set apart (some hosts refuse it in mkdir).
			made = mkdirSync(layout.projectDir, { recursive: true, mode: 0o775 });
			try {
				chmodSync(layout.projectDir, 0o2775);
			} catch {
				// a folder neo does not own cannot be changed
			}
			this.ensure(row.id);
			if (row.source.auth === "deployKey") {
				if (!this.o.secrets.available)
					throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
				// Without an id the stack gets a key of its own: a draft belongs to the setup that is showing it.
				if (!input.gitDraftId)
					this.o.keys.forStack(row.id, `neo-${row.name}@neo`);
				else if (!this.o.keys.adoptDraft(input.gitDraftId, row.id))
					// The owner was shown this key and may have added it to the repository: no other one stands in for it.
					throw new NeoError(
						"INVALID",
						"The deploy key of this setup does not exist any more. Go back to Source, add the key shown there to the repository, then create the stack again.",
					);
			}
		} catch (error) {
			this.onDeleted(row);
			// left behind, the folder would refuse the next create of this name; rmdir removes an empty folder only
			if (made !== undefined)
				try {
					rmdirSync(layout.projectDir);
				} catch (cause) {
					this.o.onError?.(cause);
				}
			this.o.keys.sweepDrafts();
			throw error;
		}
	}

	private extrasOf(
		row: StackRow,
	): Pick<StackDetail, "webhook" | "poll" | "deployKey"> {
		const git = isGit(row) ? this.row(row.id) : undefined;
		if (!git) return { webhook: null, poll: null, deployKey: null };
		return {
			webhook: {
				url: this.hooksUrl(git.hookId),
				lastDelivery: git.lastDeliveryAt,
			},
			poll: { lastCheck: git.lastCheckAt, error: git.lastError },
			deployKey:
				git.deployKeyPublic && git.deployKeyFp
					? { publicKey: git.deployKeyPublic, fingerprint: git.deployKeyFp }
					: null,
		};
	}

	/** `https://<hooks hostname>/hooks/git/<id>`, or null while no public hostname routes the hooks. */
	hooksUrl(hookId: string): string | null {
		const host = this.o.hooksHostname?.() ?? null;
		return host ? `https://${host}/hooks/git/${hookId}` : null;
	}

	// ---- procedures ----

	private gitStack(name: string): GitSpecRow {
		const row = this.o.stacks.store.byName(name);
		if (!row)
			throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
		if (!isGit(row))
			throw new NeoError("INVALID", `${name} is not a git stack`);
		return row;
	}

	spec(row: GitSpecRow): RepoSpec {
		return {
			url: row.source.url,
			branch: row.source.branch,
			auth: row.source.auth,
			allowLan: row.source.allowLan,
			owner: { kind: "stack", stackId: row.id },
		};
	}

	deployKey(input: GitDeployKeyInput): GitDeployKeyResult {
		if (!this.o.secrets.available)
			throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
		if (input.name) {
			const row = this.o.stacks.store.byName(input.name);
			if (row && isGit(row)) {
				this.ensure(row.id);
				const key = this.o.keys.forStack(row.id, `neo-${row.name}@neo`);
				return { ...key, draftId: "" };
			}
		}
		return this.o.keys.draft(input.draftId);
	}

	/** The wizard was closed or left: its draft key is not wanted any more (the sweep of old drafts is the net). */
	dropDraftKey(input: GitDropDraftKeyInput): void {
		this.o.keys.dropDraft(input.draftId);
	}

	/** The wizard is still open: its draft key is not to be swept. */
	keepDraftKey(input: GitDropDraftKeyInput): void {
		this.o.keys.keepDraft(input.draftId);
	}

	async testAccess(input: GitAccessInput): Promise<GitAccessResult> {
		let owner: KeyOwner | null = null;
		const existing = input.name
			? this.o.stacks.store.byName(input.name)
			: undefined;
		if (existing && isGit(existing))
			owner = { kind: "stack", stackId: existing.id };
		else if (input.auth === "deployKey") {
			const draft = input.draftId ?? this.o.keys.newestDraftId();
			if (draft) owner = { kind: "draft", draftId: draft };
		}
		return this.o.source.testAccess({
			url: input.url,
			branch: input.branch,
			auth: input.auth,
			allowLan: input.allowLan,
			owner,
			trustHost: input.trustHost === true,
			trustFingerprints: input.trustFingerprints ?? [],
		});
	}

	/** A new webhook secret, shown once. The old one stops working at once. */
	regenerateWebhookSecret(name: string): WebhookSecretResult {
		const row = this.gitStack(name);
		if (!this.o.secrets.available)
			throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
		const git = this.ensure(row.id);
		const secret = randomBytes(32).toString("base64url");
		this.o.secrets.put(`stack/${row.id}/webhook-secret`, secret);
		return {
			url: this.hooksUrl(git.hookId) ?? `/hooks/git/${git.hookId}`,
			secret,
		};
	}

	/** The deployed commit of a stack (the one its current revision checked out), if any. */
	deployedCommit(row: StackRow): string | null {
		return (
			(row.deployedRev === null
				? null
				: this.o.stacks.store.revision(row.id, row.deployedRev)?.commit) ?? null
		);
	}

	/** "Pull now": deploys the head of the branch when it is not the deployed commit. */
	async pullNow(name: string): Promise<PullNowResult> {
		const row = this.gitStack(name);
		const head = await this.o.source.head(this.spec(row));
		this.patch(row.id, {
			lastHead: head,
			lastCheckAt: this.o.clock(),
			lastError: null,
			failCount: 0,
		});
		if (head === this.deployedCommit(row)) return { jobId: null, head };
		const deployed =
			row.deployedRev === null
				? null
				: this.o.stacks.store.revision(row.id, row.deployedRev);
		const started = await this.o.stacks.deployer.start(row, {
			trigger: "manual",
			// The head is a commit nobody has seen: anything the deployed revision does not have waits for approval.
			acknowledge: acknowledgeable(deployed?.risks ?? []),
			gateDetails: true,
		});
		return { jobId: started.jobId, head };
	}

	// ---- polling ----

	/** The git stacks that poll, with how often. */
	pollTargets(): { name: string; pollMinutes: number; failCount: number }[] {
		const out: { name: string; pollMinutes: number; failCount: number }[] = [];
		for (const row of this.o.stacks.store.list()) {
			if (!isGit(row) || row.autoDeploy.mode !== "poll") continue;
			out.push({
				name: row.name,
				pollMinutes: row.autoDeploy.pollMinutes,
				failCount: this.row(row.id)?.failCount ?? 0,
			});
		}
		return out;
	}

	/**
	 * One poll of a stack: reads the head (inline `ls-remote`), and asks for a deploy when it is neither the deployed
	 * commit nor the one a deploy was already asked for. A failure is stored, not thrown.
	 */
	async check(
		name: string,
	): Promise<{ head: string | null; deployed: boolean }> {
		const row = this.gitStack(name);
		const git = this.ensure(row.id);
		const now = this.o.clock();
		try {
			const head = await this.o.source.head(this.spec(row));
			this.patch(row.id, { lastCheckAt: now, lastError: null, failCount: 0 });
			if (head === this.deployedCommit(row) || head === git.lastHead)
				return { head, deployed: false };
			// Recorded first: a deploy that fails is not asked for again until the branch moves.
			this.patch(row.id, { lastHead: head });
			await this.o.stacks.requestAutoDeploy(row.name, "poll");
			return { head, deployed: true };
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "the check failed";
			this.patch(row.id, {
				lastCheckAt: now,
				lastError: message.slice(0, 300),
				failCount: git.failCount + 1,
			});
			return { head: null, deployed: false };
		}
	}

	/** Attention: a poll that failed three times in a row. */
	attention(): AttentionItem[] {
		const items: AttentionItem[] = [];
		for (const row of this.o.stacks.store.list()) {
			if (!isGit(row)) continue;
			const git = this.row(row.id);
			if (git && git.failCount >= 3)
				items.push({
					id: `stack-git-poll:${row.name}`,
					level: "warn",
					title: `${row.name} cannot reach its git repository`,
					detail: `The last ${git.failCount} checks failed: ${git.lastError ?? "no answer"}. New commits are not deployed until this works.`,
					href: stackHref(row.name),
				});
		}
		return items;
	}

	/** Backoff after failures: the interval doubles, up to an hour. */
	static intervalSeconds(pollMinutes: number, failCount: number): number {
		return Math.min(
			MAX_BACKOFF_S,
			pollMinutes * 60 * 2 ** Math.min(failCount, 6),
		);
	}

	// ---- webhooks ----

	/** The webhook route's whole decision. `raw` is the body exactly as it came. */
	async handleHook(
		hookIdRaw: string,
		headers: Record<string, string | string[] | undefined>,
		raw: Buffer,
	): Promise<HookAnswer> {
		const hookId = HOOK_ID.test(hookIdRaw) ? hookIdRaw : null;
		const git = hookId ? this.byHook(hookId) : undefined;
		const stack = git ? this.o.stacks.store.byId(git.stackId) : undefined;
		const sealed =
			stack && this.o.secrets.available
				? this.o.secrets.get(`stack/${stack.id}/webhook-secret`)
				: null;
		// The HMAC is computed in every case (a dummy secret for an unknown id), and the answer is the same.
		const verdict = verifyWebhook(
			headers,
			raw,
			sealed?.reveal() ?? DUMMY_SECRET,
		);
		const refused = (why: NonNullable<HookAnswer["refused"]>): HookAnswer => ({
			status: 401,
			body: { error: "invalid signature" },
			refused: why,
			hookId: git ? hookId : null,
		});
		if (!git || !stack || !isGit(stack)) return refused("unknown-hook");
		if (!sealed) return refused("no-secret");
		if (!verdict.ok) return refused("bad-signature");
		const done = (status: 200 | 202, result: string): HookAnswer => ({
			status,
			body: { result },
			hookId,
		});
		if (verdict.ping) return done(200, "pong");
		const now = this.o.clock();
		if (verdict.deliveryId) {
			this.o.db
				.delete(webhookDelivery)
				.where(lt(webhookDelivery.at, now - WEEK_MS))
				.run();
			const inserted = this.o.db
				.insert(webhookDelivery)
				.values({ hookId: git.hookId, deliveryId: verdict.deliveryId, at: now })
				.onConflictDoNothing()
				.run().changes;
			if (inserted === 0) return done(202, "duplicate");
		}
		this.patch(stack.id, { lastDeliveryAt: now });
		if (stack.autoDeploy.mode !== "webhook")
			return done(202, "ignored: webhook deploys are off");
		if (verdict.ref !== `refs/heads/${stack.source.branch}`)
			return done(202, "ignored: branch");
		try {
			// The payload's commit id is never used: the job fetches the head of the branch itself.
			await this.o.stacks.requestAutoDeploy(stack.name, "webhook");
		} catch (error) {
			this.o.onError?.(error);
			return {
				status: 500,
				body: { error: "could not start the deploy" },
				hookId,
			};
		}
		return done(202, "queued");
	}
}
