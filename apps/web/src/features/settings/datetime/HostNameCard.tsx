import { CLOUD_INIT_TEXT, hostNameProblem } from "@neo/shared";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import { errorText } from "../format";
import { openAfterRename } from "./address";
import { useSavedWithoutRestart } from "./saved";
import type { Restart, Time } from "./types";

/** What the dialog says before a rename: what changes, what stays, what the owner does by hand, where neod opens then. */
function Consequences({ then }: { then: ReturnType<typeof openAfterRename> }) {
	return (
		<>
			<h3 className="dt-sub">What changes</h3>
			<ul className="dt-list">
				<li>
					The name on your network and in a terminal. Your router learns it when
					it next renews this server's address, and then forgets the old one.
				</li>
				<li>
					neod restarts, which takes about 10 seconds. Terminal sessions keep
					running.
				</li>
				<li>
					The panel shows the new name, unless you gave this server one of your
					own under Settings &gt; Boxes. Its Tailscale name may change too.
				</li>
			</ul>
			<h3 className="dt-sub">What stays</h3>
			<ul className="dt-list">
				<li>
					The IP address, your HTTPS names and certificates, passkeys and
					Cloudflare.
				</li>
				<li>Backups, and their folder on the NAS.</li>
				<li>Addresses neod answers on now stay allowed.</li>
				<li>
					An encrypted server's unlock computer in Tailscale keeps the old name.
				</li>
			</ul>
			<h3 className="dt-sub">What you change by hand</h3>
			<ul className="dt-list">
				<li>
					Bookmarks and home-screen icons that use the old name, computers that
					save memory here or use neod over MCP by that name, and a NAS that
					lets this server in by name.
				</li>
			</ul>
			<p className="set-note">
				Links in mails from neod to a plain or a Tailscale address use the new
				name once neod has restarted, even where your Tailscale name does not
				change with it.
			</p>
			<h3 className="dt-sub">Where to open neod afterwards</h3>
			<ul className="dt-addresses">
				{then.addresses.map((address) => (
					<li key={address}>
						<code>{address}</code>
					</li>
				))}
			</ul>
			{then.meanwhile ? (
				<p className="set-note">
					The address you use now, <code>{then.meanwhile}</code>, works until
					your network has learned the new name.
				</p>
			) : null}
			<p className="set-note">You may be asked for your password.</p>
		</>
	);
}

export function HostNameCard({
	time,
	blocked,
	onRestart,
}: {
	time: Time;
	blocked: boolean;
	onRestart: (restart: Restart) => void;
}) {
	const toast = useToast();
	const savedWithoutRestart = useSavedWithoutRestart();
	const retryAfterConfirm = useRetryAfterConfirm();
	// null: the name of the host, also after it changed
	const [typed, setTyped] = useState<string | null>(null);
	// the name the dialog asks about, or null while it is closed
	const [asked, setAsked] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const current = time.hostName;
	const name = typed ?? current;
	const problem = typed === null ? null : hostNameProblem(typed);
	const moved = useMovedOn(current, typed !== null);
	const unfinished = time.renameUnfinished;
	const fixed = blocked || time.cloudInit;
	const then = openAfterRename(
		time.open,
		asked ?? name,
		window.location.origin,
	);
	// the dialog asks about the name before a rename that stopped: the change is taken back
	const keeps =
		unfinished !== null && asked === unfinished.was && asked !== unfinished.to;

	const ask = (event: FormEvent) => {
		event.preventDefault();
		if (!fixed && !problem && name !== current) setAsked(name);
	};

	const rename = async (to: string) => {
		setSaving(true);
		try {
			const { replaces, notRestarted } = await retryAfterConfirm(
				() => trpcClient.host.name.set.mutate({ name: to }),
				{ summary: [`Host name: ${current} to ${to}`] },
			);
			if (notRestarted === undefined) {
				setTyped(null);
				onRestart(
					keeps
						? { replaces, done: `This server keeps the name ${to}` }
						: {
								replaces,
								done: `This server is now called ${to}`,
								renamed: { name: to, addresses: then.addresses },
							},
				);
			} else {
				await savedWithoutRestart(notRestarted);
				setTyped(null);
			}
		} catch (cause) {
			toast(keeps ? "The name was not kept" : "The server was not renamed", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setSaving(false);
			setAsked(null);
		}
	};

	return (
		<section aria-label="Host name">
			<SectionHead
				title="Host name"
				desc="How this machine calls itself on the network and in a terminal."
				actions={
					<Button
						size="sm"
						variant="primary"
						disabled={fixed || !!problem || name === current || saving}
						onClick={() => setAsked(name)}
					>
						Rename…
					</Button>
				}
			/>
			<form className="card card-b dt-form" onSubmit={ask}>
				{time.cloudInit ? (
					<Banner kind="info" title="This server cannot be renamed here">
						{CLOUD_INIT_TEXT}
					</Banner>
				) : null}
				{unfinished !== null ? (
					<Banner
						kind="warn"
						title={`The rename to ${unfinished.to} did not finish`}
					>
						It stopped part way. Running it again completes the change.
						{/* below the words: two buttons beside them leave a phone no room for any */}
						<span className="dt-actions">
							<Button
								size="sm"
								disabled={fixed || saving}
								onClick={() => setAsked(unfinished.to)}
							>
								Finish the rename
							</Button>
							{unfinished.was !== null && unfinished.was !== unfinished.to ? (
								<Button
									size="sm"
									disabled={fixed || saving}
									onClick={() => setAsked(unfinished.was)}
								>
									Keep {unfinished.was}
								</Button>
							) : null}
						</span>
					</Banner>
				) : null}
				<Field
					label="Host name"
					htmlFor="dt-hostname"
					help="Lower case letters, digits and hyphens."
					error={problem ?? undefined}
				>
					<Input
						id="dt-hostname"
						mono
						value={name}
						maxLength={63}
						disabled={fixed}
						autoCapitalize="none"
						autoCorrect="off"
						spellCheck={false}
						onChange={(event) => setTyped(event.target.value.toLowerCase())}
					/>
				</Field>
				<ChangedMeanwhile
					show={moved.movedOn && name !== current && !saving}
					onLoad={() => setTyped(null)}
				/>
			</form>
			<Dialog
				open={asked !== null}
				onOpenChange={(open) => !open && setAsked(null)}
				title={keeps ? `Keep the name ${asked}?` : "Rename this server?"}
				subtitle={
					keeps
						? `The rename to ${unfinished?.to} is taken back`
						: `${current} → ${asked ?? name}`
				}
				icon="server"
				footer={
					<>
						<Button onClick={() => setAsked(null)}>Cancel</Button>
						<Button
							variant="primary"
							loading={saving}
							onClick={() => asked !== null && void rename(asked)}
						>
							{keeps ? "Keep and restart" : "Rename and restart"}
						</Button>
					</>
				}
			>
				{keeps ? (
					<>
						<ul className="dt-list">
							<li>
								neod restarts, which takes about 10 seconds. Terminal sessions
								keep running.
							</li>
							<li>The server takes the name {asked} again.</li>
						</ul>
						<p className="set-note">You may be asked for your password.</p>
					</>
				) : (
					<Consequences then={then} />
				)}
			</Dialog>
		</section>
	);
}
