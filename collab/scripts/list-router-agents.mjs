import { defaultModelFor, routerAgents } from '../src/runtime/agent-runtime.mjs';

const models = routerAgents.map((agent) => ({ agent, id: defaultModelFor(agent) }));
process.stdout.write(JSON.stringify(models) + '\n');
