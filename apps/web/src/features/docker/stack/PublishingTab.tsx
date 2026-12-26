import {
	BOX_TEXT,
	type Exposure,
	type InternalName,
	type InternalUpdateInput,
	type PublicHostname,
	type RouteCheck,
	SetDirectInput,
	type StackDetail,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { BoxNote } from "@/components/BoxNote";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Switch } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { PublicSignInCard } from "@/features/app-access/PublicSignIn";
import { useWidening } from "@/features/app-access/widening";
import { formatAgo, hostOf } from "@/features/docker/format";
import { HostnameDialog } from "@/features/docker/HostnameDialog";
import {
	type HostnameApi,
	HostnameList,
	PrivateOnlyCard,
} from "@/features/docker/HostnameList";
import {
	accessText,
	InternalNameDialog,
	suggestLabel,
} from "@/features/docker/InternalNameDialog";
import {
	stackDetailKey,
	stacksKey,
	useDockerFeatures,
} from "@/features/docker/queries";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { stackBox } from "@/features/docker/stack-box";
import { TunnelStatusCard } from "@/features/docker/TunnelStatusCard";
import { isDatabasePort, serviceTargets } from "@/features/docker/targets";
import {
	pendingNames,
	pollWhileUnsettled,
	publishingKey,
	refreshPublishing,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { messageOf } from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import {
	DesktopAccess,
	OpenInDesktop,
} from "@/features/services/DesktopAccess";
import { servicesKey, useServiceFeatures } from "@/features/services/queries";
import { RefreshIconButton } from "@/features/services/RefreshIcon";
import { copyText } from "@/lib/hooks";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useRefreshWhenDone } from "@/lib/use-watch-job";

/**
 * The switch of a stack's one direct port on the LAN: of this server, or of the other box the stack is on. On another box
 * it is the only way in, so the port can be chosen there: its own may be taken by another app of that box.
 */
function DirectPortSwitch({
	stack,
	exposure,
	note,
	box,
}: {
	stack: StackDetail;
	exposure: Exposure;
	note: string;
	/** The name of the other box the stack is on. */
	box?: string | undefined;
}) {
	const widening = useWidening();
	const targets = serviceTargets(stack.services);
	// on another box the port is opened with no choice of service: not a database's while the file has another
	const first =
		(box
			? targets.find((t) => !isDatabasePort(t, stack.services))
			: undefined) ?? targets[0];
	const settled = [
		publishingKey(stack.name),
		stackDetailKey(stack.name),
		stacksKey,
		servicesKey,
	];
	/** What the port field holds; null until it is typed in. */
	const [typed, setTyped] = useState<string | null>(null);
	const inside = exposure.direct?.containerPort ?? first?.port;
	const proposed =
		exposure.direct?.hostPort ??
		(inside === undefined || inside >= 1024 ? inside : 8000 + inside);
	const field = typed ?? String(proposed ?? "");
	const wanted = SetDirectInput.shape.hostPort.safeParse(
		/^\d+$/.test(field) ? Number(field) : Number.NaN,
	);
	// a port that is on can be changed or switched off, also when the file has stopped naming one
	const none = first === undefined && !(box && exposure.direct);
	const bad = box !== undefined && !none && !wanted.success;
	const setDirect = useOptimisticMutation<unknown, boolean>({
		updates: [
			{
				queryKey: publishingKey(stack.name),
				updater: (current: Exposure, enabled) => ({
					...current,
					direct: current.direct ? { ...current.direct, enabled } : null,
				}),
			},
		],
		invalidate: settled,
		errorTitle: box
			? `Could not change direct port access of ${stack.name} on ${box}`
			: "Could not change direct port access",
		mutationFn: async (enabled: boolean) => {
			const t = exposure.direct
				? {
						service: exposure.direct.service,
						port: exposure.direct.containerPort,
					}
				: first
					? { service: first.service, port: first.port }
					: null;
			if (!t) throw new Error("No service listens on a port.");
			return widening((extra) =>
				trpcClient.stacks.publishing.setDirect.mutate({
					...extra,
					name: stack.name,
					id: stack.id,
					enabled,
					service: t.service,
					containerPort: t.port,
					// The service's own port, as the compose file states it (a fixed 8080 is neo's own, on this server).
					hostPort:
						box && wanted.success
							? wanted.data
							: (exposure.direct?.hostPort ?? t.port),
				}),
			);
		},
	});
	/** What the switch shows while its call runs: the value that was asked for. */
	const direct = setDirect.isPending
		? setDirect.variables
		: (exposure.direct?.enabled ?? false);
	const toggle = (
		<Switch
			label="Direct port access"
			desc={
				exposure.direct
					? box && exposure.pendingDeploy
						? `Opens ${exposure.direct.url} on the LAN address only, with the next deploy. ${note}`
						: `Publishes ${exposure.direct.url} on the LAN address only. ${note}`
					: first === undefined
						? "No service in the compose file names a port. Add one (ports or expose) to turn this on."
						: `Publishes one port on the LAN address only. ${note}`
			}
			checked={direct}
			disabled={none || setDirect.isPending || (bad && !direct)}
			onChange={(e) => setDirect.mutate(e.target.checked)}
		/>
	);
	if (!box || none) return toggle;
	const changed =
		exposure.direct !== null &&
		wanted.success &&
		wanted.data !== exposure.direct.hostPort;
	return (
		<>
			{toggle}
			<Field
				label={`Port on ${box}`}
				htmlFor="direct-port"
				error={bad ? "Use a port from 1024 to 65535." : undefined}
			>
				<div className="row g8">
					<Input
						id="direct-port"
						mono
						inputMode="numeric"
						value={field}
						invalid={bad}
						onChange={(e) => setTyped(e.target.value.trim())}
					/>
					{changed ? (
						<Button
							size="sm"
							loading={setDirect.isPending}
							onClick={() => setDirect.mutate(true)}
						>
							Use port {field}
						</Button>
					) : null}
				</div>
			</Field>
		</>
	);
}

