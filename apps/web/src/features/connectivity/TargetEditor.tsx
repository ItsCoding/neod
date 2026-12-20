import {
	type ConnectivityTarget,
	DEFAULT_TARGETS,
	MAX_TARGETS,
} from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Select, Switch } from "@/components/ui/fields";
import type { MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { StatusDot } from "@/components/ui/status-dot";
import { ResponsiveTable } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { useOptimisticMutation, useToggleMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { GROUP_LABEL, KIND_LABEL, stateKind, targetWhat } from "./format";
import {
	connectivityKey,
	settingsKey,
	targetsKey,
	useConnectivity,
	useSettings,
	useTargets,
} from "./queries";
import { TargetDialog } from "./TargetDialog";

/** A stored target as the server's input, with changes. */
const inputOf = (
	t: ConnectivityTarget,
	over: Partial<ConnectivityTarget> = {},
) => {
	const v = { ...t, ...over };
	return {
		name: v.name,
		kind: v.kind,
		group: v.group,
		host: v.host,
		port: v.port,
		url: v.url,
		expectStatus: v.expectStatus,
		query: v.query,
		builtin: v.builtin,
		intervalSec: v.intervalSec,
		timeoutMs: v.timeoutMs,
		threshold: v.threshold,
		enabled: v.enabled,
	};
};

/**
 * The "switched on" switch of one check (design rule 5): it shows the new value at once, is off while the call runs, and goes back
 * with an error toast when the server refuses. Its label is for screen readers; the column header says what it is.
 */
function TargetSwitch({ target: t }: { target: ConnectivityTarget }) {
	const { pendingValue, pending, toggle } = useToggleMutation({
		mutationFn: (next) =>
			trpcClient.connectivity.targets.update.mutate({
				id: t.id,
				target: inputOf(t, { enabled: next }),
			}),
		queryKey: targetsKey,
		apply: (list: ConnectivityTarget[], next: boolean) =>
			list.map((x) => (x.id === t.id ? { ...x, enabled: next } : x)),
		invalidate: [targetsKey, connectivityKey, settingsKey],
		errorTitle: (next) =>
			`Could not switch ${next ? "on" : "off"} the check ${t.name}`,
	});
	return (
		<Switch
			aria-label={`${t.name} switched on`}
			checked={pendingValue ?? t.enabled}
			disabled={pending}
			onChange={(e) => toggle(e.target.checked)}
		/>
	);
}

/**
 * The list of connectivity checks: add, edit, switch on and off, delete, put the shipped ones back, and the quorum of the
 * internet checks. The same component is in the Connectivity tab and in Settings > Connectivity.
 */
export function TargetEditor() {
	const targets = useTargets();
	const settings = useSettings();
	const { status } = useConnectivity();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [editing, setEditing] = useState<ConnectivityTarget | "new" | null>(
		null,
	);
	const [deleting, setDeleting] = useState<ConnectivityTarget | null>(null);

	const refresh = () =>
		Promise.all(
			[targetsKey, connectivityKey, settingsKey].map((queryKey) =>
				queryClient.invalidateQueries({ queryKey }),
			),
		);
	const restore = useMutation({
		mutationFn: () => trpcClient.connectivity.targets.resetDefaults.mutate(),
		onSuccess: async () => {
			await refresh();
			toast("The standard checks are back", { kind: "success" });
		},
		onError: (error) =>
			toast.error("Could not put the standard checks back", error),
	});
	const setQuorum = useOptimisticMutation({
		mutationFn: (quorum: number) =>
			trpcClient.connectivity.settings.set.mutate({ quorum }),
		updates: [
			{
				queryKey: settingsKey,
				updater: (s, quorum: number) => ({ ...s, quorum }),
			},
		],
		invalidate: [settingsKey, connectivityKey],
		errorTitle: "Could not change how many checks must answer",
	});

	const list = targets.data ?? [];
	const stateOf = new Map((status?.targets ?? []).map((t) => [t.id, t]));
	const missingDefaults = DEFAULT_TARGETS.filter(
		(d) => !list.some((t) => t.id === d.id),
	);
	const voters = list.filter((t) => t.group === "internet" && t.enabled).length;
	const quorum = settings.data?.quorum ?? 2;

	const menu = (t: ConnectivityTarget): MenuItem[] => [
		{ label: "Edit", icon: "edit", onSelect: () => setEditing(t) },
		{ divider: true },
		{
			label: "Delete",
			icon: "trash",
			danger: true,
			onSelect: () => setDeleting(t),
		},
	];

	return (
		<Card
			title="Checks"
			subtitle={`${list.length} of ${MAX_TARGETS}`}
			actions={
				<>
					{missingDefaults.length > 0 ? (
						<Button
							size="sm"
							loading={restore.isPending}
							onClick={() => restore.mutate()}
						>
							Put the standard checks back
						</Button>
					) : null}
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						disabledReason={
							list.length >= MAX_TARGETS
								? `neod keeps at most ${MAX_TARGETS} checks: delete one first`
								: undefined
						}
						onClick={() => setEditing("new")}
					>
						Add a check
					</Button>
				</>
			}
			flush
		>
			{targets.isLoading ? (
				<div className="cn-pad">
					<Skeleton lines={4} />
				</div>
			) : targets.isError ? (
				<div className="cn-pad">
					<Banner
						kind="error"
						title="The checks could not be read"
						action={
							<RetryButton
								loading={targets.isFetching}
								onClick={() => void targets.refetch()}
							/>
						}
					>
						{errorText(targets.error, "")}
					</Banner>
				</div>
			) : (
				<ResponsiveTable<ConnectivityTarget>
					columns={[
						{
							key: "name",
							label: "Name",
							render: (t) => (
								<span className="row g8">
									<StatusDot
										kind={
											t.enabled
												? stateKind(stateOf.get(t.id) ?? { state: "unknown" })
												: "stopped"
										}
									/>
									<span className="truncate">{t.name}</span>
								</span>
							),
						},
						{
							key: "kind",
							label: "Kind",
							render: (t) => KIND_LABEL[t.kind],
						},
						{
							key: "what",
							label: "Reaches",
							render: (t) => <span className="mono t12">{targetWhat(t)}</span>,
						},
						{
							key: "group",
							label: "Counts toward",
							render: (t) => GROUP_LABEL[t.group],
						},
						{
							key: "every",
							label: "Every",
							render: (t) => `${t.intervalSec} s`,
						},
						{
							key: "on",
							label: "On",
							srLabel: "Switched on",
							render: (t) => <TargetSwitch target={t} />,
						},
					]}
					rows={list}
					rowKey={(t) => t.id}
					menu={menu}
					title={(t) => t.name}
					sub={(t) => `${KIND_LABEL[t.kind]} · ${targetWhat(t)}`}
					trail={(t) => <TargetSwitch target={t} />}
					empty={
						<Empty
							icon="network"
							title="No checks"
							text="Add a check, or put the standard ones back."
						/>
					}
				/>
			)}
			<div className="cn-quorum">
				<Field
					label="The internet counts as online when at least this many internet checks answer"
					htmlFor="cn-quorum"
					help={
						voters === 0
							? "Switch on at least one internet check."
							: `${voters} internet check${voters === 1 ? " is" : "s are"} switched on.`
					}
				>
					<Select
						id="cn-quorum"
						value={String(Math.min(quorum, Math.max(voters, 1)))}
						disabled={voters === 0 || setQuorum.isPending}
						onChange={(e) => setQuorum.mutate(Number(e.target.value))}
						options={Array.from({ length: Math.max(voters, 1) }, (_, i) =>
							String(i + 1),
						)}
					/>
				</Field>
			</div>
			{editing ? (
				<TargetDialog
					key={editing === "new" ? "new" : editing.id}
					open
					target={editing === "new" ? undefined : editing}
					onOpenChange={(open) => {
						if (!open) setEditing(null);
					}}
				/>
			) : null}
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				title={`Delete ${deleting?.name ?? "this check"}?`}
				message={
					<>
						The check stops and its history is deleted.{" "}
						{deleting?.isDefault
							? "It is one of the standard checks: it can be put back."
							: "This cannot be undone."}
					</>
				}
				confirmLabel="Delete check"
				cancelLabel="Keep it"
				danger
				onConfirm={async () => {
					const t = deleting;
					if (!t) return;
					await trpcClient.connectivity.targets.remove.mutate({ id: t.id });
					await refresh();
					toast(`${t.name} deleted`, { kind: "success" });
				}}
			/>
		</Card>
	);
}
