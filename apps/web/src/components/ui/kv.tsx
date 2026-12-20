import { Fragment, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { copyText } from "@/lib/hooks";

export type KvItem = {
	k: string;
	value: ReactNode;
	mono?: boolean;
	/** Text copied by the copy button (shown on hover, always on phone). */
	copy?: string;
};

/** Key/value list; stacks on phone. */
export function Kv({ items, compact }: { items: KvItem[]; compact?: boolean }) {
	return (
		<dl className={compact ? "kv compact" : "kv"}>
			{items.map((i) => (
				<Fragment key={i.k}>
					<dt>{i.k}</dt>
					<dd>
						<span className={i.mono ? "mono" : undefined}>{i.value}</span>
						{i.copy ? (
							<button
								type="button"
								className="kv-copy icon-btn"
								style={{ width: 24, height: 24 }}
								aria-label={`Copy ${i.k}`}
								onClick={() => copyText(i.copy ?? "")}
							>
								<Icon name="copy" size="sm" />
							</button>
						) : null}
					</dd>
				</Fragment>
			))}
		</dl>
	);
}
