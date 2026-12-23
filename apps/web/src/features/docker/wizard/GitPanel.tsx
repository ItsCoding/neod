import { tryParseGitUrl } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { CopyField, Field, Input, Select } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import {
	HostKeyConfirm,
	needsHostKeyConfirm,
} from "@/features/docker/HostKeyConfirm";
import { useDockerFeatures } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import type { WizardState } from "@/features/docker/wizard/state";
import { gitUrlError } from "@/features/docker/wizard/validate";
import { trpcClient } from "@/lib/trpc";

type DeployKey = { draftId: string; publicKey: string; fingerprint: string };

/** Git source of the wizard: URL, branch, compose path, deploy key, auto-deploy and the access test. */
export function GitPanel({
	git,
	onChange,
	onKeyAsked,
}: {
	git: WizardState["git"];
	onChange: (patch: Partial<WizardState["git"]>) => void;
	/** A key for this id was asked from the server: the wizard gives it up when the setup ends without it. */
	onKeyAsked?: (draftId: string) => void;
}) {
	const features = useDockerFeatures();
	const [key, setKey] = useState<DeployKey | null>(null);
	const [keyError, setKeyError] = useState<string>();
	const asked = useRef<string | null>(null);
	const urlProblem = gitUrlError(git.url);
	const shown = key?.draftId === git.draftId ? key : null;
	// What is true when an answer arrives, which may be after the owner typed on.
	const latest = useRef({ git, onChange });
	latest.current = { git, onChange };

	// The same id gives the same key, so coming back to this step shows the key the owner may already have added.
	const fetchKey = async (draftId: string) => {
		setKeyError(undefined);
		onKeyAsked?.(draftId);
		try {
			const result = await trpcClient.stacks.git.deployKey.mutate({ draftId });
			setKey({
				draftId,
				publicKey: result.publicKey,
				fingerprint: result.fingerprint,
			});
			const now = latest.current;
			if (now.git.draftId !== draftId || now.git.keyFp === result.fingerprint)
				return;
			// Another key than the one shown before (the server no longer had it): what the old one reached says nothing.
			now.onChange({
				keyFp: result.fingerprint,
				...(now.git.keyFp ? { test: { state: "idle" as const } } : {}),
			});
		} catch (cause) {
			setKeyError(messageOf(cause, "Could not create a deploy key."));
		}
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: ask once per id, when the deploy key option is shown
	useEffect(() => {
		if (git.auth === "deployKey" && asked.current !== git.draftId) {
			asked.current = git.draftId;
			void fetchKey(git.draftId);
		}
	}, [git.auth, git.draftId]);

	// `trust` (the fingerprints on screen) only ever comes from the click on "Trust this host key and test again"
	const test = async (trust: string[] | null = null) => {
		const parsed = tryParseGitUrl(git.url.trim());
		if (!parsed.ok) return;
		onChange({ test: { state: "testing" } });
		try {
			const result = await trpcClient.stacks.git.testAccess.mutate({
				url: parsed.value.normalised,
				branch: git.branch,
				auth: git.auth,
				allowLan: false,
				...(git.auth === "deployKey" ? { draftId: git.draftId } : {}),
				...(trust ? { trustHost: true, trustFingerprints: trust } : {}),
			});
			const error = result.error ?? "The repository did not accept the key.";
			onChange({
				test: result.ok
					? { state: "ok", head: result.head }
					: needsHostKeyConfirm(result)
						? { state: "hostkey", hostKey: result.hostKey, error }
						: { state: "fail", error },
			});
		} catch (cause) {
			onChange({
				test: { state: "fail", error: messageOf(cause, "The test failed.") },
			});
		}
	};

	return (
		<div className="stack-16">
			<div className="form-grid">
				<div className="span-2">
					<Field
						label="Repository URL"
						htmlFor="git-url"
						error={urlProblem ?? undefined}
						help="HTTPS or SSH. Tip: git@github.com:owner/repo.git"
					>
						<Input
							id="git-url"
							mono
							icon="git"
							value={git.url}
							placeholder="https://github.com/owner/repo.git"
							invalid={Boolean(urlProblem)}
							onChange={(e) =>
								onChange({ url: e.target.value, test: { state: "idle" } })
							}
						/>
					</Field>
				</div>
				<Field label="Branch" htmlFor="git-branch">
					<Input
						id="git-branch"
						mono
						icon="git-commit"
						value={git.branch}
						onChange={(e) =>
							onChange({ branch: e.target.value, test: { state: "idle" } })
						}
					/>
				</Field>
				<Field
					label="Compose file path"
					htmlFor="git-path"
					help="Relative to the repository root."
				>
					<Input
						id="git-path"
						mono
						value={git.path}
						onChange={(e) =>
							onChange({ path: e.target.value, test: { state: "idle" } })
						}
					/>
				</Field>
			</div>
			<div className="field">
				<span className="label">Authentication</span>
				<Segmented
					label="Authentication"
					size="md"
					value={git.auth}
					onValueChange={(v) =>
						onChange({
							auth: v as "deployKey" | "none",
							test: { state: "idle" },
						})
					}
					options={[
						{ value: "deployKey", label: "Deploy key" },
						{ value: "none", label: "Public repo" },
					]}
				/>
			</div>
			{git.auth === "deployKey" ? (
				<div className="dkr-key card">
					<div className="dkr-key-h">
						<Icon name="key" size="sm" />
						<div>
							<b>Deploy key for this stack</b>
							<span>
								neod generated an ed25519 key pair. The private key stays on
								this host (encrypted).
							</span>
						</div>
						<Button
							size="sm"
							variant="ghost"
							icon="refresh"
							onClick={() =>
								onChange({
									draftId: crypto.randomUUID(),
									test: { state: "idle" },
								})
							}
						>
							Regenerate
						</Button>
					</div>
					{shown ? (
						<>
							<CopyField value={shown.publicKey} label="Public key" />
							<p className="help">
								Fingerprint <span className="mono">{shown.fingerprint}</span>.
								Add the public key as a <b>read-only deploy key</b> in the
								repository (Settings, Deploy keys), then run “Test access”.
							</p>
						</>
					) : keyError ? (
						<p className="err">{keyError}</p>
					) : (
						<p className="dim">Creating a key…</p>
					)}
				</div>
			) : (
				<p className="help">
					No credentials are used. This only works for public repositories.
				</p>
			)}
			<div className="field">
				<span className="label">When to redeploy</span>
				<Segmented
					label="When to redeploy"
					size="md"
					value={git.auto}
					onValueChange={(v) =>
						onChange({ auto: v as WizardState["git"]["auto"] })
					}
					options={[
						{ value: "poll", label: "Poll" },
						...(features.tunnel
							? [{ value: "webhook", label: "Webhook" }]
							: []),
						{ value: "manual", label: "Manual only" },
					]}
				/>
				{git.auto === "poll" ? (
					<div className="mt8" style={{ maxWidth: 260 }}>
						<Select
							aria-label="Check every"
							value={String(git.pollMinutes)}
							onChange={(e) =>
								onChange({
									pollMinutes: Number(e.target.value) as 1 | 5 | 15 | 60,
								})
							}
							options={[
								{ value: "1", label: "every minute" },
								{ value: "5", label: "every 5 minutes" },
								{ value: "15", label: "every 15 minutes" },
								{ value: "60", label: "every hour" },
							]}
						/>
					</div>
				) : null}
				<p className="help">
					{git.auto === "poll"
						? `neod checks the branch every ${git.pollMinutes === 60 ? "hour" : `${git.pollMinutes} min`} and redeploys when a new commit appears.`
						: git.auto === "webhook"
							? "The webhook address and secret appear in the stack's Settings once it exists."
							: "Nothing happens until you press “Pull latest” and deploy."}
				</p>
			</div>
			<div className="dkr-test">
				<div>
					<Button
						variant={git.test.state === "ok" ? "secondary" : "primary"}
						icon="plug"
						loading={git.test.state === "testing"}
						disabled={Boolean(urlProblem) || git.url.trim() === ""}
						onClick={() => void test()}
					>
						{git.test.state === "testing" ? "Testing…" : "Test access"}
					</Button>
				</div>
				<div className="grow" aria-live="polite">
					{git.test.state === "ok" ? (
						<div className="dkr-found">
							<Icon name="check-circle" size="sm" />
							<span>
								<b>Connected</b>
								{git.test.head ? (
									<>
										{" "}
										·{" "}
										<span className="mono">
											{git.branch} @ {git.test.head}
										</span>
									</>
								) : null}
							</span>
						</div>
					) : git.test.state === "fail" ? (
						<div className="dkr-found is-bad">
							<Icon name="alert-circle" size="sm" />
							<span>
								<b>Could not read the repository</b> · {git.test.error}
							</span>
						</div>
					) : git.test.state === "hostkey" ? (
						<HostKeyConfirm
							hostKey={git.test.hostKey}
							busy={false}
							onConfirm={(shown) => void test(shown)}
							onRetest={() => void test()}
						/>
					) : (
						<span className="dim">
							Not tested yet. neod clones nothing until you deploy.
						</span>
					)}
				</div>
			</div>
		</div>
	);
}
