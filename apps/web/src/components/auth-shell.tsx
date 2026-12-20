import type { ReactNode } from "react";

/** Centered card used by the login and first-run setup pages. */
export function AuthShell({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	return (
		<main className="flex min-h-dvh items-center justify-center bg-bg p-4 font-sans text-fg">
			<section className="w-full max-w-sm rounded-lg border border-line bg-surface p-6">
				<h1 className="mb-5 text-lg font-semibold">{title}</h1>
				{children}
			</section>
		</main>
	);
}
