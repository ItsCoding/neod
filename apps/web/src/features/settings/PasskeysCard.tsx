import {
	CODE_WITH_PASSKEY_HELP,
	CODE_WITH_PASSKEY_NEEDS_2FA,
	CODE_WITH_PASSKEY_OFF,
	MAX_PASSKEYS,
	NETWORK_LABELS,
	NETWORKS,
	type Network,
	PASSKEY_COUNTER_ALERT,
	PASSKEY_LAST_WARNING,
	PASSKEY_LIMIT,
	PASSKEY_NO_BROWSER_SUPPORT,
	PASSKEY_OTHER_DOMAIN,
	PASSKEY_WRONG_ADDRESS,
	PASSKEYS_NEED_NAME,
	PASSWORDLESS_HELP,
	PASSWORDLESS_NEEDS_PASSKEY,
	type PasskeyView,
} from "@neo/shared";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input, Switch } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { accessPolicyKey } from "@/features/access/keys";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { addPasskey, passkeyErrorText, underRp } from "@/features/auth/passkey";
import { totpStatusQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { errorText, timeAgo } from "./format";

export const PASSKEYS_QUERY_KEY = ["passkeys", "list"] as const;
/** The time (epoch ms) of the "code is off" notice the owner confirmed with "Got it". */
export const CODE_OFF_SEEN_KEY = "neo-passkey-code-off-seen";

const seenCodeOff = (): number => {
	try {
		return Number(localStorage.getItem(CODE_OFF_SEEN_KEY) ?? 0) || 0;
	} catch {
		return 0;
	}
};

/** "Added 2 days ago · Last used 3 hours ago from LAN", or "Never used". */
function details(passkey: PasskeyView): string {
	const added = `Added ${timeAgo(passkey.createdAt)}`;
	if (passkey.lastUsedAt === null) return `${added} · Never used`;
	const from = passkey.lastUsedNetwork
		? ` from ${NETWORK_LABELS[passkey.lastUsedNetwork]}`
		: "";
	return `${added} · Last used ${timeAgo(passkey.lastUsedAt)}${from}`;
}

/** The name of a passkey, with a pencil that turns it into a field (Enter saves, Escape leaves it). */
function PasskeyName({
	passkey,
	onRenamed,
}: {
	passkey: PasskeyView;
	onRenamed: () => void;
}) {
	const [editing, setEditing] = useState(false);
	const [name, setName] = useState(passkey.name);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const next = name.trim();
		if (next === "" || next === passkey.name) {
			setEditing(false);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.passkeys.rename.mutate({ id: passkey.id, name: next });
			setEditing(false);
			onRenamed();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	if (!editing)
		return (
			<span className="flex items-center gap-1.5">
				<b>{passkey.name}</b>
				<Button
					size="sm"
					variant="ghost"
					icon="edit"
					aria-label={`Rename ${passkey.name}`}
					onClick={() => {
						setName(passkey.name);
						setError(undefined);
						setEditing(true);
					}}
				/>
			</span>
		);
	return (
		<form
			className="flex flex-col gap-1.5"
			onSubmit={(event) => void submit(event)}
		>
			<div className="flex items-center gap-1.5">
				<Input
					aria-label={`Name of ${passkey.name}`}
					value={name}
					maxLength={60}
					// biome-ignore lint/a11y/noAutofocus: the field replaces the name the owner just chose to edit
					autoFocus
					onChange={(event) => setName(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Escape") setEditing(false);
					}}
				/>
				<Button
					type="submit"
					size="sm"
					variant="primary"
					disabled={busy || name.trim() === ""}
				>
					Save
				</Button>
				<Button size="sm" onClick={() => setEditing(false)}>
					Cancel
				</Button>
			</div>
			{error ? (
				<span role="alert" className="t12 text-bad">
					{error}
				</span>
			) : null}
		</form>
	);
}

/**
 * Settings > Security & keys > Passkeys (docs/superpowers/specs/2026-12-13-passkeys-design.md, section 10): the list with last use,
 * rename, remove (a critical call), the add flow, and the two account switches (passwordless, and the code with a passkey).
 */
export function PasskeysCard() {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const list = useQuery({
		queryKey: PASSKEYS_QUERY_KEY,
		queryFn: () => trpcClient.passkeys.list.query(),
	});
	const totp = useQuery({
		queryKey: totpStatusQueryKey,
		queryFn: () => trpcClient.totp.status.query(),
	});
	const policy = useQuery({
		queryKey: accessPolicyKey,
		queryFn: () => trpcClient.access.policy.query(),
	});
	const [name, setName] = useState("");
	const [named, setNamed] = useState(false);
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<PasskeyView>();
	const [error, setError] = useState<string>();
	const [accountBusy, setAccountBusy] = useState(false);
	const [accountError, setAccountError] = useState<string>();
	const [seen, setSeen] = useState(seenCodeOff);

	// The name field starts with the browser's device name, until the owner types.
	useEffect(() => {
		if (!named && list.data) setName(list.data.suggestedName);
	}, [list.data, named]);

	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: PASSKEYS_QUERY_KEY }),
			// What the sign-in and the confirm dialog read: whether a passkey works here.
			queryClient.invalidateQueries({ queryKey: ["auth", "status"] }),
			queryClient.invalidateQueries({ queryKey: accessPolicyKey }),
		]);

	const add = async () => {
		setAdding(true);
		setError(undefined);
		try {
			await addPasskey(name.trim(), () =>
				retryAfterConfirm(() => trpcClient.passkeys.registerOptions.mutate()),
			);
			setNamed(false);
			await refresh();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(passkeyErrorText(cause));
		} finally {
			setAdding(false);
		}
	};

	const setAccount = async (patch: {
		passwordless?: boolean;
		codeWithPasskey?: boolean;
	}) => {
		if (!list.data) return;
		setAccountBusy(true);
		setAccountError(undefined);
		try {
			// Only the toggled flag goes out; the server merges it with the stored row, so old page data cannot flip the other one.
			await retryAfterConfirm(() =>
				trpcClient.passkeys.setAccount.mutate(patch),
			);
			await refresh();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setAccountError(errorText(cause));
		} finally {
			setAccountBusy(false);
		}
	};

	/** Where password and code would come back if `passkey` went, from what the page knows (the server decides on removal). */
	const backIfRemoved = (passkey: PasskeyView): Network[] | "all" | null => {
		if (!list.data || !passkey.works) return null;
		const working = list.data.passkeys.filter((p) => p.works);
		if (working.length !== 1) return null;
		if (list.data.account.passwordless) return "all";
		const only = policy.data
			? NETWORKS.filter(
					(n) => n !== "lan" && policy.data.policy.signin[n].passkeyOnly,
				)
			: [];
		return only.length > 0 ? only : null;
	};

	let body: ReactNode;
	if (list.isPending) body = <Skeleton kind="rows" lines={2} />;
	else if (list.isError)
		body = (
			<Banner kind="error" title="Could not load the passkeys">
				{errorText(list.error)}
			</Banner>
		);
	else {
		const { passkeys, rpId, account, codeOffAt } = list.data;
		const working = passkeys.filter((p) => p.works).length;
		const reason = !browserSupportsWebAuthn()
			? PASSKEY_NO_BROWSER_SUPPORT
			: rpId === null
				? PASSKEYS_NEED_NAME
				: !underRp(rpId)
					? PASSKEY_WRONG_ADDRESS
					: passkeys.length >= MAX_PASSKEYS
						? PASSKEY_LIMIT
						: undefined;
		const totpOn = totp.data?.enabled === true;
		const showCodeOff = codeOffAt !== null && codeOffAt > seen;
		body = (
			<>
				{showCodeOff ? (
					<Banner
						kind="info"
						title="Two-factor is off"
						action={
							<Button
								size="sm"
								onClick={() => {
									try {
										localStorage.setItem(CODE_OFF_SEEN_KEY, String(codeOffAt));
									} catch {
										// Not remembered: the notice shows again.
									}
									setSeen(codeOffAt);
								}}
							>
								Got it
							</Button>
						}
					>
						{CODE_WITH_PASSKEY_OFF}
					</Banner>
				) : null}
				{passkeys.length === 0 ? (
					<Empty
						icon="key"
						title="No passkeys"
						text="Add one to sign in without typing your password."
					/>
				) : (
					<ul className="flex flex-col gap-2" aria-label="Passkeys">
						{passkeys.map((passkey) => (
							<li
								key={passkey.id}
								className="card card-b flex items-center justify-between gap-4"
							>
								<div className="min0">
									<PasskeyName
										passkey={passkey}
										onRenamed={() => void refresh()}
									/>
									{passkey.backedUp ? (
										<>
											{" "}
											<Badge kind="info" sq>
												Synced
											</Badge>
										</>
									) : null}
									<p className="muted t13">{details(passkey)}</p>
									{passkey.works ? null : (
										<p className="muted t13">
											{PASSKEY_OTHER_DOMAIN(passkey.rpId)}
										</p>
									)}
									{passkey.counterAlertAt !== null ? (
										<p className="t13 text-bad">{PASSKEY_COUNTER_ALERT}</p>
									) : null}
								</div>
								<Button
									variant="danger"
									aria-label={`Remove ${passkey.name}`}
									onClick={() => setRemoving(passkey)}
								>
									Remove…
								</Button>
							</li>
						))}
					</ul>
				)}
				<form
					className="flex flex-wrap items-end gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						void add();
					}}
				>
					<div className="flex flex-col gap-1.5">
						<label htmlFor="passkey-name" className="t13">
							Name of the new passkey
						</label>
						<Input
							id="passkey-name"
							value={name}
							maxLength={60}
							onChange={(event) => {
								setNamed(true);
								setName(event.target.value);
							}}
						/>
					</div>
					<Button
						type="submit"
						variant="primary"
						loading={adding}
						disabled={adding || name.trim() === "" || reason !== undefined}
					>
						Add a passkey
					</Button>
				</form>
				{reason ? (
					<p className="muted t13" role="note">
						{reason}
					</p>
				) : null}
				{error ? (
					<Banner kind="error" title="Not added">
						{error}
					</Banner>
				) : null}
				<div className="flex flex-col gap-3">
					<Switch
						label="Sign in without password and code"
						desc={PASSWORDLESS_HELP}
						checked={account.passwordless}
						disabled={accountBusy || (!account.passwordless && working === 0)}
						onChange={(event) =>
							void setAccount({ passwordless: event.target.checked })
						}
					/>
					{!account.passwordless && working === 0 ? (
						<p className="muted t13">{PASSWORDLESS_NEEDS_PASSKEY}</p>
					) : null}
					<Switch
						label="Ask for the code with a passkey"
						desc={CODE_WITH_PASSKEY_HELP}
						checked={account.codeWithPasskey}
						disabled={accountBusy || (!account.codeWithPasskey && !totpOn)}
						onChange={(event) =>
							void setAccount({ codeWithPasskey: event.target.checked })
						}
					/>
					{!account.codeWithPasskey && !totpOn ? (
						<p className="muted t13">{CODE_WITH_PASSKEY_NEEDS_2FA}</p>
					) : null}
					{accountError ? (
						<Banner kind="error" title="Not changed">
							{accountError}
						</Banner>
					) : null}
				</div>
				{removing ? (
					<ConfirmDialog
						open
						danger
						title={`Remove ${removing.name}?`}
						message={[
							"It stops working for sign-in and confirming at once.",
							(() => {
								const back = backIfRemoved(removing);
								return back === null ? "" : PASSKEY_LAST_WARNING(back);
							})(),
						]
							.filter((line) => line !== "")
							.join(" ")}
						confirmLabel="Remove passkey"
						onConfirm={async () => {
							await retryAfterConfirm(() =>
								trpcClient.passkeys.remove.mutate({ id: removing.id }),
							);
							await refresh();
						}}
						onOpenChange={(open) => {
							if (!open) setRemoving(undefined);
						}}
					/>
				) : null}
			</>
		);
	}

	return (
		<section>
			<SectionHead
				title="Passkeys"
				desc="A passkey signs you in instead of your password and code. A new browser still needs the host's approval."
			/>
			{body}
		</section>
	);
}
