import type { TerminalSession } from "@neo/shared";
import * as Popover from "@radix-ui/react-popover";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import { chordKeys } from "@/features/desktop/shortcut-labels";
import { useTerminalCommands } from "./commands";
import { oneEnter } from "./new-session";
import { TargetPicker } from "./TargetPicker";
import type { Starter } from "./useNewSession";
import "./start.css";

/**
 * "+" and its arrow (card 14, 3.5). "+" starts a session at once where the terminal in front runs; the arrow picks another
 * place. Where "+" cannot start there, the arrow's list opens and says why.
 */
export function NewTabButton({
	starter,
	active,
}: {
	starter: Starter;
	/** The session in front of this window. */
	active: TerminalSession | undefined;
}) {
	const [open, setOpen] = useState<{ notice?: string | undefined }>();
	const plus = starter.plus(active);
	const off = starter.viewOnly;
	const { window } = starter;

	const press = () => {
		if (off) return;
		void starter.start(plus.target).then((result) => {
			// refused by neod: the toast says why, and the list offers another place
			if (result.kind === "failed") setOpen({});
			if (result.kind !== "blocked") return;
			// the row of the target says why; a target that is not listed has none
			const listed = starter.targets?.some((t) => t.id === plus.target);
			setOpen({
				notice: listed ? undefined : `${plus.label}: ${result.reason}`,
			});
		});
	};
	useTerminalCommands(window ?? "", {
		...(window && !off ? { new: press, picker: () => setOpen({}) } : undefined),
	});

	const keys = window ? ` (${chordKeys("T").join("+")})` : "";
	const tip = off
		? starter.noNetworkReason
		: `New session on ${plus.label}${keys}`;
	return (
		<div className="trm-new">
			<Tip text={tip}>
				<button
					type="button"
					className="btn btn-ghost btn-sm btn-icon trm-plus"
					aria-label="New session"
					aria-disabled={off || undefined}
					onKeyDown={oneEnter}
					// a double click starts one session
					onClick={(event) => {
						if (event.detail <= 1) press();
					}}
				>
					<Icon name="plus" />
				</button>
			</Tip>
			<Popover.Root
				open={open !== undefined}
				onOpenChange={(next) => setOpen(next ? {} : undefined)}
			>
				<Popover.Trigger asChild>
					<button
						type="button"
						className="btn btn-ghost btn-sm btn-icon trm-plus-more"
						aria-label="Choose where to start a session"
						disabled={off}
					>
						<Icon name="chevron-down" size="sm" />
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						className="menu rx trm-pick-menu"
						align="end"
						sideOffset={6}
						collisionPadding={8}
						aria-label="New session"
					>
						<TargetPicker
							starter={starter}
							plus={plus}
							notice={open?.notice}
							onDone={() => setOpen(undefined)}
						/>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
		</div>
	);
}
