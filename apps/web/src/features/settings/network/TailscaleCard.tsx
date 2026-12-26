import { normalizeAdvertiseRoute, type TailscaleStatus } from "@neo/shared";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { SectionHead } from "@/components/ui/page-header";
import { Status } from "@/components/ui/status-dot";
import { FullAccessOnly, useViewLevel } from "@/features/access/FullAccessOnly";
import { useSetAdvertisedRoutes } from "./queries";

const STATE: Record<
	TailscaleStatus["backend"],
	{ kind: "running" | "warn" | "stopped" | "error"; text: string }
> = {
	running: { kind: "running", text: "Connected" },
	"needs-login": { kind: "warn", text: "Not logged in" },
	stopped: { kind: "stopped", text: "Stopped" },
	starting: { kind: "warn", text: "Starting" },
	"no-state": { kind: "warn", text: "Not set up" },
	unknown: { kind: "error", text: "Unknown" },
};

/**
 * The subnet routes peers advertise. Not accepted: a warning with the command the owner runs (neo never runs it). Accepted:
 * the routes as information. Unknown (`acceptRoutes` null): nothing, the routes are not shown as accepted or refused.
 */
function RoutesNotice({ status }: { status: TailscaleStatus }) {
	const peers = status.advertisedByPeers;
	if (peers.length === 0 || status.acceptRoutes === null) return null;
	const rows = peers.flatMap((peer) =>
		peer.routes.map((route) => ({
			key: `${peer.peer} ${route.cidr}`,
			peer: peer.peer,
			cidr: route.cidr,
			overlaps: route.overlaps,
		})),
	);
	if (status.acceptRoutes) {
		return (
			<Banner kind="info" title="Reachable through the tailnet">
				<ul className="t13">
					{rows.map((row) => (
						<li key={row.key}>
							{`${row.cidr} via ${row.peer}`}
							{row.overlaps.length > 0
								? ` (overlaps with ${row.overlaps.join(", ")}: local access may break)`
								: ""}
						</li>
					))}
				</ul>
			</Banner>
		);
	}
	return (
		<Banner kind="warn" title="Subnet routes are advertised but not accepted">
			<ul className="t13">
				{rows.map((row) => (
					<li key={row.key}>
						{`${row.peer} advertises ${row.cidr}`}
						{row.overlaps.length > 0
							? ` - overlaps with ${row.overlaps.join(", ")}, so accepting it would break local access`
							: ""}
					</li>
				))}
			</ul>
			<p>To accept them, run this on the host:</p>
			<CodeBlock
				code="sudo tailscale set --accept-routes"
				lang="sh"
				title="On the host"
			/>
			<p>
				Stacks reach these routes only with LAN access (Stack &gt; Publishing).
				A route that overlaps the LAN, the Docker pools (172.20.0.0/14,
				172.30.0.0/16) or the libvirt network must not be accepted blindly.
			</p>
		</Banner>
	);
}

const ADMIN_URL = "https://login.tailscale.com/admin/machines";

/**
 * The routes this host advertises to the tailnet: one row each (approved or waiting for approval in the Tailscale admin
 * console), an input to add one, a button to remove one. Every change sends the whole list and the list it was built from;
 * the server and the root helper check it again. A save replaces the whole list in Tailscale, so the controls are only
 * there when the list is known and holds nothing neo does not manage (an exit node, IPv6 or other entries): those are
 * shown read-only.
 */
