import type { BoxView } from "@neo/shared";
import type { ReactNode } from "react";
import "../machines.css";
import { BoxTile } from "@/components/BoxChip";
import { Icon, type IconName } from "@/components/icons";
import { Progress } from "@/components/ui/progress";

export type WhereBar = {
	label: string;
	right: string;
	/** Percent of the box that is taken once this is on it. */
	value: number;
	kind?: "bad" | undefined;
	ariaLabel: string;
};

/**
 * One box of a "Where should it run?" step: who it is, what it has free and whether this fits. The new machine and the new
 * stack draw the same card.
 */
export function WhereCard({
	box,
	checked,
	disabled,
	onPick,
	badge,
	bars,
	verdict,
	children,
}: {
	box: BoxView;
	checked: boolean;
	disabled: boolean;
	onPick: () => void;
	badge?: ReactNode;
	bars: readonly WhereBar[];
	verdict: { ok: boolean; icon: IconName; title: string; text: string };
	children?: ReactNode;
}) {
	return (
		<label className="bx-wcard">
			<input
				type="radio"
				name="where"
				value={box.id}
				checked={checked}
				disabled={disabled}
				onChange={onPick}
			/>
			<div className="bx-wh">
				<BoxTile color={box.color} local={box.id === "local"} small />
				<div className="name-2">
					<b>{box.name}</b>
					<span className="mono">{box.address || "—"}</span>
				</div>
				{badge}
				<span className="rc-r">
					<Icon name="check" />
				</span>
			</div>
			<div className="bx-wm">
				{bars.map((bar) => (
					<div key={bar.label}>
						<Progress
							label={bar.label}
							right={bar.right}
							value={bar.value}
							kind={bar.kind}
							ariaLabel={bar.ariaLabel}
						/>
					</div>
				))}
			</div>
			<div className={`bx-verdict ${verdict.ok ? "is-ok" : "is-no"}`}>
				<Icon name={verdict.icon} />
				<span>
					<b>{verdict.title}</b> {verdict.text}
				</span>
			</div>
			{children}
		</label>
	);
}
