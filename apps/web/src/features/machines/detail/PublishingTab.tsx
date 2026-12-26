import type { MachineDetail, PublicHostname, PublicTarget } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import "@/features/docker/docker.css";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PublicSignInCard } from "@/features/app-access/PublicSignIn";
import { useWidening } from "@/features/app-access/widening";
import { HostnameDialog } from "@/features/docker/HostnameDialog";
import {
	type HostnameApi,
	HostnameList,
	PrivateOnlyCard,
} from "@/features/docker/HostnameList";
import { useDockerFeatures } from "@/features/docker/queries";
import { TunnelStatusCard } from "@/features/docker/TunnelStatusCard";
import { refreshPublishing, useTunnelStatus } from "@/features/docker/tunnel";
import { messageOf, useFeatureIds } from "@/features/machines/detail/queries";
import {
	WebAddressBlock,
	webAddressKey,
} from "@/features/machines/detail/WebAddressBlock";
import { useMachineHostnames } from "@/features/machines/queries";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/** The list's calls on a machine's public names. Switching one off and removing it can open an app beside its sign-in. */
function useMachineHostnameApi(): HostnameApi {
	const widening = useWidening();
	return {
		test: (id) => trpcClient.machines.hostnames.test.mutate({ id }),
		setEnabled: (id, enabled) =>
			widening((extra) =>
				trpcClient.machines.hostnames.update.mutate({ id, enabled, ...extra }),
			),
		remove: (id) =>
			widening((extra) =>
				trpcClient.machines.hostnames.remove.mutate({ id, ...extra }),
			),
		takeOver: (id) => trpcClient.machines.hostnames.takeOver.mutate({ id }),
	};
}

/** The internal address: the machine's web addresses on the gateway (`WebAddressBlock`, moved here from the Hardware tab). */
function InternalCard({ m }: { m: MachineDetail }) {
	const features = useFeatureIds().data ?? [];
	return (
		<Card
			title={
				<span className="row g8">
					<Icon name="lock" size="sm" />
					Internal address
				</span>
			}
			subtitle="neod's gateway serves these names over HTTPS with the wildcard certificate, on the private network only."
		>
			{features.includes("gateway") ? (
				<WebAddressBlock m={m} />
			) : (
				<p className="help">
					<Icon name="info" size="sm" /> A web address needs the gateway.{" "}
					<NavLink href="/settings/names">Set it up in Settings</NavLink>.
				</p>
			)}
		</Card>
	);
}

/** Shown instead of the public names when there is no Cloudflare to publish through. */
function NoCloudflareCard({ children }: { children: ReactNode }) {
	return (
		<Card
			title={
				<span className="row g8">
					<Icon name="tunnel" size="sm" />
					Public addresses
				</span>
			}
		>
			<p className="help">{children}</p>
			<div className="mt12">
				<Button iconRight="arrow-up-right" asChild>
					<NavLink href="/settings/cloudflare">Set up Cloudflare</NavLink>
				</Button>
			</div>
		</Card>
	);
}

/**
 * Why a public name of this machine answers nothing right now, or null when it is served. The server serves a name only
 * while the machine is running AND reports the address the name was saved with (the old address may belong to another
 * device after a stop or a new lease). Each name has its own pinned address, so the reason is per name.
 */
function notServedReason(
	m: MachineDetail,
	target: PublicTarget | null,
): string | null {
	if (!target) return "not served: it has no target; save it again";
	if (m.state !== "running") return "not served: the machine is not running";
	if (m.ip === null) return "not served: the machine reports no address";
	if (m.ip !== target.host)
		return `not served: the machine now reports ${m.ip}; save the name again`;
	return null;
}

/** A name's target as the list shows it: the pinned address, the port and the scheme. */
const targetText = (h: PublicHostname) =>
	h.target
		? `${h.target.host}:${h.target.port} ${h.target.scheme}`
		: "no target";

