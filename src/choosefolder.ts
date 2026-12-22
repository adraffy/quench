// The system's own "choose a folder" dialog, for a page on quench's machine (isLocalClient): a browser
// never tells a page where a folder it picked is, so quench opens the dialog itself.

import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { QuenchError } from "./errors.ts";

const PROMPT = "Choose a folder with deployments";

// the folder to start in is an argument (or an environment variable), never part of the script
const MAC = `on run argv
	activate
	return POSIX path of (choose folder with prompt "${PROMPT}" default location (POSIX file (item 1 of argv)))
end run`;

const WINDOWS = `Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = '${PROMPT}'
$d.SelectedPath = $env:QUENCH_CHOOSE_FROM
$top = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
if ($d.ShowDialog($top) -eq 'OK') { $d.SelectedPath }`;

/** The command that asks for a folder, starting in `from`, and prints its path. Undefined: this machine has none. */
export function chooserCommand(from: string, platform = process.platform, has: (name: string) => boolean = (name) => !!Bun.which(name)): string[] | undefined {
	if (platform === "darwin") return ["osascript", "-e", MAC, from];
	if (platform === "win32") return ["powershell.exe", "-NoProfile", "-STA", "-Command", WINDOWS];
	if (has("zenity")) return ["zenity", "--file-selection", "--directory", `--title=${PROMPT}`, `--filename=${join(from, "/")}`];
	if (has("kdialog")) return ["kdialog", "--title", PROMPT, "--getexistingdirectory", from];
	return undefined;
}

/** The folder someone chose in `command`'s dialog, or null when they cancelled. `signal` closes the dialog. */
export async function chooseFolder(from: string, signal?: AbortSignal, command = chooserCommand(from)): Promise<string | null> {
	if (!command) throw new QuenchError("no folder dialog on this machine (zenity or kdialog); type the path");
	const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal, env: { ...process.env, QUENCH_CHOOSE_FROM: from } });
	const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (signal?.aborted) return null;
	const path = out.replace(/\r?\n$/, "");
	if (code === 0) return path || null;
	// cancelled: osascript says so with -128; zenity and kdialog exit with 1 (and may grumble on stderr)
	if (command[0] === "osascript" ? err.includes("(-128)") : code === 1) return null;
	throw new QuenchError(`the folder dialog failed: ${err.trim().split("\n")[0] || `exit code ${code}`}`);
}

/** `path` as someone would type it: relative to the project when it's inside. */
export function fromProject(root: string, path: string): string {
	const rel = relative(realpathSync(root), realpathSync(path));
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}
