import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { worksAt } from "@/features/settings/guests/model";
import { SignInPanel } from "./SignInPanel";
import { useSignInDraft } from "./useSignInDraft";

/** The sign-in settings of an address that exists. Mounted only while open, so every opening starts from the server. */
export function SignInDialog({
	routeId,
	open,
	onOpenChange,
}: {
	routeId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return open ? (
		<Open routeId={routeId} onClose={() => onOpenChange(false)} />
	) : null;
}

function Open({ routeId, onClose }: { routeId: string; onClose: () => void }) {
	const sign = useSignInDraft(routeId);
	const toast = useToast();
	const address = sign.address;

	const save = async () => {
		const result = await sign.save();
		if (result === "saved")
			toast("Saved", {
				kind: "success",
				sub: worksAt(address?.behindAccess),
			});
		if (result === "saved" || result === "unchanged") onClose();
	};

	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={`Edit ${address?.label ?? "address"}`}
			subtitle={
				address ? `${address.host} · Private network` : "Private network"
			}
			icon="lock"
			size="md"
			phone="full"
			footer={
				<>
					{sign.needsTick ? (
						<span className="al-note mr-auto">Tick the box to save</span>
					) : null}
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={sign.saving}
						disabled={!address || sign.needsTick || sign.saving}
						onClick={() => void save()}
					>
						Save changes
					</Button>
				</>
			}
		>
			<SignInPanel sign={sign} onClose={onClose} />
		</Dialog>
	);
}
