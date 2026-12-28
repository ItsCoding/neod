import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { errorText } from "@/lib/errors";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { useComputers } from "./queries";
import { visible } from "./safe-text";

/** How long a command is good (the server's limit), and how often the list is read while waiting. */
const COMMAND_MS = 10 * 60_000;
const WATCH_MS = 2_000;

const clockText = (ms: number) => {
	const s = Math.max(0, Math.ceil(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * "Add a computer": one command to run there, good once for ten minutes. neod says nothing when it is used, so the list of
 * computers is watched for one that was not there before.
 */
export function AddComputerDialog({ onClose }: { onClose: () => void }) {
	// each command is its own question: whatever reads the page again is given the command already made
	const [attempt, setAttempt] = useState(() => Date.now());
	const queryClient = useQueryClient();
	const invite = useQuery({
		queryKey: ["memory-invite", attempt],
		meta: { once: true },
		queryFn: async ({ queryKey }) => {
			const had = queryClient.getQueryData<{
				command: string;
				cliCommand?: string;
				known: string[];
				deadline: number;
			}>(queryKey);
			if (had) return had;
			const before = await trpcClient.memory.computers.list.query();
			const made = await trpcClient.memory.invite.mutate();
			const left = made.expiresAt - Date.now();
			return {
				command: made.command,
				cliCommand: made.cliCommand,
				known: before.map((c) => c.id),
				// a browser whose clock is off still counts ten minutes
				deadline:
					Date.now() + (left > 0 && left <= COMMAND_MS ? left : COMMAND_MS),
			};
		},
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const computers = useComputers(WATCH_MS);
	// asked to copy: from then on the computer is waited for, also where the browser gives no clipboard (plain http)
	const [copied, setCopied] = useState<boolean>();
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);

	const data = invite.data;
	const arrivedNow = data
		? computers.data?.find(
				(c) => c.removedAt === null && !data.known.includes(c.id),
			)
		: undefined;
	// what arrived stays said, whatever the list says later
	const arrived = useRef<{ name: string }>(undefined);
	if (arrivedNow) arrived.current = { name: arrivedNow.name };

	const copy = () => {
		if (!data) return;
		void copyText(data.command).then(setCopied);
	};
	const again = () => {
		setCopied(undefined);
		arrived.current = undefined;
		setAttempt(Date.now());
	};

	const frame = (props: {
		icon: "laptop" | "check-circle" | "clock";
		title: string;
		subtitle?: string;
		footer: React.ReactNode;
		small?: boolean;
		children: React.ReactNode;
	}) => (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			icon={props.icon}
			title={props.title}
			subtitle={props.subtitle}
			size={props.small ? "sm" : "md"}
			footer={props.footer}
		>
			{props.children}
		</Dialog>
	);

	if (arrived.current) {
		const name = visible(arrived.current.name);
		return frame({
			icon: "check-circle",
			title: `${name} is connected`,
			small: true,
			footer: (
				<Button variant="primary" data-autofocus onClick={onClose}>
					Done
				</Button>
			),
			children: (
				<p className="mm-p">
					{data?.cliCommand
						? `Nothing has been sent yet. Run neod memory on ${name} to choose its projects, or open Claude Code in one: it asks there whether neod should remember it.`
						: `Nothing has been sent yet. Open Claude Code in a project on ${name}: it asks there whether neod should remember it.`}
				</p>
			),
		});
	}
	if (data && now >= data.deadline)
		return frame({
			icon: "clock",
			title: "The command has expired",
			small: true,
			footer: (
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" data-autofocus onClick={again}>
						Make a new command
					</Button>
				</>
			),
			children: (
				<p className="mm-p">
					No computer used it within 10 minutes. It no longer works.
				</p>
			),
		});
	return frame({
		icon: "laptop",
		title: "Add a computer",
		subtitle: "For one computer with Claude Code.",
		footer: (
			<>
				<Button onClick={onClose}>Cancel</Button>
				<Button
					variant="primary"
					data-autofocus
					icon={copied ? "check" : "copy"}
					disabled={!data}
					onClick={copy}
				>
					{copied ? "Copied" : "Copy command"}
				</Button>
			</>
		),
		children: invite.error ? (
			<Banner kind="error" title="No command could be made">
				{errorText(invite.error)}
			</Banner>
		) : (
			<>
				<p className="mm-p">
					Run this in a terminal on the computer you want to add.
				</p>
				<div className="mm-cmdbox">
					<code>{data?.command ?? "…"}</code>
					<button
						type="button"
						className="icon-btn"
						aria-label="Copy the command"
						disabled={!data}
						onClick={copy}
					>
						<Icon name={copied ? "check" : "copy"} />
					</button>
				</div>
				{data ? (
					<p className="mm-p t12 dim">
						Works once, for <span>{clockText(data.deadline - now)}</span> more.
						It gives that computer its own access to neod.
					</p>
				) : null}
				{data?.cliCommand ? (
					<p className="mm-p t12 dim">
						A computer connected before gets the neod command, which ticks many
						projects at once, with:{" "}
						<code className="mm-cli">{data.cliCommand}</code>
					</p>
				) : null}
				{copied === false ? (
					<p className="mm-p t12">
						The browser did not allow copying. Select the command and copy it.
					</p>
				) : null}
				{copied === undefined ? null : (
					<div className="mm-wait" role="status">
						<Icon name="loader" spin />
						<span>Waiting for the computer…</span>
					</div>
				)}
			</>
		),
	});
}
