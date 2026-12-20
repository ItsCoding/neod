import { createRootRoute, Outlet } from "@tanstack/react-router";
import { ToastProvider } from "@/components/ui/toast";
import { ThemeProvider } from "@/lib/theme";

function RootLayout() {
	return (
		<ThemeProvider>
			<ToastProvider>
				<Outlet />
			</ToastProvider>
		</ThemeProvider>
	);
}

export const rootRoute = createRootRoute({ component: RootLayout });
