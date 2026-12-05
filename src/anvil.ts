import { QuenchError } from "./errors.ts";

export type AnvilProcess = {
	url: string;
	stop(): void;
};

/** Start anvil on a free port (the OS picks it), optionally forking `forkUrl`. Killed when quench exits. */
export async function spawnAnvil({ forkUrl, args = [] }: { forkUrl?: string; args?: string[] } = {}): Promise<AnvilProcess> {
	const cmd = ["anvil", "--port", "0", "--host", "127.0.0.1", ...args];
	if (forkUrl) cmd.push("--fork-url", forkUrl);
	let proc;
	try {
		proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
	} catch (err) {
		throw new QuenchError("could not run `anvil` — is Foundry installed and on your PATH?", { cause: err });
	}
	const stop = () => {
		try {
			proc.kill();
		} catch {}
	};
	process.on("exit", stop);

	// wait for "Listening on 127.0.0.1:PORT"
	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	const deadline = Date.now() + (forkUrl ? 60_000 : 15_000);
	while (Date.now() < deadline) {
		const { value, done } = await Promise.race([
			reader.read(),
			Bun.sleep(deadline - Date.now()).then(() => ({ value: undefined, done: true })),
		]);
		if (done) break;
		buf += decoder.decode(value, { stream: true });
		const m = buf.match(/Listening on ([\d.]+:\d+)/);
		if (m) {
			// keep draining stdout so anvil never blocks on a full pipe
			void (async () => {
				try {
					while (!(await reader.read()).done);
				} catch {}
			})();
			return { url: `http://${m[1]}`, stop };
		}
	}
	stop();
	const stderr = await new Response(proc.stderr).text().catch(() => "");
	throw new QuenchError(`anvil did not start${forkUrl ? " (fork)" : ""}:\n${(stderr || buf).trim().split("\n").slice(-5).join("\n")}`);
}
