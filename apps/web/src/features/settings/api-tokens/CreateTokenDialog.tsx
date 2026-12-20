import {
	CreateTokenInput,
	type TokenCeiling,
	type TokenLifetime,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { type FormEvent, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	Checkbox,
	CopyField,
	Field,
	Input,
	Select,
} from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { useGatewayStatus } from "../network/queries";
import { CEILINGS, LIFETIMES, mcpCommand, shellPossible } from "./labels";
import { API_TOKENS_QUERY_KEY } from "./queries";

const SHELL_WARNING =
	"Lets Claude run commands on the host and in machines, and read and write files inside machines.";
const SHELL_HINT = "Needs Control or Always";
const NAME_NOTE =
	"Use the panel's LAN or Tailscale name; the tunnel name does not serve /mcp.";

/** The host of the panel's internal URL, when the gateway status has one. */
function hostOf(url: string | null | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).host;
	} catch {
		return undefined;
	}
}

/**
 * Makes a token. After it is made the dialog shows the token and the command that adds neo to Claude Code, once: both live in
 * this component's state only (never in the query cache), so closing the dialog forgets them.
 */
export function CreateTokenDialog({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [name, setName] = useState("");
	const [ceiling, setCeiling] = useState<TokenCeiling>("read");
	const [allowShell, setAllowShell] = useState(false);
	const [lifetime, setLifetime] = useState<TokenLifetime>("90d");
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const nameInput = useRef<HTMLInputElement | null>(null);
	const [created, setCreated] = useState<string>();
	// The command names the panel's internal (LAN or Tailscale) name when the gateway knows it: `/mcp` is not served on the name a
	// phone away from home opens the panel with (the tunnel's), nor on the interim `http://ip:port` address.
	const features = useFeatures();
	const gateway = useGatewayStatus(features?.includes("gateway") ?? false);
	const internalHost = hostOf(gateway.data?.panelUrl);

	const shellOk = shellPossible(ceiling);
	const parsed = CreateTokenInput.safeParse({
		name,
		ceiling,
		allowShell: allowShell && shellOk,
		lifetime,
	});
	const nameError =
		name.trim().length === 0
			? "Give the token a name."
			: name.trim().length > 60
				? "A name is at most 60 characters."
				: undefined;

	const chooseCeiling = (next: TokenCeiling) => {
		setCeiling(next);
		// A token below Control cannot have the shell: the switch goes off with it.
		if (!shellPossible(next)) setAllowShell(false);
	};

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setAttempted(true);
		if (!parsed.success) {
			// The name is the one field that can be wrong: go to it.
			nameInput.current?.focus();
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			const made = await retryAfterConfirm(() =>
				trpcClient.apiTokens.create.mutate(parsed.data),
			);
			setCreated(made.token);
			await queryClient.invalidateQueries({ queryKey: API_TOKENS_QUERY_KEY });
		} catch (cause) {
			// Cancelling the sign-in leaves the dialog as it was, without an error.
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	if (created !== undefined) {
		return (
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title="Token created"
				subtitle={name.trim()}
				icon="check-circle"
				size="lg"
				phone="full"
				footer={
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				}
			>
				<Banner kind="warn" title="This token is shown only once.">
					Copy it now. neod keeps only a fingerprint of it and cannot show it
					again; if it is lost, revoke it and make a new one.
				</Banner>
				<Field label="Token" className="mt16">
					<CopyField value={created} label="Token" />
				</Field>
				<Field
					label="Command"
					className="mt12"
					help={`Run this on the computer where Claude Code runs. It adds neod as an MCP server.${internalHost ? "" : ` ${NAME_NOTE}`}`}
				>
					<CopyField
						value={mcpCommand(internalHost ?? window.location.host, created)}
						label="Command"
					/>
				</Field>
			</Dialog>
		);
	}

	const help = CEILINGS.find((c) => c.value === ceiling)?.help;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="New API token"
			subtitle="For Claude Code on another computer. The token is shown once."
			icon="key"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form="create-token-form"
						variant="primary"
						loading={busy}
						disabled={busy}
					>
						Create token
					</Button>
				</>
			}
		>
			<form
				id="create-token-form"
				className="flex flex-col gap-4"
				onSubmit={(event) => void submit(event)}
			>
				<Field
					label="Name"
					htmlFor="tok-name"
					help="Where the token is used, for example the name of your laptop."
					error={attempted ? nameError : undefined}
				>
					<Input
						id="tok-name"
						ref={nameInput}
						maxLength={60}
						value={name}
						invalid={attempted && Boolean(nameError)}
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				<fieldset className="tok-ceilings">
					<legend className="label">Ceiling</legend>
					<div className="tok-cards">
						{CEILINGS.map((option) => (
							<label
								key={option.value}
								className={clsx(
									"tok-card",
									ceiling === option.value && "is-on",
								)}
							>
								<input
									type="radio"
									name="tok-ceiling"
									value={option.value}
									checked={ceiling === option.value}
									onChange={() => chooseCeiling(option.value)}
								/>
								<span className="tok-card-t">{option.label}</span>
								<span className="tok-card-s">{option.summary}</span>
							</label>
						))}
					</div>
					<div className="help">{help}</div>
				</fieldset>
				<Field>
					<Checkbox
						label="Allow shell"
						checked={allowShell && shellOk}
						disabled={!shellOk}
						onChange={(event) => setAllowShell(event.target.checked)}
					/>
					<div className="help">{SHELL_WARNING}</div>
					{shellOk ? null : <div className="help">{SHELL_HINT}</div>}
				</Field>
				<Field label="Lifetime" htmlFor="tok-lifetime">
					<Select
						id="tok-lifetime"
						value={lifetime}
						onChange={(event) =>
							setLifetime(event.target.value as TokenLifetime)
						}
						options={[...LIFETIMES]}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="Not created">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
