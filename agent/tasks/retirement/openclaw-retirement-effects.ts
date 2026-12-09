import { isDeepStrictEqual } from 'node:util';
import type OpenClawDispatchStore from '../dispatch/openclaw-dispatch-state.ts';
import { workflowFailureStep } from '../workflow-failure.ts';
import GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import { selectOpenClawTaskContext } from '../context/openclaw-task-context.ts';
import type { AgentManifest } from '../../../manifest/types.ts';
import type { OpenClawTaskDependencies } from '../dispatch/openclaw-dispatch-context.ts';
import reconcileRetirementEffects from './reconcile-retirement-effects.ts';

/** recovery remains available to explicit invocations even without an intake schedule or task. */
export default async function reconcileOpenClawRetirementEffects(input: {
  dependencies: OpenClawTaskDependencies;
  manifest: AgentManifest;
  workspace: string;
  signal?: AbortSignal;
}) {
  const { dependencies: deps, manifest, workspace } = input;
  const current = await selectOpenClawTaskContext(deps.taskContext, manifest, workspace);
  const store = current.dispatch(deps.root);
  const selection = { manifest, workspaceDir: workspace };
  const signal = input.signal ?? AbortSignal.timeout(20_000);
  let connection: ReturnType<typeof deps.connect> | undefined;
  const connect = () => (connection ??= deps.connect(selection, signal));
  await reconcileStoredRetirementEffects(store, {
      review: async () => {
        const provider = await connect();
        if (!(provider instanceof GitHubWorkEventClient))
          throw new Error('retirement-review-provider-required');
        return provider;
      },
      comments: async () => {
        if (!deps.feedbackConnect) throw new Error('feedback-provider-unavailable');
        return deps.feedbackConnect(selection, signal, await connect());
      },
      delivery: async () => {
        if (!deps.retirementDelivery) throw new Error('retirement-delivery-provider-unavailable');
        return deps.retirementDelivery(selection, signal, await connect());
      },
  }, signal);
}

export async function reconcileStoredRetirementEffects(
  store: OpenClawDispatchStore,
  providers: Omit<Parameters<typeof reconcileRetirementEffects>[0], 'effects' | 'save'>,
  signal: AbortSignal,
) {
  const snapshot = await store.read();
  for (const receipt of snapshot.retirementEffects ?? []) {
    signal.throwIfAborted();
    const effects = [structuredClone(receipt)];
    await reconcileRetirementEffects({
      ...providers,
      effects,
      save: () => workflowFailureStep('retirement-effect-checkpoint', () =>
        store.transaction(async (state, commit) => {
          if (state.resetGeneration !== snapshot.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          const pending = state.retirementEffects;
          const index = pending?.findIndex((entry) => entry.id === receipt.id) ?? -1;
          // A concurrent observation already settled or updated this receipt.
          if (!pending || index < 0 || !isDeepStrictEqual(pending[index], receipt)) return;
          if (effects.length) pending[index] = effects[0]!;
          else pending.splice(index, 1);
          await commit();
        }, { signal }),
      ),
    });
  }
}
