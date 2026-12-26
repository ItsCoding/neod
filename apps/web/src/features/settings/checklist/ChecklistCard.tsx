import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { accessMineKey } from "@/features/access/keys";
import { trpcClient } from "@/lib/trpc";
import { type Item, progress, STEPS } from "./model";
import { useChecklist, useChecklistChange } from "./use-checklist";
import "./checklist.css";

export const SETUP_HREF = "/settings/setup";

function Link({
	href,
	className,
	label,
	children,
}: {
	href: string;
	className?: string;
	label?: string;
	children: ReactNode;
}) {
	const go = useGo();
	return (
		<a
			href={href}
			className={className}
			aria-label={label}
			onClick={(event) => {
				if (event.defaultPrevented || !isPlainClick(event)) return;
				event.preventDefault();
				go(href);
			}}
		>
			{children}
		</a>
	);
}

function Bar({ done, total }: { done: number; total: number }) {
	return (
		<div className="set-bar" aria-hidden="true">
			<i style={{ width: `${total === 0 ? 0 : (done / total) * 100}%` }} />
		</div>
	);
}

const lineOf = (item: Item): string => {
	if (item.status === "done") return item.detail ?? "";
	if (item.status === "error") return "Could not check";
	if (item.status === "loading") return "Checking…";
	return item.detail ?? STEPS[item.id].desc;
};

function Row({ item, editable }: { item: Item; editable: boolean }) {
	const change = useChecklistChange();
	const { title, href } = STEPS[item.id];
	const done = item.status === "done";
	const skippable =
		editable && item.tier === "recommended" && item.status === "todo";
	return (
		<li className={clsx("set-step", `is-${item.status}`)}>
			<span className="set-step-mark" aria-hidden="true">
				{done ? <Icon name="check" /> : null}
			</span>
			<div className="set-step-text">
				<b>{title}</b>
				<span>{lineOf(item)}</span>
			</div>
			<div className="set-step-acts">
				{done ? (
					<>
						<Link
							href={href}
							className="btn btn-sm btn-ghost"
							label={`Open: ${title}`}
						>
							Open
						</Link>
						<Badge kind="success">Done</Badge>
					</>
				) : (
					<Link
						href={href}
						className="btn btn-sm btn-secondary"
						label={`Set up: ${title}`}
					>
						Set up
					</Link>
				)}
				{skippable ? (
					<Button
						size="sm"
						variant="ghost"
						aria-label={`Skip: ${title}`}
						disabled={change.isPending}
						onClick={() => change.mutate({ skip: item.id })}
					>
						Skip
					</Button>
				) : null}
				{editable && item.status === "skipped" ? (
					<Button
						size="sm"
						variant="ghost"
						aria-label={`Do not skip: ${title}`}
						disabled={change.isPending}
						onClick={() => change.mutate({ unskip: item.id })}
					>
						Do not skip
					</Button>
				) : null}
			</div>
		</li>
	);
}

/** Open steps before done ones; each kind in the order of the list. */
const openFirst = (items: readonly Item[]) => [
	...items.filter((i) => i.status !== "done"),
	...items.filter((i) => i.status === "done"),
];

/** The line under the count. All is done only where every step answered so: a skipped or unchecked one is not. */
function stateOf(recommended: readonly Item[]): string {
	const left = recommended.filter((i) => i.status !== "done");
	if (left.length === 0) return "All recommended steps are done.";
	if (left.some((i) => i.status !== "skipped"))
		return "Each step is checked on the server.";
	return left.length === 1
		? "Nothing waits: 1 step is skipped."
		: `Nothing waits: ${left.length} steps are skipped.`;
}

/** "Finish setting up": the steps a server still has ahead of it, as it answers now. Draws nothing once hidden. */
export function ChecklistCard() {
	const { shown, items, failed, retry } = useChecklist({ optional: true });
	const change = useChecklistChange();
	const [asking, setAsking] = useState(false);
	const mine = useQuery({
		queryKey: accessMineKey,
		queryFn: () => trpcClient.access.mine.query(),
	});
	if (failed)
		return (
			<Banner
				kind="error"
				title="Could not load the setup list"
				action={
					<Button size="sm" onClick={retry}>
						Try again
					</Button>
				}
			/>
		);
	if (!shown) return null;
	const editable = mine.data?.levels.settings === "full";
	const recommended = items.filter((i) => i.tier === "recommended");
	const { done, total } = progress(items);
	const skipped = recommended.filter((i) => i.status === "skipped");
	const more = items.filter(
		(i) => i.tier === "optional" && i.status !== "done",
	);
	const row = (item: Item) => (
		<Row key={item.id} item={item} editable={editable} />
	);
	return (
		<section className="set-chk card" aria-label="Finish setting up">
			<div className="set-chk-h">
				<span className="set-chk-i" aria-hidden="true">
					<Icon name="rocket" />
				</span>
				<div>
					<b>
						{done} of {total} done
					</b>
					<span className="set-chk-sub">{stateOf(recommended)}</span>
				</div>
				{editable ? (
					<Button size="sm" variant="ghost" onClick={() => setAsking(true)}>
						Hide
					</Button>
				) : null}
			</div>
			<Bar done={done} total={total} />
			<ul className="set-todo">
				{openFirst(recommended.filter((i) => i.status !== "skipped")).map(row)}
			</ul>
			{skipped.length > 0 ? (
				<details className="set-fold">
					<summary>Skipped ({skipped.length})</summary>
					<ul>{skipped.map(row)}</ul>
				</details>
			) : null}
			{more.length > 0 ? (
				<details className="set-fold">
					<summary>More to set up</summary>
					<ul>{more.map(row)}</ul>
				</details>
			) : null}
			<ConfirmDialog
				open={asking}
				onOpenChange={setAsking}
				title="Hide Finish setting up?"
				message="The list goes away, also when a step is open again later. Run setup again, under Advanced, brings it back. The pages of Settings stay as they are."
				confirmLabel="Hide"
				onConfirm={() => change.mutateAsync({ hide: true })}
			/>
		</section>
	);
}

/** The short card at the top of the phone's list: how far it is, and what comes next. Only while a step waits. */
export function ChecklistSummary() {
	const { shown, items } = useChecklist();
	const { done, open, total } = progress(items);
	if (!shown || open === 0) return null;
	const next = items.filter(
		(i) => i.tier === "recommended" && i.status === "todo",
	);
	const [first, second] = next.map((i) => STEPS[i.id].title);
	const rest = next.length - 2;
	const names =
		second === undefined
			? first
			: rest > 0
				? `${first}, ${second} and ${rest} more`
				: `${first} and ${second}`;
	return (
		<Link href={SETUP_HREF} className="set-chk-short card">
			<span className="set-chk-h">
				<span className="set-chk-i" aria-hidden="true">
					<Icon name="rocket" />
				</span>
				<span>
					<b>Finish setting up</b>
					<span className="set-chk-sub">
						{done} of {total} done · {open} to go
					</span>
				</span>
				<Icon name="chevron-right" />
			</span>
			<Bar done={done} total={total} />
			<span className="set-chk-next">Next: {names}</span>
		</Link>
	);
}
