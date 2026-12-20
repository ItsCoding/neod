import { type DnsStatus, DnsUpstream } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";
import { Status } from "@/components/ui/status-dot";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { DnsModePanel } from "./DnsModePanel";
import { PublicWildcardDialog } from "./PublicWildcardDialog";
import { dnsKey } from "./queries";
import { RouterGuide } from "./RouterGuide";

const parseList = (text: string): string[] =>
	text
		.split(/[\s,]+/)
		.map((part) => part.trim())
		.filter(Boolean);

/** The upstream resolvers the LAN DNS forwards to: shown, editable, resettable to the host's own. */
function Upstreams({ status }: { status: DnsStatus }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const { upstreams, effective } = status.lanSettings;
	const [editing, setEditing] = useState(false);
	const [text, setText] = useState("");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const save = async (list: string[]) => {
		setError(undefined);
		const bad = list.find((u) => !DnsUpstream.safeParse(u).success);
		if (bad) {
			setError(`${bad} is not an address a resolver can be reached at.`);
			return;
		}
		if (list.length > 4) {
			setError("At most four resolvers.");
			return;
		}
		setBusy(true);
		try {
			await retryAfterConfirm(() =>
				trpcClient.network.dns.lan.update.mutate({ upstreams: list }),
			);
			await queryClient.invalidateQueries({ queryKey: dnsKey });
			setEditing(false);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="set-gw-up">
			<div className="muted t13">
				Other names go to: <span className="mono">{effective.join(", ")}</span>
				{upstreams.length === 0 ? " (this host's own resolvers)" : null}
			</div>
			{editing ? (
				<div className="set-gw-upedit">
					<Input
						aria-label="Upstream resolvers"
						mono
						placeholder="192.168.1.1, 9.9.9.9"
						value={text}
						onChange={(event) => setText(event.target.value)}
					/>
					<div className="set-gw-acts">
						<Button
							size="sm"
							variant="primary"
							loading={busy}
							disabled={busy}
							onClick={() => void save(parseList(text))}
						>
							Save
						</Button>
						<Button size="sm" disabled={busy} onClick={() => void save([])}>
							Use this host's resolvers
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={() => setEditing(false)}
						>
							Cancel
						</Button>
					</div>
				</div>
			) : (
				<Button
					size="sm"
					variant="ghost"
					onClick={() => {
						setText(upstreams.join(", "));
						setEditing(true);
					}}
				>
					Change resolvers
				</Button>
			)}
			{error ? (
				<p role="alert" className="text-sm text-bad">
					{error}
				</p>
			) : null}
		</div>
	);
}

/** The public wildcard fallback: its state and the button that opens the confirmation. */
function Wildcard({
	status,
	zone,
	lanIp,
}: {
	status: DnsStatus;
	zone: string;
	lanIp: string | null;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const on = status.lanSettings.publicWildcard;
	const [dialog, setDialog] = useState(false);
	const [error, setError] = useState<string>();

	const confirm = async () => {
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.network.dns.publicWildcard.set.mutate({ enabled: !on }),
			);
			await queryClient.invalidateQueries({ queryKey: dnsKey });
			setDialog(false);
		} catch (cause) {
			setDialog(false);
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		}
	};

	return (
		<div className="set-gw-wc">
			{on ? (
				<Status kind="warn">
					Public wildcard on: <span className="mono">*.{zone}</span> is a public
					record
				</Status>
			) : (
				<div className="muted t13">
					If your router cannot forward the zone, a public wildcard record can
					stand in for it.
				</div>
			)}
			<Button size="sm" variant="ghost" onClick={() => setDialog(true)}>
				{on
					? "Turn off the public wildcard…"
					: "Use a public wildcard instead…"}
			</Button>
			{error ? (
				<p role="alert" className="text-sm text-bad">
					{error}
				</p>
			) : null}
			{dialog ? (
				<PublicWildcardDialog
					enabling={!on}
					zone={zone}
					lanIp={lanIp}
					onConfirm={confirm}
					onClose={() => setDialog(false)}
				/>
			) : null}
		</div>
	);
}

/** LAN mode: the switch, status and Verify, the upstreams, the public wildcard fallback and the router guide. */
export function LanPanel({
	status,
	zone,
	lanIp,
}: {
	status: DnsStatus;
	zone: string;
	lanIp: string | null;
}) {
	return (
		<DnsModePanel
			mode="lan"
			title="LAN mode"
			desc="Devices on your home network without Tailscale"
			icon="network"
			instance={status.lan}
			zone={zone}
			panelLabel="Set up your router"
			note={
				<>
					<Upstreams status={status} />
					<Wildcard status={status} zone={zone} lanIp={lanIp} />
				</>
			}
		>
			<RouterGuide />
		</DnsModePanel>
	);
}
