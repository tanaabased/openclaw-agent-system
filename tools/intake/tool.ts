import { Value } from 'typebox/value';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';

import { IntakeError } from '../../channels/github/intake/record-store.ts';
import contextMaterialTransport from '../../agent/tasks/context/context-material-transport.ts';
import { storageMigrationFailureCode } from '../../agent/storage/storage-lifecycle.ts';
import workflowNotice from '../../agent/workflow-notice.ts';
import workflowFailure from '../../agent/tasks/workflow-failure.ts';
import IssuePickupFailure from '../../agent/issue-pickup-failure.ts';
import { AutomationError } from '../../agent/automations/automation-errors.ts';

import type OpenClawIntake from '../../agent/openclaw-intake.ts';
import type AutomationLifecycleAuthority from '../../agent/automations/automation-lifecycle-authority.ts';
import AgentSystemToolError from '../../api/error.ts';
import loadBoundToolManifest from '../../api/manifest-binding.ts';
import type { RegisteredAgentSystemTool } from '../../api/types.ts';
import type AgentManifestService from '../../manifest/service.ts';
import { intakeParameters } from './tool-schema.ts';
import {
  bindNativeMaterial,
  nativeMaterialResponse,
} from '../../agent/tasks/context/native-material.ts';
import type { ImplementationMaterialRead } from '../../agent/tasks/implementation/implementation-material.ts';

