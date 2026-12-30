import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { type Followed, letGo, useFollowed } from "./following";
import { usePowerStatus } from "./queries";
import "./power.css";

/** How often the page asks whether the server is back; after a switch-off nobody waits for it. */
export const HEALTH_POLL_MS = 2000;
export const OFF_POLL_MS = 10_000;
/** After this long without an answer the page says what to check. */
export const HINT_AFTER_MS = 5 * 60_000;
/** A server on its way down may take a connection and never answer. */
const ANSWER_MS = 5000;

/** Opens this page again, or another one of this address in its place. */
type Reload = (to?: string) => void;
const reloadPage: Reload = (to) =>
	to ? window.location.replace(to) : window.location.reload();

/**
 * Who answers at this address now. `same`: the neod that is about to go. `new`: one that was started since. `locked`: the unlock page
 * of an encrypted server, which knows no `/healthz` and says 404 or 405; neod itself never does. `away`: nobody, or a gateway with
 * nothing behind it.
 */
async function whoAnswers(
	before: string | null,
	wentAway: boolean,
): Promise<"same" | "new" | "locked" | "away"> {
	try {
		const answer = await fetch("/healthz", {
			cache: "no-store",
			signal: AbortSignal.timeout(ANSWER_MS),
		});
		if (answer.status === 404 || answer.status === 405) return "locked";
		if (!answer.ok) return "away";
		const { instance } = (await answer.json()) as { instance?: unknown };
		// without a name to compare, only an answer after a silence is another one
		if (before === null) return wentAway ? "new" : "same";
		return instance === before ? "same" : "new";
	} catch {
		return "away";
	}
}

/** Where the password is typed, from where the owner is. */
function UnlockHere({ unlock }: { unlock: NonNullable<Followed["unlock"]> }) {
	const remote = useAccess()?.network === "tailscale";
	return (
		<Banner kind="warn" title="It waits for the password of its system disk">
			{remote && unlock.node ? (
				<>
					From here only through the Tailscale device <code>{unlock.node}</code>
					.
				</>
			) : remote ? (
				"The unlock page answers only in the home network."
			) : (
				<>
					{unlock.page ? (
						<>
							<a href={unlock.page}>Open the unlock page</a> at{" "}
							<code>{unlock.page}</code>. If that does not answer, use the
							server's own screen.
						</>
					) : (
						"Type it at the server's own screen, or over ssh if you set that up."
					)}
					{unlock.node ? (
						<>
							{" "}
							From elsewhere it answers only as the Tailscale device{" "}
							<code>{unlock.node}</code>.
						</>
					) : null}
				</>
			)}
		</Banner>
	);
}

/**
 * Covers the page while this server is off or restarts: nothing on it would work. It ends with a reload, as soon as another neod answers
 * or the unlock page does. That page is at the same address, so whoever stays here would never see it.
 */
export function HostPowerOverlay({
	followed,
	reload = reloadPage,
}: {
	followed: Followed;
	reload?: Reload;
}) {
	const { name, action, instance, where, unlock } = followed;
	const off = action === "poweroff";
	const [away, setAway] = useState(false);
	const [slow, setSlow] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const before = useRef(instance);
	before.current = instance;

	useEffect(() => box.current?.focus(), []);
	useEffect(() => {
		let wentAway = false;
		let asking = false;
		let done = false;
		const ask = async () => {
			if (asking || done) return;
			asking = true;
			const who = await whoAnswers(before.current, wentAway);
			asking = false;
			if (done) return;
			if (who === "away") {
				wentAway = true;
				setAway(true);
			} else if (who !== "same") {
				done = true;
				// the unlock page is at the root and nowhere else
				if (who === "locked") reload("/");
				else reload();
			}
		};
		// until it is gone, a switch-off is looked at as often: the page says when it is off
		let next: ReturnType<typeof setTimeout>;
		const again = () => {
			next = setTimeout(
				() => void ask().finally(() => !done && again()),
				off && wentAway ? OFF_POLL_MS : HEALTH_POLL_MS,
			);
		};
		again();
		const hint = setTimeout(() => setSlow(true), HINT_AFTER_MS);
		return () => {
			done = true;
			clearTimeout(next);
			clearTimeout(hint);
		};
	}, [off, reload]);

	const title = !off
		? `${name} is restarting`
		: away
			? `${name} is off`
			: `${name} is switching off`;
	return createPortal(
		<div
			ref={box}
			className="pw-cover"
			role="alertdialog"
			aria-modal="true"
			aria-labelledby="pw-cover-title"
			aria-describedby="pw-cover-text"
			tabIndex={-1}
		>
			<div className="stack-16">
				<div>
					<Icon
						name={off && away ? "power" : "loader"}
						size="xl"
						spin={!(off && away)}
					/>
				</div>
				<h2 id="pw-cover-title">{title}</h2>
				<div id="pw-cover-text" className="stack-16" role="status">
					<p className="dim">
						{off
							? (where ?? "Someone has to press its power button.")
							: unlock
								? "It does not answer for a few minutes, and then waits for its password."
								: "It does not answer for a few minutes. This page opens again by itself when it is back."}
					</p>
					{unlock && !off && away ? <UnlockHere unlock={unlock} /> : null}
				</div>
				{slow && !off ? (
					<Banner kind="warn" title="This is taking longer than usual">
						Check that the server has power and is connected to the network. If
						it started but neod does not answer, sign in at the server and run{" "}
						<code>systemctl status neo</code>.
					</Banner>
				) : null}
			</div>
		</div>,
		document.body,
	);
}

/** Once in the whole page, beside the apps: shows the cover when a followed run has told this server to stop. */
export function HostPowerWatch({ reload = reloadPage }: { reload?: Reload }) {
	const followed = useFollowed();
	return followed ? (
		<Watching key={followed.id} followed={followed} reload={reload} />
	) : null;
}

function Watching({
	followed,
	reload,
}: {
	followed: Followed;
	reload: Reload;
}) {
	const toast = useToast();
	const status = usePowerStatus({ always: true });
	const run =
		status.data?.run?.id === followed.id ? status.data.run : undefined;
	// told to stop, or silent in the middle of it
	const covered =
		run?.state === "running" && (run.phase === "host" || status.isError);
	const wasCovered = useRef(false);
	if (covered) wasCovered.current = true;
	const over = run !== undefined && run.state !== "running";
	useEffect(() => {
		if (!over || !run) return;
		// another neod tells how it went: this page is of the one before
		if (run.state === "done") return reload();
		// it stayed on: the cover goes, and says why
		if (wasCovered.current) toast(run.text, { kind: "error" });
		letGo(followed.id);
	}, [over, run, followed.id, toast, reload]);
	return covered ? (
		<HostPowerOverlay followed={followed} reload={reload} />
	) : null;
}
