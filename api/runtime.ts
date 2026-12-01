import BoundToolRuntime, {
  type AgentSystemToolRuntimeDependencies as BoundDependencies,
} from './bound-runtime.ts';
import loadBoundToolManifest from './manifest-binding.ts';
import type AgentManifestService from '../manifest/service.ts';

export interface AgentSystemToolRuntimeDependencies extends Omit<
  BoundDependencies,
  'loadManifest'
> {
  manifestService: Pick<AgentManifestService, 'loadForAgentId' | 'loadForCommandDirectory'>;
}

/** Bind the shared execution runtime to OpenClaw's native invocation. */
export default class AgentSystemToolRuntime extends BoundToolRuntime {
  constructor(dependencies: AgentSystemToolRuntimeDependencies) {
    super({
      ...dependencies,
      loadManifest: (scope) => loadBoundToolManifest(dependencies.manifestService, scope),
    });
  }
}
