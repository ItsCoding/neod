import type { AssistantLeaveView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/errors";
import { formatDateTime, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { accessKey, useEndLeave, useLeaves } from "./app-access";

/** "Access to apps": what the Assistant was let into in the last 30 days, and what it asked there. */
export function AppAccessPane() {
	const leaves = useLeaves();
	const { end, busy, error } = useEndLeave();
	return (
		<div className="asst-pane">
			<div className="asst-pane-scroll scroll-thin">
				<div className="asst-pane-col">
					{error ? (
						<Banner kind="error" title="Not ended">
							{error}
						</Banner>
					) : null}
					{leaves.isError ? (
						<Banner kind="error" title="Could not read the access to apps">
							{errorText(leaves.error, "Try again.")}
						</Banner>
					) : leaves.data?.length === 0 ? (
						<p className="asst-pane-hint">
							The Assistant has not been given an app.
						</p>
					) : (
						leaves.data?.map((l) => (
							<Leave key={l.id} leave={l} busy={busy} onEnd={() => end(l.id)} />
						))
					)}
				</div>
			</div>
		</div>
	);
}

function Leave({
	leave,
	busy,
	onEnd,
}: {
	leave: AssistantLeaveView;
	busy: boolean;
	onEnd: () => Promise<void>;
}) {
	const [open, setOpen] = useState(false);
	const asked = useQuery({
		queryKey: [...accessKey, "log", leave.id],
		queryFn: () =>
			trpcClient.network.gateway.assistant.log.query({ id: leave.id }),
		enabled: open,
	});
	return (
		<section className="asst-pane-card" aria-label={leave.name}>
			<div className="asst-pane-ch">
				<b>{leave.name}</b>
				<span className="grow" />
				<span className={`badge badge-${leave.running ? "warn" : "neutral"}`}>
					{leave.running ? "Running" : "Ended"}
				</span>
			</div>
			<p className="asst-ac-line">
				<span className="mono">{leave.host}</span> ·{" "}
				{formatDateTime(leave.createdAt)} to{" "}
				{formatTime(leave.endedAt ?? leave.expiresAt)}
			</p>
			<div className="asst-ac-acts">
				<Button
					size="sm"
					aria-expanded={open}
					aria-label={`What the Assistant asked in ${leave.name}`}
					onClick={() => setOpen((v) => !v)}
				>
					What the Assistant asked ({leave.requests})
				</Button>
				{leave.running ? (
					<Button
						size="sm"
						disabled={busy}
						aria-label={`End ${leave.name}`}
						onClick={() => void onEnd()}
					>
						End
					</Button>
				) : null}
			</div>
			{open ? (
				asked.isError ? (
					<p className="asst-ac-line" role="alert">
						{errorText(asked.error, "Could not read what was asked.")}
					</p>
				) : (
					<ul className="asst-ac-log">
						{asked.data?.map((r, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: two requests can be alike; the list only grows at its end
							<li key={i} className="asst-ac-row">
								<span>{formatTime(r.at)}</span>
								<span className="asst-ac-what mono">
									{r.method} {r.path}
								</span>
								<span>{r.status ?? "No answer"}</span>
							</li>
						))}
					</ul>
				)
			) : null}
		</section>
	);
}