/** Publishing of a stack on another box: there are no web addresses for it yet, only its direct port. */
function BoxPublishing({
	stack,
	exposure,
}: {
	stack: StackDetail;
	exposure: Exposure;
}) {
	const boxes = useMachineBoxes();
	const far = stackBox(stack, boxes);
	const name = far?.name ?? "another computer";
	const address = far?.box?.address;
	const [redeploy, setRedeploy] = useState(false);
	const enabled = exposure.direct?.enabled ? exposure.direct : null;
	// open only once a deploy has opened it: until then nothing answers there
	const open = !exposure.pendingDeploy && stack.deployedRev !== null;
	const text = BOX_TEXT.web(
		name,
		address ?? "",
		address === undefined || !open ? null : (enabled?.hostPort ?? null),
	);
	return (
		<Card title="Web addresses">
			<div className="stack-16">
				<BoxNote>{text}</BoxNote>
				{exposure.pendingDeploy ? (
					// the wrapper puts the button under the text on a phone
					<div className="bx-away">
						<Banner
							kind="warn"
							title={
								enabled
									? `Port ${enabled.hostPort} opens with the next deploy`
									: "The direct port changes with the next deploy"
							}
							action={
								<Button
									size="sm"
									icon="rocket"
									disabled={stack.busy !== null}
									disabledReason={far?.away}
									onClick={() => setRedeploy(true)}
								>
									Redeploy
								</Button>
							}
						>
							{enabled
								? `Until then ${stack.name} is not reached on it.`
								: "A port that was opened before stays open until then."}
						</Banner>
					</div>
				) : null}
				<DirectPortSwitch
					stack={stack}
					exposure={exposure}
					box={name}
					note={`It is how this app on ${name} is reached.`}
				/>
				<Switch
					label="Containers may reach devices on the LAN"
					desc={BOX_TEXT.lan(name)}
					checked={false}
					disabled
					onChange={() => {}}
				/>
			</div>
			{redeploy ? (
				<DeployDialog name={stack.name} open onOpenChange={setRedeploy} />
			) : null}
		</Card>
	);
}

/** The address is shown whole: it may run over more than one line. */
const WHOLE_NAME = {
	height: "auto",
	minHeight: 34,
	paddingBlock: 6,
	textAlign: "left",
} as const;

/**
 * The internal names of a stack: each one is its own gateway route with its own label, target, access and desktop switch.
 * Empty state: no name yet, the add button says what it is for.
 */
