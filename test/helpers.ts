import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAnvil } from "../src/anvil.ts";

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

/** An anvil for a test, on a port the OS picks (a random one could be taken, and anvil would just exit). */
export function startAnvil(extra: string[] = []) {
	return spawnAnvil({ args: extra });
}
