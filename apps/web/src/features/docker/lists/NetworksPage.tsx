import type { DockerNetwork } from "@neo/shared";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { CreateNetworkDialog } from "@/features/docker/lists/CreateNetworkDialog";
import { InspectNetworkDialog } from "@/features/docker/lists/InspectNetworkDialog";
import { StackChip } from "@/features/docker/lists/StackChip";
import { Stat } from "@/features/docker/lists/Stat";
import { networksKey, useNetworks } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { useWideLayout } from "@/features/native/app-host";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";

type Filter = "all" | "unused" | "yours";

/** Networks neo or Docker own cannot be deleted from here. */
const protectedNetwork = (n: DockerNetwork) => n.system;

/** The line under a network's name: who made it. */
const originOf = (n: DockerNetwork) =>
	n.system && n.neoManaged
		? "used by neod's gateway"
		: n.stack
			? `created by the ${n.stack} stack`
			: n.system
				? "Docker built-in"
				: n.neoManaged
					? "created in neod"
					: n.driver;

function Tags({ n }: { n: DockerNetwork }) {
	return (
		<>
			{n.neoManaged ? (
				<Badge kind="info" sq>
					managed by neod
				</Badge>
			) : n.system ? (
				<Badge kind="outline" sq>
					system
				</Badge>
			) : null}
			{n.internal ? (
				<Badge kind="outline" sq>
					internal
				</Badge>
			) : null}
		</>
	);
}

