import type { HostTimeView } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { trpcClient } from "@/lib/trpc";

/** How often the dialog asks whether neod is back, and after how long it says what to do. */
export const ASK_EVERY_MS = 1000;
export const SLOW_AFTER_MS = 60_000;

/**
 * Stays over the page while neod restarts after a new zone or name. It asks `host.time.get` until the answer comes from
 * another neod process than the one that was running, and then hands that answer over.
 */
export function Restarting({
	replaces,
	onBack,
	children,
}: {
	/** `running.id` of the neod that goes away. */
	replaces: string;
	onBack: (view: HostTimeView) => void;
	children?: React.ReactNode;
}) {
	const [slow, setSlow] = useState(false);
	// the newest callback, without starting the wait again
	const back = useRef(onBack);
	back.current = onBack;
	useEffect(() => {
		let done = false;
		let asking = false;
		const ask = async () => {
			if (asking || done) return;
			asking = true;
			try {
				const view = await trpcClient.host.time.get.query();
				if (!done && view.running.id !== replaces) {
					done = true;
					back.current(view);
				}
			} catch {
				// away: asked again in a moment
			} finally {
				asking = false;
			}
		};
		const poll = setInterval(() => void ask(), ASK_EVERY_MS);
		const hint = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
		return () => {
			done = true;
			clearInterval(poll);
			clearTimeout(hint);
		};
	}, [replaces]);
	return (
		<Dialog
			open
			persistent
			title="neod is restarting"
			icon="refresh"
			size="sm"
			footer={
				slow ? (
					<Button onClick={() => window.location.reload()}>Reload</Button>
				) : undefined
			}
		>
			<div className="dt-restart" role="status">
				<Icon name="loader" spin />
				<p>
					This takes about 10 seconds. Terminal sessions keep running. This page
					connects again by itself.
				</p>
			</div>
			{children}
			{slow ? (
				<Banner kind="warn" title="This is taking longer than usual">
					Reload the page. If it does not open, run{" "}
					<code>systemctl status neo</code> on the server.
				</Banner>
			) : null}
		</Dialog>
	);
}
