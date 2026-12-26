import type { BackupItemState } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useBackupShares } from "@/features/backups/shared";
import { useItems, useSummary } from "../queries";
import {
	AddServerSheet,
	available as addServerAvailable,
} from "../servers/AddServerSheet";
import {
	BackupsFrame,
	needsRepository,
	runBlock,
	useGate,
} from "../shell/BackupsFrame";
import { useItemDialogs } from "../shell/dialogs";
import { overviewSections } from "../shell/model";
import { useReplace } from "../shell/nav";
import { ListHead, LoadError, StripLegend } from "../shell/parts";
import { CoverageCard } from "./CoverageCard";
import { ItemRow } from "./ItemRow";
import { NotCovered } from "./NotCovered";
import { SetupCard } from "./SetupCard";

/** `/backups`: what is protected, what needs a look, and what can be done about it. `filter` comes from the address. */
export function OverviewPage({ filter }: { filter: BackupItemState | null }) {
	const items = useItems();
	const summary = useSummary();
	const gate = useGate();
	const shares = useBackupShares();
	const noShares = shares.data !== undefined && shares.data.length === 0;
	const replace = useReplace();
	const [adding, setAdding] = useState(false);
	const list = items.data ?? [];
	const dialogs = useItemDialogs(list);
	const setFilter = (state: BackupItemState | null) =>
		replace(state ? `/backups?filter=${state}` : "/backups");

	const everything = list.filter((item) => item.enabled && !item.running);
	const actions = [
		{
			id: "run-all",
			label: "Back up all",
			icon: "play" as const,
			primary: true,
			disabled:
				gate.blocker !== null ||
				!everything.some(
					(item) => runBlock(gate, item.kind, item.target) === null,
				),
			onSelect: () => dialogs.open({ kind: "run-all" }),
		},
	];

	let body: React.ReactNode;
	if (items.isLoadingError || summary.isLoadingError) {
		body = (
			<LoadError
				title="Could not load the backups"
				error={items.error ?? summary.error}
				loading={items.isFetching}
				onRetry={() => {
					void items.refetch();
					void summary.refetch();
				}}
			/>
		);
	} else if (!items.data || !summary.data) {
		body = (
			<>
				<Skeleton kind="block" />
				<Skeleton kind="rows" lines={5} />
			</>
		);
	} else {
		const sections = overviewSections(list, filter);
		// a host whose only backups are machines on the plain folder route has no use for a repository card
		const noRepo =
			gate.noRepository &&
			(list.length === 0 ||
				list.some((item) => needsRepository(gate, item.kind)));
		body = (
			<div className="bk-ov" data-testid="bk-overview">
				{noRepo ? <SetupCard noShare={noShares} /> : null}
				<CoverageCard
					summary={summary.data}
					items={list}
					filter={filter}
					onFilter={setFilter}
				/>
				{list.length === 0 ? (
					<Card>
						<Empty
							icon="archive"
							title="Nothing to back up yet"
							text="neod itself, your machines and your stacks show up here once they exist."
						/>
					</Card>
				) : filter && sections[0]?.items.length === 0 ? (
					<section aria-label={sections[0].title}>
						<ListHead
							title={sections[0].title}
							count={0}
							actions={
								<Button
									variant="ghost"
									size="sm"
									onClick={() => setFilter(null)}
								>
									Show all
								</Button>
							}
						/>
						<Card>
							<Empty
								icon="shield-check"
								title="Nothing here"
								text="No item is in this state."
							/>
						</Card>
					</section>
				) : (
					sections.map((section, index) => (
						<section key={section.id} aria-label={section.title}>
							<ListHead
								title={section.title}
								count={section.items.length}
								actions={
									section.id === "filtered" ? (
										<Button
											variant="ghost"
											size="sm"
											onClick={() => setFilter(null)}
										>
											Show all
										</Button>
									) : index === 0 ? (
										<StripLegend />
									) : null
								}
							/>
							<div className="bk-list">
								{section.items.map((item) => (
									<ItemRow
										key={item.id}
										item={item}
										gate={gate}
										onRun={(id) => dialogs.open({ kind: "run", itemId: id })}
										onRestore={(id) =>
											dialogs.open({ kind: "restore", itemId: id })
										}
										onTurnOn={(id) =>
											dialogs.open({ kind: "turn-on", itemId: id })
										}
									/>
								))}
							</div>
						</section>
					))
				)}
				{filter ? null : <NotCovered />}
				{!filter && addServerAvailable ? (
					<div className="bk-addsrv">
						<Icon name="server" size="lg" />
						<div>
							<b>Back up another server</b>
							<span>
								Over SSH with neod's own key, no stored passwords: its folders
								and its Docker compose projects, with database dumps. It goes
								into the same encrypted repository.
							</span>
						</div>
						<Button
							icon="plus"
							disabled={noRepo}
							onClick={() => setAdding(true)}
						>
							Add a server
						</Button>
						<AddServerSheet open={adding} onOpenChange={setAdding} />
					</div>
				) : null}
			</div>
		);
	}
	return (
		<BackupsFrame current="overview" actions={actions}>
			{body}
			{dialogs.element}
		</BackupsFrame>
	);
}