/** No caller-selected identity or credential route; scan admission belongs to V2 policy. */
export default function createIntakeTool(
  service: OpenClawIntake,
  manifestService: Pick<AgentManifestService, 'loadForAgentId' | 'loadForCommandDirectory'>,
  authorizePickup?: (
    context: Parameters<AutomationLifecycleAuthority['resolve']>[0],
  ) => Promise<{ nativeId: string; assertCurrent(): Promise<void> }>,
  hooks?: Pick<OpenClawPluginApi, 'on'>,
): RegisteredAgentSystemTool {
  return {
    apiVersion: 1,
    id: 'intake',
    commands: [],
    toolNames: ['agent_system_intake'],
    isConfigured: (manifest) => Boolean(manifest.github?.notifications),
    invoke() {
      throw new AgentSystemToolError('tool_unavailable', 'Use the bound native intake tool.');
    },
    registerTools(api) {
      const pending = new Map<
        string,
        { runId: string; authorization: { nativeId: string; assertCurrent(): Promise<void> } }
      >();
      const receipts = new Map<
        string,
        { runId: string; context: unknown; pages: Map<string, unknown> }
      >();
      const key = (
        context: { agentId?: string; sessionKey?: string; sessionId?: string },
        call: string,
      ) => JSON.stringify([context.agentId, context.sessionKey, context.sessionId, call]);
      const blocked = (reason: string) => ({
        block: true,
        blockReason: `issue-pickup-native-caller-required (${reason})`,
      });
      hooks?.on('before_tool_call', async (event, context) => {
        if (
          event.toolName !== 'agent_system_intake' ||
          (event.params as { action?: string }).action !== 'pickup'
        )
          return;
        const call = context.toolCallId ?? event.toolCallId;
        const runId = event.runId ?? context.runId;
        if (!call) return blocked('tool-call-id-missing');
        if (!authorizePickup) return blocked('automation-verifier-unavailable');
        if (!runId) return blocked('run-id-missing');
        if (event.runId && context.runId && event.runId !== context.runId)
          return blocked('run-id-mismatch');
        if (event.toolCallId && context.toolCallId && event.toolCallId !== context.toolCallId)
          return blocked('tool-call-id-mismatch');
        pending.delete(key(context, call));
        try {
          const authorization = await authorizePickup({ ...context, runId });
          pending.set(key(context, call), { authorization, runId });
        } catch (error) {
          const migration = storageMigrationFailureCode(error);
          if (migration)
            return {
              block: true,
              blockReason: workflowNotice({
                event: 'failure',
                scan: 'Issue pickup',
                changed: true,
                code: migration,
              }).message,
            };
          const known = new Set([
            'automation-lifecycle-unverified',
            'automation-lifecycle-drift',
            'automation-observation-unavailable',
            'automation-native-response-invalid',
            'automation-run-context-missing',
            'automation-workspace-mismatch',
          ]);
          return blocked(
            error instanceof AutomationError && known.has(error.code)
              ? error.code
              : 'automation-authority-unavailable',
          );
        }
      });
      hooks?.on('after_tool_call', (event, context) => {
        const call = context.toolCallId ?? event.toolCallId;
        if (call) pending.delete(key(context, call));
      });
      hooks?.on('agent_end', (_event, context) => {
        for (const [id, entry] of pending) if (entry.runId === context.runId) pending.delete(id);
        for (const [id, entry] of receipts) if (entry.runId === context.runId) receipts.delete(id);
      });
      api.registerTool({
        contextVersion: 2,
        create: (context) => ({
          name: 'agent_system_intake',
          label: 'Agent System Intake',
          description:
            'Inspect assignment intake, preview eligibility, persist a scan, or select and self-assign one project issue from its verified pickup automation. Agent-bound; never creates sessions or processes comments.',
          parameters: intakeParameters,
          async execute(_id, params, signal) {
            signal?.throwIfAborted();
            if (!Value.Check(intakeParameters, params))
              throw new IntakeError('intake-request-invalid');
            const loaded = await loadBoundToolManifest(manifestService, {
              source: 'tool',
              toolContext: context,
            });
            const occurrence = pending.get(key(context, _id));
            pending.delete(key(context, _id));
            if (params.action === 'pickup' && !occurrence)
              throw new IntakeError('issue-pickup-tool-call-authorization-missing');
            const receiptKey = occurrence && key(context, occurrence.runId);
            let material: ImplementationMaterialRead | undefined;
            if (receiptKey && params.action === 'pickup' && params.material) {
              if (!context.sessionKey || !context.sessionId)
                throw new Error('material-native-caller-required');
              const path = JSON.stringify(params.material.path);
              context.assertInvocationCurrent();
              await occurrence.authorization.assertCurrent();
              // Serve the verified run's receipts without waiting for transcript projection.
              const receipt = receipts.get(receiptKey);
              const bound = await bindNativeMaterial(
                'agent_system_intake',
                params,
                (async function* () {
                  if (!receipt) return;
                  yield receipt.pages.get(path);
                  yield receipt.context;
                })(),
              );
              material = bound.material as ImplementationMaterialRead;
            }
            const result =
              params.action === 'pickup'
                ? await service
                    .pickup(
                      loaded.manifest,
                      loaded.scope.workspaceDir,
                      {
                        selection: params.selection,
                        material,
                      },
                      Intl.DateTimeFormat().resolvedOptions().timeZone,
                      {
                        nativeId: occurrence!.authorization.nativeId,
                        runId: occurrence!.runId,
                        async assertCurrent() {
                          context.assertInvocationCurrent();
                          await occurrence!.authorization.assertCurrent();
                          context.assertInvocationCurrent();
                        },
                      },
                    )
                    .catch((error: unknown) => {
                      if (!(error instanceof IssuePickupFailure)) throw error;
                      return error.failure;
                    })
                : params.action === 'inspect'
                  ? await service.inspect(loaded.manifest, loaded.scope.workspaceDir)
                  : await service
                      .run(
                        loaded.manifest,
                        loaded.scope.workspaceDir,
                        params.action,
                        undefined,
                        signal,
                      )
                      .catch((error: unknown) => {
                        signal?.throwIfAborted();
                        if (error instanceof Error && error.name === 'AbortError') throw error;
                        const failure = workflowFailure(error, 'intake-scan-failed');
                        return {
                          status: 'blocked' as const,
                          changed: true,
                          ...failure,
                          notice: workflowNotice({
                            event: 'failure',
                            scan: 'Issue assignments',
                            changed: true,
                            ...failure,
                          }),
                        };
                      });
            const receipt = nativeMaterialResponse(result, 'agent_system_intake', params);
            if (receiptKey) {
              if (receipt.status === 'selection-required' && 'contextMaterials' in receipt) {
                receipts.set(receiptKey, {
                  runId: occurrence.runId,
                  context: { contextMaterials: receipt.contextMaterials },
                  pages: new Map(),
                });
              } else if (
                receipt.status === 'material' &&
                'materialPage' in receipt &&
                receipt.materialPage
              ) {
                const { path, digest } = receipt.materialPage;
                receipts.get(receiptKey)?.pages.set(JSON.stringify(path), {
                  materialScope: 'materialScope' in receipt ? receipt.materialScope : undefined,
                  materialPage: { path, digest },
                });
              } else {
                receipts.delete(receiptKey);
              }
            }
            const delivered = contextMaterialTransport(receipt, { tool: 'agent_system_intake' });
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(delivered) }],
              details: delivered,
            };
          },
        }),
      });
    },
  };
}
