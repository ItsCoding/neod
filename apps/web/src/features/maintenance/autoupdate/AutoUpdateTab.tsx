import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { errorText } from "@/features/settings/format";
import { DefaultsCard } from "./DefaultsCard";
import { ItemDrawer } from "./ItemDrawer";
import { ItemsTable } from "./ItemsTable";
import { isUnavailable, useAutoUpdate } from "./queries";
import { RunHistory } from "./RunHistory";
import "./autoupdate.css";

export const TAB_HREF = "/maintenance/auto-update";

/**
 * The Auto-update tab of Maintenance: the items with their mode and last run, and the defaults they inherit. `item` is the
 * item in the route (`/maintenance/auto-update/<id>`), shown in a drawer.
 */
export function AutoUpdateTab({ item }: { busy: boolean; item?: string }) {
	const data = useAutoUpdate();
	const go = useGo();
	if (data.isError && !data.data)
		return isUnavailable(data.error) ? (
			<Empty
				icon="shield-check"
				title="Auto-update is not enabled"
				text="Add updates to NEO_FEATURES in /etc/neo/neo.env and restart neod to turn it on."
			/>
		) : (
			<Banner
				kind="error"
				title="Could not load auto-update"
				action={<RetryButton onClick={() => void data.refetch()} />}
			>
				{errorText(data.error)}
			</Banner>
		);
	if (!data.data) return <Skeleton kind="rows" lines={4} />;
	const { defaults, items } = data.data;
	const open = item ? items.find((i) => i.id === item) : undefined;
	return (
		<div className="au" data-testid="au-tab">
			{item && !open ? (
				<Banner kind="info" title="That item no longer exists">
					It may have been deleted, or it is not enrolled any more.
				</Banner>
			) : null}
			{/* The defaults come first: they are few and set what the 17 rows below inherit (P-74). */}
			<DefaultsCard defaults={defaults} />
			<section className="stack-12" aria-labelledby="au-items-h">
				<h2 className="au-h" id="au-items-h">
					Items
				</h2>
				<ItemsTable items={items} />
			</section>
			<section className="stack-12" aria-labelledby="au-runs-h">
				<h2 className="au-h" id="au-runs-h">
					Recent runs
				</h2>
				<RunHistory limit={10} />
			</section>
			{open ? (
				<ItemDrawer
					item={open}
					defaults={defaults}
					onClose={() => go(TAB_HREF)}
				/>
			) : null}
		</div>
	);
}
