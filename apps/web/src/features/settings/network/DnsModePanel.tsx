import type { DnsInstanceStatus, DnsMode, VerifyResult } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { type ReactNode, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/fields";
import { Status } from "@/components/ui/status-dot";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { dnsKey } from "./queries";
import { VerifyList } from "./VerifyList";

/**
 * One of the two DNS servers: switch, state, what it answers, Verify and a collapsible guide. The server decides
 * whether the switch can go on (a Tailscale address, a gateway); its refusal is shown as it is.
 */
export function DnsModePanel({
	mode,
	title,
	desc,
	icon,
	instance,
	zone,
	panelLabel,
	children,
	note,
}: {
	mode: DnsMode;
	title: string;
	desc: string;
	icon: IconName;
	instance: DnsInstanceStatus;
	zone: string;
	panelLabel: string;
	/** The guide that opens under "panelLabel". */
	children?: ReactNode;
	/** A line under the status (for example why the instance is suspended). */
	note?: ReactNode;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	// What the switch shows while the call runs (design rule 5); a refusal puts it back, with the server's words below.
	const [wanted, setWanted] = useState<boolean>();
	const [verifying, setVerifying] = useState(false);
	const [result, setResult] = useState<VerifyResult>();
	const [error, setError] = useState<string>();

	const toggle = async (enabled: boolean) => {
		setBusy(true);
		setWanted(enabled);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.network.dns.setEnabled.mutate({ mode, enabled }),
			);
			setResult(undefined);
			await queryClient.invalidateQueries({ queryKey: dnsKey });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
			setWanted(undefined);
		}
	};

	const verify = async () => {
		setVerifying(true);
		setError(undefined);
		try {
			setResult(await trpcClient.network.dns.verify.mutate({ mode }));
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setVerifying(false);
		}
	};

	const on = instance.enabled;
	return (
		<section
			className={clsx("set-gw-mode", !on && "is-off")}
			aria-label={title}
		>
			<div className="set-gw-mh">
				<span className="tile">
					<Icon name={icon} />
				</span>
				<div className="min0 grow">
					<b>{title}</b>
					<span>{desc}</span>
				</div>
				<Switch
					label={title}
					checked={wanted ?? on}
					disabled={busy}
					onChange={(event) => void toggle(event.target.checked)}
				/>
			</div>
			<div className="set-gw-st">
				{on ? (
					instance.active ? (
						<Status kind="running">
							Listening on {instance.listen ?? "?"}:53
						</Status>
					) : (
						<Status kind="warn">Switched on, but not running</Status>
					)
				) : (
					<Status kind="stopped">Off, not listening</Status>
				)}
				{instance.message ? (
					<div className="muted t13">{instance.message}</div>
				) : null}
			</div>
			<div className="set-gw-ans">
				{on && instance.answer ? (
					<>
						Answers <span className="mono">*.{zone}</span>
						<Icon name="arrow-right" size="xs" />
						<span className="mono">{instance.answer}</span>
					</>
				) : (
					<span className="dim">
						Names under {zone} are not answered from here.
					</span>
				)}
			</div>
			{note}
			{error ? (
				<p role="alert" className="text-sm text-bad">
					{error}
				</p>
			) : null}
			<div className="set-gw-acts">
				<Button
					size="sm"
					icon="check-circle"
					loading={verifying}
					disabled={!on || verifying}
					onClick={() => void verify()}
				>
					{verifying ? "Verifying…" : "Verify"}
				</Button>
			</div>
			{result ? <VerifyList result={result} /> : null}
			{children ? (
				<>
					<button
						type="button"
						className="set-gw-pt"
						aria-expanded={open}
						onClick={() => setOpen(!open)}
					>
						<Icon name="chevron-down" size="sm" />
						{panelLabel}
					</button>
					{open ? <div className="set-gw-panel">{children}</div> : null}
				</>
			) : null}
		</section>
	);
}