export function NetworksPage() {
	const networks = useNetworks();
	const wide = useWideLayout();
	const toast = useToast();
	const [filter, setFilter] = useState<Filter>("all");
	const [query, setQuery] = useState("");
	const [creating, setCreating] = useState(false);
	const [inspecting, setInspecting] = useState<DockerNetwork | null>(null);
	const [deleting, setDeleting] = useState<DockerNetwork | null>(null);

	const all = networks.data ?? [];
	const rows = useMemo(() => {
		const q = query.trim().toLowerCase();
		return all.filter(
			(n) =>
				(!q ||
					`${n.name} ${n.stack ?? ""} ${n.subnet ?? ""}`
						.toLowerCase()
						.includes(q)) &&
				(filter === "all" ||
					(filter === "unused" && n.containers === 0) ||
					(filter === "yours" && !n.system)),
		);
	}, [all, query, filter]);

	/** The row leaves the list at once (design rule 5); a refusal puts it back with the server's reason. */
	const removeNetwork = useOptimisticMutation<unknown, DockerNetwork>({
		mutationFn: (n) =>
			trpcClient.docker.networks.remove.mutate({ name: n.name }),
		updates: [
			{
				queryKey: networksKey,
				updater: (list: DockerNetwork[], n) =>
					list.filter((x) => x.id !== n.id),
			},
		],
		errorTitle: (n) => `Could not delete ${n.name}`,
		// The confirm dialog waits for the answer and shows a refusal inline.
		toastOnError: false,
		onSuccess: (_data, n) => toast(`${n.name} deleted`, { kind: "success" }),
	});
	const menu = (n: DockerNetwork): MenuItem[] => [
		{ label: "Inspect", icon: "search", onSelect: () => setInspecting(n) },
		// neo-proxy and Docker's own networks have no delete entry at all.
		...(protectedNetwork(n)
			? []
			: [
					{ divider: true as const },
					{
						label: n.containers
							? `In use by ${n.containers} container${n.containers === 1 ? "" : "s"}`
							: "Delete network…",
						icon: "trash" as const,
						danger: n.containers === 0,
						disabled: n.containers > 0,
						onSelect: () => setDeleting(n),
					},
				]),
	];

	if (networks.isError && all.length === 0) {
		return (
			<Banner
				kind="error"
				title="Could not load the networks"
				action={<RetryButton onClick={() => void networks.refetch()} />}
			>
				{messageOf(networks.error, "The host did not answer.")}
			</Banner>
		);
	}
	if (!networks.data) {
		return <Skeleton kind="rows" lines={5} />;
	}
	const empty = (
		<Empty
			icon="network"
			title="No networks match"
			text="Create a network or clear the search."
		/>
	);
	const unused = all.filter((n) => n.containers === 0);

	return (
		<>
			<div className="dkr-stats">
				<Stat
					k="Networks"
					v={all.length}
					sub={`${all.filter((n) => n.system).length} built in`}
				/>
				<Stat k="In use" v={all.length - unused.length} sub="by containers" />
				<Stat
					k="Unused"
					v={unused.length}
					sub={
						unused.length
							? unused
									.slice(0, 2)
									.map((n) => n.name)
									.join(", ")
							: "none"
					}
					tone={unused.length ? "warn" : undefined}
				/>
			</div>
			<div className="dkr-tools mt16">
				<div className="dkr-search">
					<Input
						type="search"
						icon="search"
						value={query}
						placeholder="Search networks…"
						aria-label="Search networks"
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<Segmented
					label="Filter networks"
					value={filter}
					onValueChange={(v) => setFilter(v as Filter)}
					options={[
						{ value: "all", label: "All" },
						{ value: "unused", label: "Unused", count: unused.length },
						{ value: "yours", label: "Not built in" },
					]}
				/>
				<span className="dkr-tool-r">
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setCreating(true)}
					>
						New network
					</Button>
				</span>
			</div>
			<div className="mt12">
				{wide ? (
					<Table
						rows={rows}
						rowKey={(n) => n.id}
						empty={empty}
						columns={[
							{
								key: "name",
								label: "Network",
								render: (n) => (
									<div className="cell-name">
										<Tile icon="network" />
										<div className="name-2">
											<b className="mono">{n.name}</b>
											<span>{originOf(n)}</span>
										</div>
										<Tags n={n} />
									</div>
								),
							},
							{
								key: "subnet",
								label: "Subnet",
								width: "170px",
								render: (n) =>
									n.subnet ? (
										<span className="mono t12">{n.subnet}</span>
									) : (
										<span className="dim">—</span>
									),
							},
							{
								key: "stack",
								label: "Stack",
								render: (n) =>
									n.stack ? (
										<StackChip name={n.stack} />
									) : (
										<span className="dim">—</span>
									),
							},
							{
								key: "containers",
								label: "Containers",
								width: "100px",
								render: (n) => <span className="mono">{n.containers}</span>,
							},
							{
								key: "actions",
								srLabel: "Actions",
								width: "60px",
								align: "r",
								render: (n) => (
									<Kebab items={menu(n)} label={`Actions for ${n.name}`} />
								),
							},
						]}
					/>
				) : (
					<div className="card tbl-card">
						<div className="list">
							{rows.length === 0
								? empty
								: rows.map((n) => (
										<div className="lrow" key={n.id}>
											<Tile icon="network" />
											<div className="name-2">
												<b className="mono" style={{ fontSize: 13 }}>
													{n.name}
												</b>
												<span>
													{n.subnet ?? n.driver} · {n.containers} container
													{n.containers === 1 ? "" : "s"}
												</span>
											</div>
											<Tags n={n} />
											<Kebab items={menu(n)} label={`Actions for ${n.name}`} />
										</div>
									))}
						</div>
					</div>
				)}
			</div>
			{creating ? (
				<CreateNetworkDialog
					existing={all.map((n) => n.name)}
					onClose={() => setCreating(false)}
				/>
			) : null}
			{inspecting ? (
				<InspectNetworkDialog
					network={inspecting}
					onClose={() => setInspecting(null)}
				/>
			) : null}
			{deleting ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setDeleting(null)}
					title={`Delete ${deleting.name}?`}
					confirmLabel="Delete network"
					danger
					message="No container uses this network. It will be deleted and can be created again later."
					onConfirm={() => removeNetwork.mutateAsync(deleting)}
				/>
			) : null}
		</>
	);
}
