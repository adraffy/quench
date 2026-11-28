import { loadArtifacts } from "./artifacts.ts";
import { resolveChain } from "./chain.ts";
import type { Context } from "./deploy.ts";
import { loadProject } from "./project.ts";
import type { ServerOptions } from "./server.ts";
import { startServer } from "./server.ts";
import { Store } from "./store.ts";

export type AppOptions = ServerOptions & {
	cwd?: string;
	chain?: string;
	rpc?: string;
	build?: boolean;
	quiet?: boolean;
};

export async function createContext(opts: AppOptions = {}): Promise<Context & { root: string }> {
	const project = await loadProject(opts.cwd ?? process.cwd(), { build: opts.build ?? true, quiet: opts.quiet });
	const contracts = loadArtifacts(project);
	const chain = await resolveChain({ chain: opts.chain, rpc: opts.rpc, endpoints: project.config.rpc_endpoints });
	const store = new Store(project.root, chain.chain.id);
	return { root: project.root, chain, store, contracts };
}

export async function startApp(opts: AppOptions = {}) {
	const ctx = await createContext(opts);
	const server = startServer(ctx, opts);
	return { ctx, server };
}