function AdvertisedRoutes({ status }: { status: TailscaleStatus }) {
	const { save, pending, error: failure } = useSetAdvertisedRoutes();
	const [text, setText] = useState("");
	const [inputError, setInputError] = useState<string>();
	const [removing, setRemoving] = useState<string>();
	const cidrs = status.advertised.map((route) => route.cidr);
	const locked = status.advertisedExitNode || status.advertisedOther.length > 0;

	if (!status.advertisedKnown)
		return (
			<div className="set-ts-routes">
				<h3>Routes this host offers to the tailnet</h3>
				<p className="dim t13">
					neod could not read the routes Tailscale advertises right now, so it
					does not change them. It looks again every few seconds.
				</p>
			</div>
		);

	const add = (event: FormEvent) => {
		event.preventDefault();
		setInputError(undefined);
		const route = normalizeAdvertiseRoute(text);
		if (!route.ok) {
			setInputError(route.reason);
			return;
		}
		if (cidrs.includes(route.cidr)) {
			setInputError(`${route.cidr} is already in the list`);
			return;
		}
		void save([...cidrs, route.cidr], cidrs).then((ok) => {
			if (ok) setText("");
		});
	};
	// In the confirm dialog: a refused save is thrown to it, so it stays open with the reason.
	const remove = (cidr: string) =>
		save(
			cidrs.filter((c) => c !== cidr),
			cidrs,
			{ rethrow: true },
		);

	return (
		<div className="set-ts-routes">
			<h3>Routes this host offers to the tailnet</h3>
			{status.advertised.length === 0 ? (
				<p className="dim t13">
					{status.advertisedExitNode || status.advertisedOther.length > 0
						? "This host offers no routes that neod manages."
						: "This host offers no routes."}
				</p>
			) : (
				<ul className="set-ts-list">
					{status.advertised.map((route) => (
						<li key={route.cidr} className="set-ts-row">
							<span className="mono">{route.cidr}</span>
							{route.approved ? (
								<Status kind="running">Approved</Status>
							) : (
								<>
									<Status kind="warn">Waiting for approval</Status>
									<a href={ADMIN_URL} target="_blank" rel="noreferrer">
										Tailscale admin
									</a>
								</>
							)}
							{locked ? null : (
								<Button
									size="sm"
									variant="ghost"
									iconOnly
									icon="x"
									className="set-ts-rm"
									aria-label={`Remove ${route.cidr}`}
									disabled={pending}
									onClick={() => setRemoving(route.cidr)}
								/>
							)}
							{route.problem ? (
								<p className="warn-t set-ts-problem">{route.problem}</p>
							) : null}
						</li>
					))}
				</ul>
			)}
			{status.advertisedOther.length > 0 ? (
				<>
					<p className="dim t13">
						Also advertised, set outside neod; neod leaves them:
					</p>
					<ul className="set-ts-list" aria-label="Routes set outside neod">
						{status.advertisedOther.map((entry) => (
							<li key={entry} className="set-ts-row">
								<span className="mono">{entry}</span>
							</li>
						))}
					</ul>
				</>
			) : null}
			{status.advertisedExitNode ? (
				<p className="dim t13">
					This host is also set up as an exit node (a default route), which is
					not managed by neod.
				</p>
			) : null}
			{failure ? <Banner kind="error">{failure}</Banner> : null}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setRemoving(undefined);
					}}
					title={`Remove ${removing}?`}
					message={`neod stops offering ${removing} to the tailnet. Devices that use this host to reach it lose that way in, and if you are away from home you may lose your own way in. Add the route again to get it back.`}
					confirmLabel="Remove route"
					danger
					onConfirm={async () => {
						await remove(removing);
					}}
				/>
			) : null}
			{locked ? (
				<Banner kind="info" title="neod does not change the routes">
					Saving replaces the whole list in Tailscale, which would drop what is
					set outside neod. Change it on the host with{" "}
					<code className="mono">
						sudo tailscale set --advertise-routes=...
					</code>
					, then these controls come back.
				</Banner>
			) : (
				<>
					<form className="set-ts-add" onSubmit={add} noValidate>
						<Field error={inputError}>
							<Input
								aria-label="Route to offer"
								mono
								placeholder="192.168.1.35 or 192.168.1.32/29"
								value={text}
								invalid={inputError !== undefined}
								onChange={(event) => setText(event.target.value)}
							/>
						</Field>
						<Button
							type="submit"
							variant="primary"
							loading={pending}
							disabled={pending || text.trim() === ""}
						>
							Add
						</Button>
					</form>
					<p className="dim t13">
						{`Only addresses inside the LAN ${status.lanCidr ?? "(not known)"}. Who in the tailnet may use them is set by the tailnet's access rules (ACLs). A new route needs approval in the Tailscale admin console unless autoApprovers cover it.`}
					</p>
				</>
			)}
		</div>
	);
}

/** neo never logs in to Tailscale or changes the tailnet, except for the routes this host advertises. */
export function TailscaleCard({ status }: { status: TailscaleStatus }) {
	// the login link joins this host to an account: it takes full access
	const withheld = useViewLevel("publishing");
	const state = STATE[status.backend];
	return (
		<section aria-label="Tailscale">
			<SectionHead
				title="Tailscale"
				desc="Reaches this host from anywhere on your tailnet. neod reads its state and sets the routes this host offers."
			/>
			{!status.installed ? (
				<Banner kind="warn" title="Tailscale is not installed">
					Install it with the neod installer (without --no-tailscale), then log
					in.
				</Banner>
			) : (
				<div className="card card-b">
					<Kv
						compact
						items={[
							{
								k: "State",
								value: <Status kind={state.kind}>{state.text}</Status>,
							},
							...(status.ipv4
								? [
										{
											k: "Address",
											value: status.ipv4,
											mono: true,
											copy: status.ipv4,
										},
									]
								: []),
							...(status.tailnet
								? [{ k: "Tailnet", value: status.tailnet, mono: true }]
								: []),
							...(status.dnsName
								? [{ k: "Name", value: status.dnsName, mono: true }]
								: []),
							...(status.version
								? [{ k: "Version", value: status.version, mono: true }]
								: []),
						]}
					/>
					{status.backend === "needs-login" || status.backend === "stopped" ? (
						<Banner kind="info" title="Log in to Tailscale">
							On the host, run <code className="mono">sudo tailscale up</code>{" "}
							and open the link it prints.
							{status.authUrl ? (
								<>
									{" "}
									Login link:{" "}
									<a
										href={status.authUrl}
										rel="noreferrer noopener"
										target="_blank"
									>
										{status.authUrl}
									</a>
								</>
							) : null}
							{withheld && !status.authUrl ? (
								<FullAccessOnly>
									The login link is shown only with full access.
								</FullAccessOnly>
							) : null}
						</Banner>
					) : null}
					{status.health.length > 0 ? (
						<ul className="muted t13">
							{status.health.map((line) => (
								<li key={line}>{line}</li>
							))}
						</ul>
					) : null}
					<RoutesNotice status={status} />
					{status.backend === "running" ? (
						<AdvertisedRoutes status={status} />
					) : null}
				</div>
			)}
		</section>
	);
}
