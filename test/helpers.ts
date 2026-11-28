import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const FIXTURE = join(import.meta.dir, "fixtures", "project");

// keep the developer's real ~/.config/quench/.env out of tests
process.env.QUENCH_CONFIG_DIR = mkdtempSync(join(tmpdir(), "quench-config-"));

export const EXAMPLE = join(import.meta.dir, "example");

/** Copy a test project (sources only; default: the fixture) into a temp dir. */
export function tempProject(from = FIXTURE) {
	const dir = mkdtempSync(join(tmpdir(), "quench-test-"));
	cpSync(from, dir, {
		recursive: true,
		filter: (src) => !/\/(out|cache|deployments)(\/|$)/.test(src.slice(from.length)),
	});
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function startAnvil(extra: string[] = []) {
	const port = 20000 + Math.floor(Math.random() * 20000);
	const proc = Bun.spawn(["anvil", "--port", String(port), "--silent", ...extra], { stdout: "ignore", stderr: "ignore" });
	const url = `http://127.0.0.1:${port}`;
	for (let i = 0; i < 100; i++) {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
			});
			if (res.ok) return { url, stop: () => proc.kill() };
		} catch {}
		await Bun.sleep(50);
	}
	proc.kill();
	throw new Error("anvil did not start");
}
