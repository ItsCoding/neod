import type { ResultPair } from "@neo/shared";
import { Fragment } from "react";
import { plural } from "./outcome";
import { visible } from "./text";

/** Names and values; what is nested is folded, the first level of it open. */
export function ResultPairs({
	pairs,
	depth = 0,
}: {
	pairs: readonly ResultPair[];
	depth?: number;
}) {
	return (
		<dl className="asst-res-pairs">
			{pairs.map((pair, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the pairs of one stored result; they do not move
				<Fragment key={i}>
					{pair.name !== undefined ? <dt>{visible(pair.name)}</dt> : null}
					<dd className={pair.name === undefined ? "is-whole" : ""}>
						{pair.value !== undefined ? visible(pair.value) : null}
						{pair.pairs && pair.pairs.length > 0 ? (
							<details open={depth === 0}>
								<summary>{plural(pair.pairs.length, "value")}</summary>
								<ResultPairs pairs={pair.pairs} depth={depth + 1} />
							</details>
						) : null}
					</dd>
				</Fragment>
			))}
		</dl>
	);
}
