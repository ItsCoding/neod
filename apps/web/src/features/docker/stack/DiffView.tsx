import { Icon } from "@/components/icons";
import type { Hunk } from "@/features/docker/yaml-tools";

/** A unified diff: hunk headers, old and new line numbers, +/- markers. */
export function DiffView({
	hunks,
	empty = "The compose file matches what is deployed.",
}: {
	hunks: Hunk[];
	empty?: string;
}) {
	if (hunks.length === 0) {
		return (
			<div className="dkr-nodiff">
				<Icon name="check-circle" size="lg" />
				<b>No changes</b>
				<span>{empty}</span>
			</div>
		);
	}
	return (
		<div className="dkr-diff scroll-thin">
			{hunks.map((h) => (
				<div className="dkr-hunk" key={h.header}>
					<div className="dkr-hh">{h.header}</div>
					{h.lines.map((l) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: static, ordered diff lines
							key={`${l.a ?? ""}:${l.b ?? ""}:${l.t}`}
							className={`dkr-dl2 is-${l.t === "+" ? "add" : l.t === "-" ? "del" : "ctx"}`}
						>
							<span className="n">{l.a ?? ""}</span>
							<span className="n">{l.b ?? ""}</span>
							<span className="s">{l.t === "=" ? " " : l.t}</span>
							<code>{l.text}</code>
						</div>
					))}
				</div>
			))}
		</div>
	);
}
