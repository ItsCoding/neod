import type { GitAccessResult } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";

export type HostKeyAsk = NonNullable<GitAccessResult["hostKey"]>;

/**
 * The question behind an ssh "Test access" of a host neo has not seen: true only when the answer carries a host key that
 * is not known yet. A key that CHANGED has `known: true` (and a failed answer), so it never asks.
 */
export const needsHostKeyConfirm = (
	result: Pick<GitAccessResult, "ok" | "hostKey">,
): result is { ok: false; hostKey: HostKeyAsk } =>
	!result.ok && result.hostKey !== undefined && !result.hostKey.known;

const shownFingerprints = (hostKey: HostKeyAsk): string[] =>
	hostKey.fingerprints && hostKey.fingerprints.length > 0
		? hostKey.fingerprints
		: [hostKey.fingerprint];

const GITHUB_PAGE =
	"docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints";

/**
 * Trust on first use for an ssh git host: shows the host and the fingerprints it offered and waits for an explicit click.
 * `onConfirm` gets exactly the fingerprints on screen and re-sends the access test with `trustHost: true` and those as
 * `trustFingerprints` (the server records a key only if it still offers nothing else); nothing is trusted before the click.
 * A key that changed between the two scans (`changedSinceSeen`) is a warning sign: there is no trust button then, only
 * `onRetest`, a plain test that scans again and shows what is offered, trusting nothing.
 */
export function HostKeyConfirm({
	hostKey,
	busy,
	onConfirm,
	onRetest,
}: {
	hostKey: HostKeyAsk;
	busy: boolean;
	onConfirm: (shown: string[]) => void;
	onRetest: () => void;
}) {
	const name = hostKey.host ?? "this server";
	const fingerprints = shownFingerprints(hostKey);
	return (
		<div className="stack-8" data-testid="host-key-confirm">
			{hostKey.changedSinceSeen ? (
				<Banner
					kind="error"
					title={`The host key of ${name} changed since you looked`}
					action={
						<Button size="sm" loading={busy} onClick={onRetest}>
							Test again
						</Button>
					}
				>
					A host key that changes within seconds can mean someone is in the way.
					Nothing was trusted. Test again to see what the server offers now.
				</Banner>
			) : (
				<Banner
					kind="warn"
					title={`Confirm the host key of ${name}`}
					action={
						<Button
							size="sm"
							loading={busy}
							onClick={() => onConfirm(fingerprints)}
						>
							Trust this host key and test again
						</Button>
					}
				>
					neod has not connected to this server before. Compare the fingerprints
					below with the ones your git provider publishes and trust them only if
					they are the same.
				</Banner>
			)}
			<ul className="mono" aria-label={`Host key fingerprints of ${name}`}>
				{fingerprints.map((fp) => (
					<li key={fp}>{fp}</li>
				))}
			</ul>
			{name === "github.com" ? (
				<p className="help">
					GitHub publishes its fingerprints at{" "}
					<span className="mono">{GITHUB_PAGE}</span>.
				</p>
			) : null}
		</div>
	);
}
