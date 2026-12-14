import type { codexDispatchNative } from './tasks/dispatch/codex-dispatch-native.ts';
import type { DispatchState } from './tasks/dispatch/codex-dispatch-state.ts';

type State = Pick<DispatchState, 'run' | 'checked' | 'reviewRun'>;
type Occurrence = Awaited<ReturnType<ReturnType<typeof codexDispatchNative>['occurrence']>>;

/** check scheduling once per native occurrence; pause never revokes an accepted run. */
export default async function acceptCodexIntakeOccurrence(
  state: State,
  occurrence: Occurrence,
  assertActive: () => Promise<unknown>,
  save: () => Promise<void>,
  key: 'run' | 'reviewRun' = 'run',
) {
  if (state[key]?.id === occurrence.id) {
    if (state[key].automationId !== occurrence.automationId)
      throw new Error('dispatch-occurrence-mismatch');
    return;
  }
  await assertActive();
  state[key] = { ...occurrence, actions: 0 };
  if (key === 'run') delete state.checked;
  await save();
}
