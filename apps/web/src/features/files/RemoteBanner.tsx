import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useTerminalCd } from "./terminal-bridge";

/**
 * Above the files of a machine (the remote view the Terminal's Files button opens): which machine these files are on, so they
 * are never taken for the host's, and the way back. With a session whose terminal this device controls it also offers to
 * change that terminal to the folder shown, which brings the Terminal forward.
 */
export function RemoteBanner({
	target,
	address,
	session,
	path,
	onBack,
}: {
	/** The machine's name. */
	target: string;
	/** Where the machine is on the network, when known. */
	address?: string;
	/** The terminal session the view was opened from. */
	session?: string;
	/** The folder shown. */
	path: string;
	/** Runs instead of going to the host's files at once (the page asks about unsaved text first). */
	onBack?: () => void;
}) {
	const go = useGo();
	const cd = useTerminalCd(session);
	return (
		<section className="fb-remote" aria-label="Remote files">
			<Icon name="monitor" size="sm" className="fb-remote-ico" />
			<b className="fb-remote-name">{target}</b>
			<Badge kind="info">Remote</Badge>
			{address ? <span className="fb-remote-addr">{address}</span> : null}
			<span className="grow" />
			{session && cd ? (
				<Button
					size="sm"
					icon="terminal"
					onClick={() => {
						cd(path);
						go(`/terminal/${session}`);
					}}
				>
					Open this folder in the terminal
				</Button>
			) : null}
			<Button
				size="sm"
				icon="arrow-left"
				onClick={() => (onBack ? onBack() : go("/files"))}
			>
				Back to your files
			</Button>
		</section>
	);
}
