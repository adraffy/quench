import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PublicClient } from "viem";
import { getAddress } from "viem";
import type { AnvilProcess } from "./anvil.ts";
import { spawnAnvil } from "./anvil.ts";
import { lastStale, loadArtifacts } from "./artifacts.ts";
import { findChain, resolveChain } from "./chain.ts";
import { CREATEX, LOCAL_CREATEX_CODE } from "./createx.ts";
import type { Context } from "./deploy.ts";
import { loadProject } from "./project.ts";
import type { ServerOptions } from "./server.ts";
import { startServer } from "./server.ts";
import { writeTypes } from "./script/typegen.ts";
import { Store } from "./store.ts";

export type AppOptions = ServerOptions & {
	cwd?: string;
	chain?: string;
	rpc?: string;
	build?: boolean;
	quiet?: boolean;
	/** Start a throwaway anvil: fresh, or a fork of --chain/--rpc when either is given. */
	anvil?: boolean;
	/** Foundry profile (default: $FOUNDRY_PROFILE, else `quench` if foundry.toml has it) */
	profile?: string;
};

export type AppContext = Context & {
	root: string;
	/** artifacts in out/ ignored as left over from an older build */
	staleArtifacts: string[];
	cleanup(): void;
};

export type AnvilNodeInfo = {
	currentBlockNumber: string;
	environment: { chainId: number };
	forkConfig?: { forkUrl: string | null; forkBlockNumber: number | null };
};

/** `anvil_nodeInfo`, or undefined if the node isn't anvil. */
export async function anvilNodeInfo(client: PublicClient): Promise<AnvilNodeInfo | undefined> {
	try {
		return (await client.request({ method: "anvil_nodeInfo" } as never)) as AnvilNodeInfo;
	} catch {
		return undefined;
	}
}

export async function createContext(opts: AppOptions = {}): Promise<AppContext> {
	const project = await loadProject(opts.cwd ?? process.cwd(), { build: opts.build ?? true, quiet: opts.quiet, profile: opts.profile });
	const contracts = loadArtifacts(project);
	const staleArtifacts = lastStale;
	// refresh editor types if the project uses them (quench new / quench types created .quench/)
	if (existsSync(join(project.root, ".quench"))) writeTypes(project.root, contracts);
	const endpoints = project.config.rpc_endpoints;

	let proc: AnvilProcess | undefined;
	let chainRef = opts.chain;
	let rpc = opts.rpc;
	if (opts.anvil) {
		const forking = opts.chain !== undefined || opts.rpc !== undefined;
		const upstream = forking ? await resolveChain({ chain: opts.chain, rpc: opts.rpc, endpoints }) : undefined;
		proc = await spawnAnvil({ forkUrl: upstream?.rpcUrl });
		chainRef = undefined;
		rpc = proc.url;
	}

	const tmp: string[] = [];
	const cleanup = () => {
		proc?.stop();
		for (const d of tmp) rmSync(d, { recursive: true, force: true });
	};
	process.on("exit", cleanup);

	try {
		const chain = await resolveChain({ chain: chainRef, rpc, endpoints });
		const id = chain.chain.id;
		const info = await anvilNodeInfo(chain.client);
		if (!info) {
			return { root: project.root, project, chain, store: new Store(project.root, id), contracts, staleArtifacts, cleanup };
		}

		// Anvil (ours or one --rpc points at): unlocked test accounts, no explorer, throwaway records.
		const forkUrl = info.forkConfig?.forkUrl ?? null;
		const forkName = forkUrl ? (findChain(id)?.name ?? `chain ${id}`) : null;
		chain.chain = { ...chain.chain, name: forkName ? `${forkName} fork` : "Anvil", blockExplorers: undefined };
		if (proc && !forkUrl && !chain.create3) {
			await chain.client.request({ method: "anvil_setCode", params: [CREATEX, LOCAL_CREATEX_CODE] } as never);
			chain.create3 = true;
		}
		const accounts = ((await chain.client.request({ method: "eth_accounts" } as never)) as string[]).map((a) => getAddress(a));
		const dir = mkdtempSync(join(tmpdir(), "quench-anvil-"));
		tmp.push(dir);
		const store = new Store(project.root, id, {
			dir: join(dir, String(id)),
			// on a fork the real chain's contracts exist too: show their records read-only
			baseDir: forkUrl ? join(project.root, "deployments", String(id)) : undefined,
			ephemeral: true,
		});
		return {
			root: project.root,
			project,
			chain,
			store,
			contracts,
			staleArtifacts,
			anvil: {
				url: chain.rpcUrl,
				fork: forkName,
				forkBlock: info.forkConfig?.forkBlockNumber ?? null,
				spawned: !!proc,
				accounts,
			},
			cleanup,
		};
	} catch (err) {
		cleanup();
		throw err;
	}
}

export async function startApp(opts: AppOptions = {}) {
	const ctx = await createContext(opts);
	const server = startServer(ctx, opts);
	return { ctx, server };
}
