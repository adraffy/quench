/** Running over SSH? Then there's no local browser to open; print a tunnel hint instead. */
export function isRemoteSession() {
	return !!(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY);
}

/** Can we open a browser here? */
export function canOpenBrowser() {
	if (isRemoteSession()) return false;
	if (process.env.BROWSER) return true;
	if (process.platform === "darwin" || process.platform === "win32") return true;
	return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/** Best-effort: open `url` in the user's browser. Returns false if it couldn't. */
export function openBrowser(url: string): boolean {
	const browser = process.env.BROWSER?.split(":")[0];
	const cmd = browser
		? [browser, url]
		: process.platform === "darwin"
			? ["open", url]
			: process.platform === "win32"
				? ["cmd", "/c", "start", "", url]
				: ["xdg-open", url];
	try {
		Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).unref();
		return true;
	} catch {
		return false;
	}
}
