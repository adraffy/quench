// styles.css is compiled by the server (src/ui-css.ts) and served as /main.css
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { applyTheme } from "./lib/theme.ts";

applyTheme();

createRoot(document.getElementById("app")!).render(
	<StrictMode>
		<TooltipProvider delayDuration={300}>
			<App />
		</TooltipProvider>
	</StrictMode>,
);
