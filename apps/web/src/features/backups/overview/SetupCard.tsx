import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { NAS_SHARES_HREF } from "@/features/backups/shared";
import { KindTile } from "../shell/parts";

/** What there is to do while the repository does not exist: a share, the repository, then switching backups on. */
export function SetupCard({ noShare }: { noShare: boolean }) {
	const go = useGo();
	return (
		<section className="card bk-setup" aria-label="Set up backups">
			<div className="bk-setup-h">
				<KindTile kind="neo" lg />
				<div>
					<h2>Set up backups</h2>
					<p>
						neod, your machines and your stacks are not protected yet. Backups
						go to one encrypted repository on a NAS share, and you can restore
						from it even if neod is gone.
					</p>
				</div>
			</div>
			<ol className="bk-steps">
				<li className={noShare ? "todo" : "done"}>
					<span className="n">
						{noShare ? "1" : <Icon name="check" size="xs" />}
					</span>
					<div>
						<b>A NAS share for backups</b>
						<span>
							{noShare
								? "Add a NAS share in Disk and tick “Backups” for it. This page notices it without a reload."
								: "A share for backups is set up."}
						</span>
					</div>
				</li>
				<li className="todo">
					<span className="n">2</span>
					<div>
						<b>Create the repository</b>
						<span>
							neod makes a password for it. You must store it outside neod:
							without it the backups cannot be restored.
						</span>
					</div>
				</li>
				<li className="todo">
					<span className="n">3</span>
					<div>
						<b>Turn backups on</b>
						<span>
							neod itself is backed up daily as soon as the repository exists.
							Machines and stacks you switch on one by one.
						</span>
					</div>
				</li>
			</ol>
			<div className="bk-setup-a">
				<Button
					variant="primary"
					icon="database"
					onClick={() => go("/backups/storage")}
				>
					Open Storage
				</Button>
				{noShare ? (
					<Button icon="hard-drive" onClick={() => go(NAS_SHARES_HREF)}>
						Open Disk
					</Button>
				) : null}
			</div>
		</section>
	);
}