/** The Cloudflare Tunnel names of this machine. Each one has its own target on the machine. */
function PublicCard({ m }: { m: MachineDetail }) {
	const queryClient = useQueryClient();
	const features = useDockerFeatures();
	const status = useTunnelStatus(features.tunnel);
	const hostnameApi = useMachineHostnameApi();
	const addresses = useQuery({
		queryKey: webAddressKey(m.name),
		queryFn: () => trpcClient.machines.webAddress.get.query({ name: m.name }),
	});
	// The first web address gives the defaults of a new name. A name does not need a web address: it has its own target.
	const first = addresses.data?.[0] ?? null;
	const defaults = first
		? { port: first.port, scheme: first.scheme, tlsInsecure: first.tlsInsecure }
		: { port: 8080, scheme: "http" as const, tlsInsecure: false };
	const names = useMachineHostnames(
		m.name,
		features.tunnel && status.data?.tunnel !== null,
	);
	const dockerOn = (useFeatureIds().data ?? []).includes("docker");
	const [adding, setAdding] = useState(false);
	const [editing, setEditing] = useState<PublicHostname | null>(null);
	const refresh = () => {
		void refreshPublishing(queryClient, { machine: m.name });
	};
	const dialogMachine = {
		name: m.name,
		running: m.state === "running" && m.ip !== null,
		ip: m.ip,
		defaults,
	};

	if (!features.loaded) return null;
	if (!features.tunnel)
		return (
			<NoCloudflareCard>
				{dockerOn
					? "Cloudflare publishing is turned off on this neod, so this machine cannot get a public address."
					: "Public addresses need Cloudflare publishing, which is part of Docker. Set up Cloudflare and turn Docker on to publish this machine."}
			</NoCloudflareCard>
		);
	if (status.data && !status.data.tunnel)
		return (
			<NoCloudflareCard>
				Cloudflare is not set up yet. Add a token and a tunnel in the settings,
				then publish {m.name} under a name of your own domain.
			</NoCloudflareCard>
		);
	if (names.isLoadingError) {
		return neoCode(names.error) === "UNAVAILABLE" ? (
			<Banner kind="info" title="Public addresses are not available">
				Publishing through Cloudflare is turned off on this neod, so this
				machine has no public addresses. {messageOf(names.error, "")}
			</Banner>
		) : (
			<Banner kind="error" title="Could not read the public addresses">
				{messageOf(names.error)}
			</Banner>
		);
	}

	const hostnames = names.data ?? [];
	return (
		<>
			<TunnelStatusCard />
			<div className="dkr-sec-h">
				<h2>
					Public addresses <span className="count">{hostnames.length}</span>
					<small>for {m.name}</small>
				</h2>
				{hostnames.length ? (
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setAdding(true)}
					>
						Add address
					</Button>
				) : null}
			</div>
			{hostnames.length === 0 ? (
				<PrivateOnlyCard
					text={`${m.name} is not published through the tunnel. It is reachable on its internal address over Tailscale and the LAN.`}
					disabled={false}
					onPublish={() => setAdding(true)}
				/>
			) : (
				<HostnameList
					hostnames={hostnames}
					api={hostnameApi}
					refresh={refresh}
					onEdit={setEditing}
					notServed={(h) => notServedReason(m, h.target)}
					targetLabel="Points at"
					targetOf={targetText}
					ownerKeeps="The machine keeps running."
				/>
			)}
			<PublicSignInCard
				kind="machine"
				hostnames={hostnames}
				refresh={refresh}
			/>
			{adding ? (
				<HostnameDialog
					open
					onOpenChange={(open) => {
						if (!open) {
							setAdding(false);
							refresh();
						}
					}}
					machine={dialogMachine}
					zones={status.data?.zones ?? []}
					suggest={first?.label ?? ""}
				/>
			) : null}
			{editing ? (
				<HostnameDialog
					open
					onOpenChange={(open) => {
						if (!open) {
							setEditing(null);
							refresh();
						}
					}}
					machine={dialogMachine}
					zones={status.data?.zones ?? []}
					edit={editing}
				/>
			) : null}
		</>
	);
}

/** The Publishing tab of a machine: its internal addresses and its public Cloudflare names. */
export function PublishingTab({ m }: { m: MachineDetail }) {
	return (
		<div className="stack-16">
			<InternalCard m={m} />
			<PublicCard m={m} />
			<details className="dkr-details">
				<summary>
					<Icon name="chevron-right" size="sm" />
					How a request reaches this machine
				</summary>
				<p className="help">
					Private names go browser, gateway, machine over the private network.
					Public addresses go browser, Cloudflare, the tunnel, the machine's
					address and port of that name. No inbound ports are opened on your
					router.
				</p>
			</details>
		</div>
	);
}
