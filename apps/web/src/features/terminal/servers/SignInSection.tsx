import type { SshServerView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { PasswordForm } from "./PasswordForm";
import { useRefreshServers } from "./queries";
import { KeyLine } from "./ServerSignInStep";
import type { ServerState } from "./server-state";

const OWN = "";

/** How a saved server signs in, and every change of it (design section 4, "Server details"). */
export function SignInSection({
	server,
	servers,
	state,
	onOpen,
}: {
	server: SshServerView;
	servers: readonly SshServerView[];
	state: ServerState;
	/** Shows the details of another server: the jump host whose password was refused. */
	onOpen: (id: string) => void;
}) {
	const retry = useRetryAfterConfirm();
	const refresh = useRefreshServers();
	const toast = useToast();
	const [removing, setRemoving] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const { id, name, user, signIn, refused } = server;
	const keyGone = state.condition === "key-gone";
	const vaultKeys = useQuery({
		queryKey: ["vault", "keys"],
		queryFn: () => trpcClient.sshKeys.list.query(),
		enabled: keyGone,
	}).data;
	const [newKey, setNewKey] = useState(OWN);

	/** A call that may need the password confirmation; says what happened and reads the list again. */
	const send = async <T,>(
		call: () => Promise<T>,
		summary: string,
		done: string,
	) => {
		await retry(call, { summary: [summary] });
		toast(done, { kind: "success" });
		await refresh();
	};
	/** The same for a button without a field: a failure is shown in the section. */
	const press = async (work: () => Promise<void>) => {
		setBusy(true);
		setFailure(undefined);
		try {
			await work();
		} catch (error) {
			if (!isConfirmCancelled(error)) setFailure(errorText(error));
			void refresh();
		} finally {
			setBusy(false);
		}
	};

	const setPassword = (password: string) =>
		send(
			() => trpcClient.sshServers.setPassword.mutate({ id, password }),
			`Save the password of ${user} on ${name}`,
			`Password of ${name} saved`,
		);
	const retryButton = (
		<Button
			disabled={busy}
			onClick={() =>
				void press(() =>
					send(
						() => trpcClient.sshServers.retryPassword.mutate({ id }),
						`Try the saved password of ${servers.find((s) => s.id === state.subject)?.name ?? name} again`,
						"The saved password is tried at the next login",
					),
				)
			}
		>
			Try the saved password again
		</Button>
	);

	const jump =
		refused?.by === "jump"
			? servers.find((s) => s.id === server.jumpId)
			: undefined;

	const body = () => {
		if (jump)
			return (
				<div className="srv-actions">
					<Button variant="primary" onClick={() => onOpen(jump.id)}>
						Enter the password
					</Button>
					{retryButton}
				</div>
			);
		if (refused)
			return (
				<>
					<PasswordForm
						id="srv-enter"
						label={`Password of ${user}`}
						action="Enter the password"
						send={setPassword}
					/>
					<div className="srv-actions">{retryButton}</div>
				</>
			);
		if (signIn.kind === "password")
			return (
				<>
					<p>
						{signIn.savedAt === null
							? "No password is saved."
							: `Saved since ${formatDate(signIn.savedAt)}`}
					</p>
					<PasswordForm
						id="srv-change"
						label={`Password of ${user}`}
						action={
							signIn.savedAt === null ? "Enter the password" : "Change password"
						}
						help="neod keeps it sealed and gives it only to this server, after its host key matched. One wrong try stops neod from using it until you enter it again."
						send={setPassword}
					/>
					{signIn.savedAt === null ? null : (
						<div className="srv-actions">
							<Button
								disabled={busy}
								loading={busy}
								onClick={() =>
									void press(() =>
										send(
											() => trpcClient.sshServers.useKeyInstead.mutate({ id }),
											`Put neod's key on ${name} and remove the saved password`,
											`${name} signs in with a key now`,
										).catch((error: unknown) => {
											if (isConfirmCancelled(error)) throw error;
											const why = errorText(error);
											throw new Error(
												why.includes("password stays saved")
													? why
													: `${why} The password stays saved.`,
											);
										}),
									)
								}
							>
								Use a key instead
							</Button>
							<Button variant="danger" onClick={() => setRemoving(true)}>
								Remove saved password
							</Button>
						</div>
					)}
				</>
			);
		return (
			<>
				{signIn.fingerprint ? (
					<p className="srv-trusted">
						<span className="dim">
							{signIn.source === "vault"
								? `Your key ${signIn.vaultKeyName ?? ""}`
								: "Key neod made for this server"}
						</span>
						<code className="srv-fp">{signIn.fingerprint}</code>
					</p>
				) : null}
				{keyGone ? (
					<div className="srv-pw">
						<Field label="Key" htmlFor="srv-new-key">
							<Select
								id="srv-new-key"
								value={newKey}
								onChange={(event) => setNewKey(event.target.value)}
								options={[
									{ value: OWN, label: "A key neod makes for this server" },
									...(vaultKeys ?? []).map((k) => ({
										value: k.name,
										label: k.name,
									})),
								]}
							/>
						</Field>
						<Button
							variant="primary"
							disabled={busy}
							loading={busy}
							onClick={() =>
								void press(() =>
									send(
										() =>
											trpcClient.sshServers.chooseKey.mutate({
												id,
												key:
													newKey === OWN
														? { source: "own" }
														: { source: "vault", id: newKey },
											}),
										`Choose a key for ${name}`,
										`Key of ${name} chosen`,
									),
								)
							}
						>
							Use this key
						</Button>
					</div>
				) : (
					<>
						{signIn.publicLine && signIn.installedAt === null ? (
							<KeyLine line={signIn.publicLine} />
						) : null}
						<PasswordForm
							id="srv-install"
							label={`Password of ${user}`}
							action="Set it up with the password"
							help="Used once to add the key, not stored."
							send={(password) =>
								send(
									() =>
										trpcClient.sshServers.installKey.mutate({ id, password }),
									`Put neod's key on ${name}`,
									`neod's key is on ${name}`,
								)
							}
						/>
					</>
				)}
				<PasswordForm
					id="srv-use-password"
					label="Password to save"
					action="Use a saved password instead"
					help="Tested first, then saved. A key is safer: it only works from neod."
					send={setPassword}
				/>
			</>
		);
	};

	return (
		<section className="srv-sec" aria-label="Sign-in">
			<h3>Sign-in</h3>
			{body()}
			{failure ? <p className="err">{failure}</p> : null}
			<ConfirmDialog
				open={removing}
				onOpenChange={setRemoving}
				title={`Remove the saved password of ${name}?`}
				message="neod will not be signed in to the server until you enter it again or set up a key. Sessions in tmux keep running on the server."
				confirmLabel="Remove password"
				danger
				onConfirm={() =>
					send(
						() => trpcClient.sshServers.removePassword.mutate({ id }),
						`Remove the saved password of ${name}`,
						`Password of ${name} removed`,
					)
				}
			/>
		</section>
	);
}
