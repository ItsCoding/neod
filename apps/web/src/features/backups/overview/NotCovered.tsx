import { BOX_TEXT, type Stack } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { NavLink } from "@/components/shell/nav";
import { Card } from "@/components/ui/card";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { stackHref } from "@/features/docker/format";
import { stacksKey } from "@/features/docker/queries";
import { StackBoxChip, stackBox } from "@/features/docker/stack-box";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { ListHead } from "../shell/parts";

/**
 * The apps on other boxes, which nothing backs up yet. They are no backup items and raise nothing: there is nothing to do
 * about them. With one box this is not drawn and no stack is read.
 */
export function NotCovered() {
	const boxes = useMachineBoxes();
	const docker = useFeatures()?.includes("docker") === true;
	const levels = useAccess()?.levels;
	const stacks = useQuery({
		queryKey: stacksKey,
		queryFn: () => trpcClient.stacks.list.query(),
		enabled: boxes.multi && docker && mayOpen(levels, "docker"),
	});
	const far = (boxes.multi ? (stacks.data ?? []) : [])
		.filter((s: Stack) => s.box !== undefined)
		.sort((a, b) => a.name.localeCompare(b.name));
	if (far.length === 0) return null;
	const names = [...new Set(far.map((s) => stackBox(s, boxes)?.name ?? ""))];
	const thisName = boxes.byId.get("local")?.name ?? "this server";
	return (
		<section aria-label="Not covered yet">
			<ListHead title="Not covered yet" count={far.length} />
			<Card>
				{names.map((name) => (
					<p key={name} className="help">
						{BOX_TEXT.notBackedUp(name, thisName)}
					</p>
				))}
				<ul className="bk-notc">
					{far.map((s) => (
						<li key={s.name}>
							<NavLink href={stackHref(s.name)}>{s.name}</NavLink>
							<StackBoxChip stack={s} boxes={boxes} />
						</li>
					))}
				</ul>
			</Card>
		</section>
	);
}
