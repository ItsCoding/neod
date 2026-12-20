import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { stackHref } from "@/features/docker/format";

/** A link chip to a stack (used-by columns of the list pages). */
export function StackChip({ name }: { name: string }) {
	return (
		<NavLink className="dkr-sc" href={stackHref(name)}>
			<Icon name="layers" size="xs" />
			{name}
		</NavLink>
	);
}

/** The used-by cell: stack chips, or "Unused". */
export function UsedBy({ stacks }: { stacks: string[] }) {
	return stacks.length ? (
		<div className="dkr-scs">
			{stacks.map((s) => (
				<StackChip key={s} name={s} />
			))}
		</div>
	) : (
		<span className="badge badge-sq badge-outline">Unused</span>
	);
}