function InternalCard({
	stack,
	exposure,
}: {
	stack: StackDetail;
	exposure: Exposure;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const widening = useWidening();
	const desktop = useServiceFeatures();
	const targets = serviceTargets(stack.services);
	// A service that shares another's network (network_mode) has no address to route to. The compose file need not name the
	// port an image listens on, so a name may also be given one by hand: any other service can be published.
	const publishable = stack.services
		.filter((s) => !s.networkMode)
		.map((s) => s.name);
	const names = exposure.internal;
	const first = targets[0];
	const [adding, setAdding] = useState(false);
	const [editing, setEditing] = useState<InternalName | null>(null);
	const [removing, setRemoving] = useState<InternalName | null>(null);
	const refresh = () => {
		void refreshPublishing(queryClient, { stack: stack.name });
	};
	// The switches below show their new value at once and are disabled while the call runs (design rule 5, P-5); only the keys
	// the change touches are read again.
	const settled = [
		publishingKey(stack.name),
		stackDetailKey(stack.name),
		stacksKey,
		servicesKey,
	];
	const change = useOptimisticMutation<
		unknown,
		Omit<InternalUpdateInput, "name">
	>({
		mutationFn: (patch) =>
			widening((extra) =>
				trpcClient.stacks.publishing.updateInternal.mutate({
					...extra,
					name: stack.name,
					...patch,
				}),
			),
		updates: [
			{
				queryKey: publishingKey(stack.name),
				updater: (current: Exposure, patch) => ({
					...current,
					internal: current.internal.map((n) =>
						n.id === patch.id && patch.enabled !== undefined
							? { ...n, enabled: patch.enabled }
							: n,
					),
				}),
			},
		],
		invalidate: settled,
		errorTitle: "Could not change the private network access",
		onSuccess: (_r, patch) => {
			if (patch.enabled !== undefined)
				toast(
					patch.enabled
						? "Reachable on the private network"
						: "Private network access off",
					{
						kind: patch.enabled ? "success" : "info",
						sub: names.find((n) => n.id === patch.id)?.url,
					},
				);
		},
	});
	const remove = useMutation({
		mutationFn: (id: string) =>
			widening((extra) =>
				trpcClient.stacks.publishing.removeInternal.mutate({
					...extra,
					name: stack.name,
					id,
				}),
			),
		// reloaded either way: the server deletes the name before it can fail (its own route may not be taken down)
		onSettled: refresh,
		onSuccess: () => toast("Internal name removed", { kind: "info" }),
	});
	const setLan = useOptimisticMutation<unknown, boolean>({
		mutationFn: (enabled) =>
			widening((extra) =>
				trpcClient.stacks.publishing.setLanAccess.mutate({
					...extra,
					name: stack.name,
					id: stack.id,
					enabled,
				}),
			),
		updates: [
			{
				queryKey: publishingKey(stack.name),
				updater: (current: Exposure, enabled) => ({
					...current,
					lanAccess: enabled,
				}),
			},
		],
		invalidate: settled,
		errorTitle: "Could not change LAN access for the containers",
		onSuccess: (_r, enabled) => {
			toast(
				enabled
					? "Containers may reach the LAN"
					: "Containers no longer reach the LAN",
				{ kind: "warn", sub: "Restart the stack to apply it" },
			);
		},
	});
	const canAdd = publishable.length > 0;
	/** 2c's `RouteCheck`: the upstream answers and the certificate is the right one. */
	const routeIsGood = (c: RouteCheck) =>
		c.upstream === "ok" && c.certificate === "ok";

	return (
		<section className="card dkr-int" data-dkr-int>
			<div className="dkr-int-h">
				<span className="dkr-int-ic">
					<Icon name="lock" size="lg" />
				</span>
				<div className="grow min0">
					<h3>Internal address</h3>
					<p>
						neod's gateway serves this name over HTTPS with the wildcard
						certificate. The stack publishes no host port.
					</p>
				</div>
			</div>
			<div className="dkr-int-b">
				{names.length === 0 ? (
					<p className="help">
						{canAdd
							? "Tailscale devices and LAN devices (LAN mode) can open a name here. The gateway forwards it to the container."
							: "This stack has no service that can be published, so there is nothing to route to."}
					</p>
				) : null}
				{names.map((n) => {
					const routeCheck = n.check;
					return (
						<div key={n.id} className="dkr-int-item">
							{/* a long name takes a line of its own, on a phone too, and the buttons go below it */}
							<div className="dkr-int-namerow" style={{ flexWrap: "wrap" }}>
								<button
									type="button"
									className="dkr-int-name mono"
									style={WHOLE_NAME}
									aria-label={`Copy ${hostOf(n.url)}`}
									onClick={() => void copyText(hostOf(n.url))}
								>
									{hostOf(n.url)}
									<Icon name="copy" size="sm" />
								</button>
								<Button
									size="sm"
									icon="external-link"
									asChild
									disabled={!n.enabled}
								>
									<a href={n.url} target="_blank" rel="noopener">
										Open
									</a>
								</Button>
								{n.enabled && n.routeId ? (
									<OpenInDesktop routeId={n.routeId} />
								) : null}
								{n.enabled && n.routeId ? (
									<RefreshIconButton routeId={n.routeId} />
								) : null}
								<Button size="sm" onClick={() => setEditing(n)}>
									Edit
								</Button>
								<Button size="sm" onClick={() => setRemoving(n)}>
									Remove
								</Button>
							</div>
							<Switch
								label="Reachable on the private network"
								desc="Tailscale devices and LAN devices (LAN mode) can open this name. The gateway forwards it to the container."
								checked={n.enabled}
								disabled={change.isPending}
								onChange={(e) =>
									change.mutate({ id: n.id, enabled: e.target.checked })
								}
							/>
							{n.enabled && n.routeId ? (
								<DesktopAccess routeId={n.routeId} scope="internal address" />
							) : null}
							{n.enabled ? (
								<div className="dkr-int-kv">
									<div>
										<span>Target</span>
										<b>
											{n.service}:{n.port}
										</b>
									</div>
									<div>
										<span>Allowed networks</span>
										<b>{accessText(n.access)}</b>
									</div>
									<div>
										<span>Last check</span>
										<b>
											{routeCheck ? (
												<span
													className={routeIsGood(routeCheck) ? "ok-t" : "bad-t"}
												>
													{routeIsGood(routeCheck)
														? `${routeCheck.gateway.status ?? "OK"} · ${routeCheck.gateway.ms ?? "?"} ms`
														: routeCheck.message || "failed"}
													<span className="dim">
														{" "}
														· {formatAgo(routeCheck.at)}
													</span>
												</span>
											) : (
												<span className="dim">never</span>
											)}
										</b>
									</div>
								</div>
							) : null}
						</div>
					);
				})}
				<div>
					<Button
						size="sm"
						icon="plus"
						disabled={!canAdd}
						onClick={() => setAdding(true)}
					>
						Add internal name
					</Button>
				</div>
			</div>
			<details className="dkr-details dkr-int-adv">
				<summary>
					<Icon name="chevron-right" size="sm" />
					Direct port access (advanced)
					<span>{exposure.direct?.enabled ? "On" : "Off"}</span>
				</summary>
				<div className="dkr-int-advb">
					<DirectPortSwitch
						stack={stack}
						exposure={exposure}
						note="Not needed when using the internal address."
					/>
					<Switch
						label="Containers may reach devices on the LAN"
						desc="Off by default. Turning it on restarts the stack's network."
						checked={exposure.lanAccess}
						disabled={setLan.isPending}
						onChange={(e) => setLan.mutate(e.target.checked)}
					/>
					{exposure.lanAccess ? (
						<Banner kind="warn" title="Containers can reach the LAN">
							Containers of this stack can open connections to devices on your
							network. Restart the stack for a change to apply.
						</Banner>
					) : null}
				</div>
			</details>
			{adding ? (
				<InternalNameDialog
					open
					onOpenChange={(open) => {
						if (!open) setAdding(false);
					}}
					stackName={stack.name}
					targets={targets}
					services={publishable}
					suggest={
						names.length === 0
							? suggestLabel(stack.name)
							: suggestLabel(
									stack.name,
									first?.service ?? publishable[0] ?? "name",
								)
					}
					desktop={desktop}
				/>
			) : null}
			{editing ? (
				<InternalNameDialog
					open
					onOpenChange={(open) => {
						if (!open) setEditing(null);
					}}
					stackName={stack.name}
					targets={targets}
					services={publishable}
					desktop={desktop}
					edit={editing}
				/>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setRemoving(null);
					}}
					title={`Remove ${hostOf(removing.url)}?`}
					message={`${hostOf(removing.url)} stops working at once, and so does its desktop window. The other names of ${stack.name} keep working.`}
					confirmLabel="Remove address"
					danger
					onConfirm={() => remove.mutateAsync(removing.id)}
				/>
			) : null}
		</section>
	);
}

