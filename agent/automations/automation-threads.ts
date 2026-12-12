import type { AgentRows } from '../storage/workflow-records.ts';
import { withAutomationThreadLock } from '../storage/automation-backend.ts';
import {
  automationThreadNames,
  automationThreadSelection,
  type AutomationThreadSelection,
} from './automation-thread-selection.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import { AutomationError } from './automation-errors.ts';
import type { BoundStorage } from '../storage/storage-lifecycle.ts';
import nodeErrorCode from '../../utils/node-error-code.ts';
import { issuePickupAutomationId } from './issue-pickup-jobs.ts';
import type { AutomationRuntime, ResolvedAutomation } from '../../manifest/automation-schema.ts';

const maximumBytes = 1024 * 1024;
const settingsSchema = Type.Object(
  {
    model: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
const settingsUpdateSchema = Type.Object(
  {
    nativeId: Type.String(),
    incarnation: Type.Optional(Type.String()),
    desired: settingsSchema,
    baseline: settingsSchema,
    phase: Type.Union([
      Type.Literal('uncertain'),
      Type.Literal('denied'),
      Type.Literal('busy'),
      Type.Literal('unsupported'),
    ]),
  },
  { additionalProperties: false },
);

const recordSchema = Type.Object(
  {
    key: Type.String(),
    settingsUpdate: Type.Optional(settingsUpdateSchema),
    generation: Type.Optional(Type.String()),
    retiredId: Type.Optional(Type.String()),
    nativeId: Type.Optional(Type.String({ minLength: 1 })),
    phase: Type.Union([
      Type.Literal('creating'),
      Type.Literal('materializing'),
      Type.Literal('ready'),
    ]),
  },
  { additionalProperties: false },
);
export type ThreadRecord = Static<typeof recordSchema>;
function hasThreadIdentity(value: ThreadRecord) {
  return value.phase === 'creating' || !!value.nativeId;
}

export function validThreadRecord(value: unknown): value is ThreadRecord {
  return Value.Check(recordSchema, value) && hasThreadIdentity(value);
}

export function threadRecordFromRow({
  id,
  data,
  nativeId,
  generation,
  retiredId,
  phase,
}: AgentRows['automationThreads']): ThreadRecord {
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new AutomationError('automation-thread-ownership-invalid');
  return {
    ...data,
    key: id,
    phase,
    ...(nativeId === null ? {} : { nativeId }),
    ...(generation === null ? {} : { generation }),
    ...(retiredId === null ? {} : { retiredId }),
  };
}

export const ledgerSchema = Type.Object(
  {
    version: Type.Literal(1),
    scope: Type.String(),
    records: Type.Array(recordSchema),
  },
  { additionalProperties: false },
);
export interface AutomationThread {
  id: string;
  name?: string;
  archived?: boolean;
  busy?: boolean;
  incarnation?: string;
  model?: string;
  effort?: string;
  group?: string;
}
export type AutomationThreadSettings = Pick<AutomationThread, 'model' | 'effort'>;
export interface AutomationThreadModelObservation {
  requested: AutomationThreadSettings;
  observed: AutomationThreadSettings;
}
export function automationSettingsMessage(settings: AutomationThreadModelObservation) {
  const pair = (value: AutomationThreadSettings) =>
    `${value.model ?? 'native/unknown'} / ${value.effort ?? 'native/unknown'}`;
  return `requested: ${pair(settings.requested)}; observed: ${pair(settings.observed)}`;
}
export class AutomationThreadSettingsError extends AutomationError {
  constructor(
    code: string,
    readonly settings: AutomationThreadModelObservation,
  ) {
    super(code);
  }
}

export class AutomationThreadSettingsHandoff extends AutomationError {
  constructor(
    readonly nativeId: string,
    readonly settings: Required<AutomationThreadSettings>,
  ) {
    super('automation-thread-settings-turn-required');
  }
}

export interface AutomationThreadAdapter {
  /** exact lookup only. Null means confirmed absence, never a failed lookup. */
  lookup(id: string): Promise<AutomationThread | null>;
  lookupFresh?(id: string): Promise<AutomationThread | null>;
  validateSettings?(settings: AutomationThreadSettings, current?: AutomationThread): Promise<void>;
  /** persist the native identity before any subsequent operation. must tolerate a retained journal. */
  create(
    record: Readonly<ThreadRecord>,
    saveId: (id: string) => Promise<void>,
    fresh: boolean,
    settings?: AutomationThreadSettings,
  ): Promise<string>;
  updateSettings?(current: AutomationThread, settings: AutomationThreadSettings): Promise<void>;
  verifySettingsTurn?(current: AutomationThread): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  setGroup?(id: string, group: string): Promise<void>;
}
/** private binding journal; readers never create files or take mutation locks. */
export default class AutomationThreads {
  constructor(
    readonly options: { scope: string; runtime: AutomationRuntime },
    readonly adapter: AutomationThreadAdapter,
    private readonly agentStorage: BoundStorage['agent'],
  ) {}
  private async readLedger() {
    const { scope } = this.options;
    const rows = await this.agentStorage
      .read({ automationThreads: { scope } })
      .catch((error: unknown) => {
        // Read-only inspection also runs before Install creates the database.
        if (nodeErrorCode(error) !== 'ENOENT') throw error;
        return { automationThreads: [] };
      });
    const records = rows.automationThreads.map(threadRecordFromRow);
    return { version: 1 as const, scope, records };
  }
  async read() {
    try {
      const ledger = await this.readLedger();
      if (
        !Value.Check(ledgerSchema, ledger) ||
        !ledger.records.every(hasThreadIdentity) ||
        new Set(ledger.records.map((r) => r.key)).size !== ledger.records.length
      )
        throw new Error('invalid ledger');
      return ledger;
    } catch {
      throw new AutomationError('automation-thread-ownership-invalid');
    }
  }
  resolve(jobs: ResolvedAutomation[], apply = false) {
    return this.reconcile(jobs, apply, false);
  }
  syncSchedules(jobs: ResolvedAutomation[]) {
    return this.reconcile(jobs, true, false, true);
  }
  /** inspect verified destinations without making pending model changes a schedule gate. */
  inspectSchedules(
    jobs: ResolvedAutomation[],
    reportPlacement?: (automationId: string, matches: boolean) => void,
  ) {
    return this.reconcile(jobs, false, false, true, reportPlacement);
  }
  /** execution selects settings only on an already registered conversation. */
  selectSettings(jobs: ResolvedAutomation[]) {
    return this.reconcile(jobs, true, true);
  }
  private async reconcile(
    jobs: ResolvedAutomation[],
    apply: boolean,
    execution: boolean,
    schedules = false,
    reportPlacement?: (automationId: string, matches: boolean) => void,
  ) {
    const codex = this.options.runtime === 'codex';
    const manageSettings = codex || execution || schedules;
    const openclawSchedule = !codex && schedules;
    let automationId: string | undefined;
    const selected = jobs
      .filter((job) => job.runtimes.includes(this.options.runtime))
      .flatMap((job) => {
        const selection = automationThreadSelection(job, this.options.runtime);
        return selection ? [{ job, selection }] : [];
      });
    const perBinding =
      openclawSchedule && apply && new Set(selected.map(({ selection }) => selection.key)).size > 1;
    const run = async () => {
      const ledger = await this.read();
      const save = async (record: ThreadRecord) => {
        const { key, nativeId, generation, retiredId, phase, ...value } = record;
        await this.agentStorage.saveAutomationThread(
          {
            scope: ledger.scope,
            id: key,
            nativeId: nativeId ?? null,
            generation: generation ?? null,
            retiredId: retiredId ?? null,
            phase,
            data: value,
          },
          maximumBytes,
        );
      };
      const names = automationThreadNames(jobs, this.options.runtime);
      const prepared = new Map<
        string,
        {
          selection: AutomationThreadSelection;
          record?: ThreadRecord;
          native: AutomationThread | null;
          settings?: AutomationThreadSettings;
          replace?: boolean;
          automationId: string;
        }
      >();
      const nativeNames = new Map<string, string>();
      const groups = new Map<string, string>();
      for (const { job, selection } of selected) {
        automationId = job.id;
        const previous = groups.get(selection.key);
        if (previous !== undefined && previous !== selection.group)
          throw new AutomationError('automation-thread-group-conflict');
        groups.set(selection.key, selection.group!);
      }
      const nativeGroups = new Map<string, string>();
      const settingsFor = (job: ResolvedAutomation) => {
        const override = job.overrides[this.options.runtime];
        return {
          ...(override?.model === undefined ? {} : { model: override.model }),
          ...(override?.effort === undefined ? {} : { effort: override.effort }),
        };
      };
      const settingsByKey = new Map<string, AutomationThreadSettings>();
      const nativeSettings = new Map<string, AutomationThreadSettings>();
      const checkSettings = (
        map: Map<string, AutomationThreadSettings>,
        key: string,
        settings: AutomationThreadSettings,
      ) => {
        const previous = map.get(key);
        if (previous && (previous.model !== settings.model || previous.effort !== settings.effort))
          throw new AutomationError('automation-thread-settings-conflict');
        map.set(key, settings);
      };
      for (const { job, selection } of selected) {
        automationId = job.id;
        const settings = settingsFor(job);
        if (!selection.managed && (settings.model || settings.effort))
          throw new AutomationError('automation-thread-settings-unowned');
        checkSettings(settingsByKey, selection.key, settings);
      }
      // verify every existing target and all aliases before the first mutation.
      for (const { job, selection } of selected) {
        automationId = job.id;
        if (prepared.has(selection.key)) continue;
        const record = ledger.records.find((r) => r.key === selection.key);
        const id = record?.nativeId ?? selection.exact;
        const native = id
          ? await (record?.settingsUpdate && this.adapter.lookupFresh
              ? this.adapter.lookupFresh(id)
              : this.adapter.lookup(id))
          : null;
        if (
          manageSettings &&
          record?.settingsUpdate &&
          (!native ||
            native.archived ||
            record.settingsUpdate.nativeId !== native.id ||
            record.settingsUpdate.incarnation !== native.incarnation)
        )
          throw new AutomationError('automation-thread-settings-conflict');
        const replace = Boolean(
          record?.phase === 'ready' &&
          (!native || native.archived) &&
          selection.managed &&
          (['github-issue-assignment', issuePickupAutomationId].includes(job.id) ||
            (this.options.runtime === 'codex' && record.nativeId !== selection.exact)),
        );
        if (replace && !apply) throw new AutomationError('automation-thread-replacement-required');
        if (record && record.phase === 'ready' && !native && !replace)
          throw new AutomationError('automation-thread-recovery-required');
        if (native?.archived && !replace)
          throw new AutomationError('automation-thread-unavailable');
        if (!selection.managed && !native) throw new AutomationError('automation-thread-missing');
        if (native) {
          const previous = nativeGroups.get(native.id);
          if (previous !== undefined && previous !== selection.group)
            throw new AutomationError('automation-thread-group-conflict');
          nativeGroups.set(native.id, selection.group!);
        }
        if (record && record.phase !== 'ready' && !apply)
          throw new AutomationError('automation-thread-recovery-required');
        const name = names.get(selection.key);
        if (native && name) {
          const previous = nativeNames.get(native.id);
          if (previous !== undefined && previous !== name)
            throw new AutomationError('automation-thread-name-conflict');
          nativeNames.set(native.id, name);
        }
        const settings = selection.managed ? settingsFor(job) : undefined;
        if (native && settings) checkSettings(nativeSettings, native.id, settings);
        prepared.set(selection.key, {
          selection,
          record,
          native,
          settings,
          replace,
          automationId: job.id,
        });
      }
      // Reject unavailable selections before journaling a potentially ambiguous native create.
      if (codex && this.adapter.validateSettings) {
        for (const { settings, native, record, replace, automationId: id } of prepared.values()) {
          automationId = id;
          if (!settings || (!settings.model && !settings.effort) || record?.settingsUpdate)
            continue;
          try {
            await this.adapter.validateSettings(
              settings,
              replace ? undefined : (native ?? undefined),
            );
          } catch (error) {
            if (error instanceof AutomationError)
              throw new AutomationThreadSettingsError(error.code, {
                requested: settings,
                observed: { model: native?.model, effort: native?.effort },
              });
            throw error;
          }
        }
      }
      if (this.options.runtime === 'codex') {
        const active = new Set<string>();
        for (const { job, selection } of selected) {
          automationId = job.id;
          const id = prepared.get(selection.key)?.native?.id;
          if (id && job.enabled && active.has(id))
            throw new AutomationError('automation-thread-schedule-conflict');
          if (id && job.enabled) active.add(id);
        }
      }
      const resolved = new Map<
        string,
        {
          id: string;
          outcome: 'created' | 'bound' | 'reused';
          name?: string;
          settings?: AutomationThreadModelObservation;
          settingsCode?: string;
          settingsChanged?: boolean;
        }
      >();
      const reconciledNative = new Map<string, AutomationThread>();
      const applyBinding = async (
        key: string,
        entry: NonNullable<ReturnType<typeof prepared.get>>,
      ) => {
        automationId = entry.automationId;
        if (perBinding) {
          const [live] = (
            await this.agentStorage.read({ automationThreads: { scope: ledger.scope, id: key } })
          ).automationThreads;
          if (!isDeepStrictEqual(live && threadRecordFromRow(live), entry.record))
            throw new AutomationError('automation-thread-ownership-invalid');
          const id = entry.record?.nativeId ?? entry.selection.exact;
          if (id) {
            const observed = this.adapter.lookupFresh
              ? await this.adapter.lookupFresh(id)
              : await this.adapter.lookup(id);
            const expected =
              entry.native && (reconciledNative.get(entry.native.id) ?? entry.native);
            if (!isDeepStrictEqual(observed, expected))
              throw new AutomationError('automation-thread-ownership-invalid');
          }
        }
        const { selection, settings } = entry;
        let { record, native } = entry;
        if (native) native = reconciledNative.get(native.id) ?? native;
        let outcome: 'created' | 'bound' | 'reused' = record ? 'reused' : 'bound';
        if (entry.replace || !native || (record && record.phase !== 'ready')) {
          if (!apply || execution) throw new AutomationError('automation-thread-sync-required');
          const fresh = !record || entry.replace === true;
          if (entry.replace && record) {
            record.retiredId = record.nativeId;
            delete record.nativeId;
            record.generation = randomUUID();
            record.phase = 'creating';
            await save(record);
          }
          if (!record) {
            record = { key, phase: 'creating' };
            ledger.records.push(record);
            await save(record);
          }
          const pending = record;
          const id = await this.adapter
            .create(
              pending,
              async (nativeId) => {
                pending.nativeId = nativeId;
                pending.phase = 'materializing';
                await save(pending);
              },
              fresh,
              codex ? settings : undefined,
            )
            .catch((error: unknown) => {
              if (
                this.options.runtime === 'openclaw' &&
                error instanceof AutomationError &&
                error.diagnostic?.method === 'sessions.create'
              )
                throw new AutomationError(error.code, {
                  ...error.diagnostic,
                  automationId: entry.automationId,
                });
              throw error;
            });
          native = await this.adapter.lookup(id);
          if (!native || native.archived || native.id !== id)
            throw new AutomationError('automation-thread-readback-diverged');
          record.nativeId = native.id;
          record.phase = 'ready';
          await save(record);
          outcome = 'created';
        }
        if (selection.managed && !record && (!apply || execution))
          throw new AutomationError('automation-thread-sync-required');
        const name = names.get(key);
        if (name !== undefined && native.name !== name) {
          if (!apply || execution) throw new AutomationError('automation-thread-name-drift');
          await this.adapter.rename(native.id, name);
          const readback = await this.adapter.lookup(native.id);
          if (!readback || readback.name !== name)
            throw new AutomationError('automation-thread-readback-diverged');
          native = readback;
        }
        if (reportPlacement && selection.group !== undefined) {
          reportPlacement(automationId, native.group === selection.group);
        } else if (selection.group !== undefined && native.group !== selection.group) {
          if (!apply || execution) throw new AutomationError('automation-thread-group-drift');
          if (!this.adapter.setGroup)
            throw new AutomationError('automation-thread-group-unsupported');
          await this.adapter.setGroup(native.id, selection.group);
          const readback = await this.adapter.lookup(native.id);
          if (!readback || readback.group !== selection.group)
            throw new AutomationError('automation-thread-readback-diverged');
          native = readback;
        }
        const settingsMatch = (thread: AutomationThread) =>
          !settings ||
          ((settings.model === undefined || thread.model === settings.model) &&
            (settings.effort === undefined || thread.effort === settings.effort));
        const observation = (): AutomationThreadModelObservation => ({
          requested: settings ?? {},
          observed: {
            ...(native!.model === undefined ? {} : { model: native!.model }),
            ...(native!.effort === undefined ? {} : { effort: native!.effort }),
          },
        });
        const settingsError = (code: string) =>
          new AutomationThreadSettingsError(code, observation());
        const prepareSettingsTurn = async (native: AutomationThread) => {
          if (
            !apply ||
            this.options.runtime !== 'codex' ||
            !selection.managed ||
            !this.adapter.verifySettingsTurn ||
            record?.settingsUpdate?.phase !== 'busy'
          )
            return;
          const pending = record.settingsUpdate;
          if (native.model !== pending.baseline.model || native.effort !== pending.baseline.effort)
            throw settingsError('automation-thread-settings-conflict');
          const model = settings?.model ?? native.model;
          const effort = settings?.effort ?? native.effort;
          if (!model || !effort) throw settingsError('automation-thread-settings-busy');
          await this.adapter.verifySettingsTurn(native);
          // retain the possible native send before handing it to the installer; never replay it.
          pending.desired = { model, effort };
          pending.phase = 'uncertain';
          await save(record);
          throw new AutomationThreadSettingsHandoff(native.id, { model, effort });
        };
        let settingsChanged = false;
        let pendingSettings: AutomationThreadSettingsError | undefined;
        try {
          if (manageSettings && record?.settingsUpdate) {
            const pending = record.settingsUpdate;
            if (pending.nativeId !== native.id || pending.incarnation !== native.incarnation)
              throw new AutomationError('automation-thread-settings-conflict');
            const pendingMatch =
              (pending.desired.model === undefined || native.model === pending.desired.model) &&
              (pending.desired.effort === undefined || native.effort === pending.desired.effort);
            // withdrawing a denied change needs no native write; uncertain writes still need proof.
            const withdrawnDenial =
              !pendingMatch && pending.phase === 'denied' && settingsMatch(native);
            if (withdrawnDenial && !apply) throw settingsError('automation-thread-sync-required');
            if (!pendingMatch && !withdrawnDenial) {
              await prepareSettingsTurn(native);
              const retrySafe = pending.phase === 'busy' || pending.phase === 'unsupported';
              if (!apply || !retrySafe)
                throw new AutomationThreadSettingsError(
                  `automation-thread-settings-${pending.phase}`,
                  {
                    requested: pending.desired,
                    observed: observation().observed,
                  },
                );
              if (
                native.model !== pending.baseline.model ||
                native.effort !== pending.baseline.effort
              )
                throw settingsError('automation-thread-settings-conflict');
            }
            if (apply) {
              delete record.settingsUpdate;
              await save(record);
            }
          }
          if (manageSettings && !settingsMatch(native)) {
            if (!this.adapter.updateSettings)
              throw settingsError('automation-thread-settings-unsupported');
            if (!apply) throw settingsError('automation-thread-model-drift');
            if (openclawSchedule && native.busy)
              throw settingsError('automation-thread-settings-busy');
            if (!record) {
              record = { key, phase: 'ready', nativeId: native.id };
              ledger.records.push(record);
            }
            record.settingsUpdate = {
              nativeId: native.id,
              ...(native.incarnation ? { incarnation: native.incarnation } : {}),
              desired: settings!,
              baseline: { model: native.model, effort: native.effort },
              phase: 'uncertain',
            };
            await save(record);
            let failure: unknown;
            try {
              await this.adapter.updateSettings(native, settings!);
            } catch (error) {
              failure = error;
            }
            // a lost acknowledgement can still have committed; read before considering any replay.
            const observed = await (
              this.adapter.lookupFresh
                ? this.adapter.lookupFresh(native.id)
                : this.adapter.lookup(native.id)
            ).catch(() => null);
            if (
              observed &&
              observed.incarnation === native.incarnation &&
              settingsMatch(observed)
            ) {
              delete record.settingsUpdate;
              await save(record);
              native = observed;
              settingsChanged = true;
            } else {
              if (failure instanceof AutomationError) {
                if (
                  [
                    'automation-thread-settings-conflict',
                    'automation-model-unsupported',
                    'automation-model-unavailable',
                    'automation-effort-unsupported',
                  ].includes(failure.code)
                )
                  delete record.settingsUpdate;
                else if (failure.code === 'automation-thread-settings-denied')
                  record.settingsUpdate.phase = 'denied';
                else if (failure.code === 'automation-thread-settings-busy')
                  record.settingsUpdate.phase = 'busy';
                else if (failure.code === 'automation-thread-settings-unsupported')
                  record.settingsUpdate.phase = 'unsupported';
                await save(record);
                if (observed && observed.incarnation === native.incarnation)
                  await prepareSettingsTurn(observed);
                throw settingsError(failure.code);
              }
              throw settingsError('automation-thread-settings-uncertain');
            }
          }
        } catch (error) {
          const pending = record?.settingsUpdate;
          if (!(error instanceof AutomationThreadSettingsError)) throw error;
          const deferred =
            openclawSchedule &&
            (apply
              ? ['automation-model-unavailable', 'automation-thread-settings-busy'].includes(
                  error.code,
                )
              : ['automation-thread-model-drift', 'automation-thread-settings-busy'].includes(
                  error.code,
                ));
          if (
            !deferred &&
            (!schedules ||
              !codex ||
              record?.phase !== 'ready' ||
              !native.model ||
              !native.effort ||
              !['automation-thread-model-drift', 'automation-thread-settings-busy'].includes(
                error.code,
              ) ||
              (pending &&
                (native.model !== pending.baseline.model ||
                  native.effort !== pending.baseline.effort)))
          )
            throw error;
          pendingSettings = error;
        }
        if (selection.managed && apply && (!record || record.phase !== 'ready')) {
          if (!record) {
            record = { key, phase: 'ready', nativeId: native.id };
            ledger.records.push(record);
          }
          record.nativeId = native.id;
          record.phase = 'ready';
          await save(record);
        }
        reconciledNative.set(native.id, native);
        resolved.set(key, {
          id: native.id,
          outcome,
          ...(selection.managed &&
          manageSettings &&
          (codex || execution || settings?.model || settings?.effort)
            ? { settings: pendingSettings?.settings ?? observation() }
            : {}),
          ...(openclawSchedule && settingsChanged ? { settingsChanged: true } : {}),
          ...(pendingSettings ? { settingsCode: pendingSettings.code } : {}),
          ...(native.name ? { name: native.name } : {}),
        });
      };
      for (const [key, entry] of prepared) {
        if (!perBinding) await applyBinding(key, entry);
        else {
          const aliases = [...prepared]
            .filter(([, other]) => entry.native && other.native?.id === entry.native.id)
            .map(([alias]) => alias);
          await withAutomationThreadLock(this.agentStorage, ledger.scope, [key, ...aliases], () =>
            applyBinding(key, entry),
          );
        }
      }
      return new Map(selected.map(({ job, selection }) => [job.id, resolved.get(selection.key)!]));
    };
    const resolve = async () => {
      try {
        return await run();
      } catch (error) {
        // retain the original subtype, settings observation, code, and safe diagnostic.
        if (error instanceof AutomationError) error.automationId ??= automationId;
        else if (!apply && automationId) {
          const failure = new AutomationError('automation-thread-inspection-failed');
          failure.automationId = automationId;
          throw failure;
        }
        throw error;
      }
    };
    if (!apply || !selected.length || perBinding) return resolve();
    return withAutomationThreadLock(
      this.agentStorage,
      this.options.scope,
      selected.map(({ selection }) => selection.key),
      resolve,
    );
  }
}
