// A plan that deploys Counter behind an ownable proxy: Counter has no upgrade code, so the proxy
// has it, for its owner to call. From the quench repo:
//   bun run try test/example/deploy/ownable.ts --anvil --dry
import { plan } from "quench";

export default plan()
	// Counter is the implementation (recorded as CounterImpl); an `owner` makes the proxy an ownable one.
	// Its constructor argument stays behind in the implementation: the proxy has its own storage, from 0
	.deploy("counter", "src/Counter.sol:Counter", [0], ({ wallet }) => ({ proxy: { owner: wallet } }))
	// counter is the proxy, with Counter's functions
	.call("increment", ({ counter }) => counter.increment())
	.compute("count", ({ counter }) => counter.count());