/** The list's calls on a stack's public names. Switching one off and removing it can open an app beside its sign-in. */
function useStackHostnameApi(): HostnameApi {
	const widening = useWidening();
	return {
		test: (id) => trpcClient.stacks.publishing.hostnames.test.mutate({ id }),
		setEnabled: (id, enabled) =>
			widening((extra) =>
				trpcClient.stacks.publishing.hostnames.update.mutate({
					id,
					enabled,
					...extra,
				}),
			),
		remove: (id) =>
			widening((extra) =>
				trpcClient.stacks.publishing.hostnames.remove.mutate({ id, ...extra }),
			),
		takeOver: (id) =>
			trpcClient.stacks.publishing.hostnames.takeOver.mutate({ id }),
	};
}

/** The Cloudflare Tunnel hostnames of this stack. Only rendered with `docker.tunnel`. */
function TunnelCard({
	stack,
	exposure,
}: {
	stack: StackDetail;
	exposure: Exposure;
}) {
	const queryClient = useQueryClient();
	const status = useTunnelStatus(true);
	const hostnameApi = useStackHostnameApi();
	const [adding, setAdding] = useState(false);
	const [editing, setEditing] = useState<PublicHostname | null>(null);
	const hostnames = exposure.hostnames;
	const refresh = () => {
		void refreshPublishing(queryClient, { stack: stack.name });
	};

	return (
		<>
			<TunnelStatusCard />
			<div className="dkr-sec-h">
				<h2>
					Public addresses <span className="count">{hostnames.length}</span>
					<small>for {stack.name}</small>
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
					text={`${stack.name} is not published through the tunnel. It is reachable on its internal address over Tailscale and the LAN.`}
					disabled={serviceTargets(stack.services).length === 0}
					onPublish={() => setAdding(true)}
				/>
			) : (
				<HostnameList
					hostnames={hostnames}
					api={hostnameApi}
					refresh={refresh}
					onEdit={setEditing}
					targetLabel="Service"
					targetOf={(h) => `${h.service}:${h.port}`}
					ownerKeeps="The stack keeps running."
				/>
			)}
			<PublicSignInCard kind="stack" hostnames={hostnames} refresh={refresh} />
			{adding ? (
				<HostnameDialog
					open
					onOpenChange={(open) => {
						if (!open) {
							setAdding(false);
							refresh();
						}
					}}
					stackName={stack.name}
					zones={status.data?.zones ?? []}
					suggest={stack.name}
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
					stackName={stack.name}
					zones={status.data?.zones ?? []}
					edit={editing}
				/>
			) : null}
		</>
	);
}

