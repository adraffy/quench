// However quench is stopped, the anvils it started stop with it.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempProject } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let project: ReturnType<typeof tempProject>;
let config: string;

beforeAll(() => {
	project = tempProject();
	config = mkdtempSync(join(tmpdir(), "quench-config-"));
	mkdirSync(join(project.dir, "deploy"), { recursive: true });
	// a plan that's still being simulated when the signal comes
	writeFileSync(join(project.dir, "deploy", "slow.ts"), `import { plan } from "quench";\nexport default plan().compute("wait", async ({ log }) => { console.log("SIMULATING"); await new Promise((r) => setTimeout(r, 60_000)); return 1; });\n`);
});
afterAll(() => {
	project?.cleanup();
	if (config) rmSync(config, { recursive: true, force: true });
});

const anvilsOf = (pid: number) => Bun.spawnSync(["pgrep", "-P", String(pid), "anvil"]).stdout.toString().trim().split("\n").filter(Boolean).map(Number);
const alive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

/** quench in a terminal of its own, once it has printed `ready`, with the anvils it's running. */
async function inTerminal(args: string[], ready: string) {
	let out = "";
	const p = Bun.spawn([process.execPath, CLI, ...args, "--anvil"], {
		cwd: project.dir,
		env: { ...process.env, NO_COLOR: "1", QUENCH_CONFIG_DIR: config },
		terminal: { cols: 120, rows: 40, data: (_, d) => void (out += new TextDecoder().decode(d)) },
	});
	for (const end = Date.now() + 25_000; !out.includes(ready); await Bun.sleep(25)) {
		if (Date.now() < end && p.exitCode === null) continue;
		p.kill("SIGKILL");
		throw new Error(`no "${ready}" in:\n${out}`);
	}
	return { p, anvils: anvilsOf(p.pid) };
}

/** Waits for the anvils to stop (not long: an orphan may still die later, on its closed output); the ones that don't are stopped here, and returned. */
async function leftOver(anvils: number[]) {
	for (const end = Date.now() + 1_000; anvils.some(alive) && Date.now() < end; ) await Bun.sleep(25);
	const left = anvils.filter(alive);
	for (const pid of left) process.kill(pid, "SIGKILL");
	return left;
}

const PICKER = ["--no-open", "--port", "0"];

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	test(`${signal} stops anvil, with the page up`, async () => {
		const { p, anvils } = await inTerminal(PICKER, "#t=");
		expect(anvils).toHaveLength(1);
		p.kill(signal);
		expect(await p.exited).toBe(0);
		expect(await leftOver(anvils)).toEqual([]);
	}, 40_000);

	test(`${signal} stops both anvils, simulating a plan`, async () => {
		const { p, anvils } = await inTerminal(["deploy/slow.ts", "--dry"], "SIMULATING");
		expect(anvils).toHaveLength(2);
		p.kill(signal);
		expect(await p.exited).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
		expect(p.signalCode).toBeNull(); // it exited, rather than being killed
		expect(await leftOver(anvils)).toEqual([]);
	}, 40_000);
}

test("closing the terminal stops anvil", async () => {
	const { p, anvils } = await inTerminal(PICKER, "#t=");
	p.terminal!.close();
	await Promise.race([p.exited, Bun.sleep(5_000)]);
	expect(await leftOver(anvils)).toEqual([]);
	p.kill("SIGKILL");
}, 40_000);

test("under nohup, a hangup doesn't stop quench", async () => {
	// nohup sends the output to a file, so ask the port
	const probe = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = probe.port!;
	await probe.stop(true);
	const p = Bun.spawn(["nohup", process.execPath, CLI, "--no-open", "--port", String(port), "--anvil"], {
		cwd: project.dir,
		env: { ...process.env, NO_COLOR: "1", QUENCH_CONFIG_DIR: config },
		terminal: { cols: 120, rows: 40, data() {} },
	});
	const up = () => fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false);
	try {
		for (const end = Date.now() + 25_000; !(await up()) && Date.now() < end; ) await Bun.sleep(50);
		p.kill("SIGHUP");
		await Bun.sleep(500);
		expect(await up()).toBe(true);
	} finally {
		const anvils = anvilsOf(p.pid);
		p.kill("SIGTERM");
		await p.exited;
		expect(await leftOver(anvils)).toEqual([]);
	}
}, 40_000);
