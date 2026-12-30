import type { OsFamily } from "@neo/shared";
import { Switch } from "@/components/ui/fields";

/**
 * "Give it its own identity", for a copy of a machine: what the copy gets, and what stays the same without it. neod does it at the first
 * start of a Linux system; where it cannot, the page of the copy has the commands (the server's words).
 */
export function IdentityChoice({
	source,
	family,
	checked,
	onChange,
}: {
	/** What it is a copy of. */
	source: string;
	/** The system of the source; not known for an image. */
	family: OsFamily;
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<div className="fgroup">
			<div className="fgroup-b">
				<Switch
					label="Give it its own identity"
					desc={
						family === "windows"
							? "neod cannot do this in Windows itself. Turn it on, and the page of the copy says what to run there."
							: family === "other"
								? "Its own name, machine ID and SSH host keys. neod can do it in most Linux systems; where it cannot, the page of the copy says what to run."
								: "Its own name, machine ID and SSH host keys, made at its first start."
					}
					checked={checked}
					onChange={(event) => onChange(event.target.checked)}
				/>
				<p className="help">
					{checked && family === "windows"
						? `Until you have run it, the copy has the identity of ${source}: do not run both at once.`
						: checked
							? `Start the copy while ${source} is off: until its first start is through, both answer with the same keys and may get the same address.`
							: `It stays an exact copy: other computers cannot tell it from ${source}, and the two may get the same address. Do not run both at once.`}
				</p>
			</div>
		</div>
	);
}