export function PublishingTab({ stack }: { stack: StackDetail }) {
	const features = useDockerFeatures();
	const exposure = useQuery({
		queryKey: publishingKey(stack.name),
		queryFn: () => trpcClient.stacks.publishing.get.query({ name: stack.name }),
		// a DNS record being made, an internal route not yet checked: ask again until it settles
		refetchInterval: pollWhileUnsettled<Exposure>(pendingNames),
	});
	// a deploy starts and ends the routes of the stack: the names are read again when it is done
	useRefreshWhenDone(stack.busy !== null, [
		publishingKey(stack.name),
		servicesKey,
	]);
	if (exposure.isLoadingError) {
		return (
			<Banner
				kind="error"
				title="Could not read the publishing settings"
				action={<RetryButton onClick={() => void exposure.refetch()} />}
			>
				{messageOf(exposure.error)}
			</Banner>
		);
	}
	if (!exposure.data) {
		return <Skeleton kind="rows" lines={3} />;
	}
	if (stack.box)
		return <BoxPublishing stack={stack} exposure={exposure.data} />;
	return (
		<>
			{exposure.data.gateway ? (
				<InternalCard stack={stack} exposure={exposure.data} />
			) : (
				<Banner kind="warn" title="The gateway is not set up">
					Internal names need the gateway (Settings, Names &amp; DNS). Until
					then this stack is reached by its direct port only.
				</Banner>
			)}
			{features.tunnel ? (
				<TunnelCard stack={stack} exposure={exposure.data} />
			) : null}
			<details className="dkr-details mt16">
				<summary>
					<Icon name="chevron-right" size="sm" />
					How a request reaches this stack
				</summary>
				<p className="help">
					Private names go browser, gateway, container over the private network.
					{features.tunnel
						? " Public addresses go browser, Cloudflare, the tunnel, cloudflared, container. No inbound ports are opened on your router."
						: ""}
				</p>
			</details>
		</>
	);
}
