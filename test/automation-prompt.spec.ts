import assert from 'node:assert/strict';

import planCodexAutomations, {
  codexAutomationDefinition,
  codexPromptMatches,
} from '../agent/automations/codex-automation-plan.ts';
import notificationAutomationReadiness from '../agent/automations/automation-readiness.ts';
import { resolveAutomationPrompt } from '../agent/automations/automation-prompt.ts';
import {
  effectiveAutomation,
  nativeAutomationHash,
  projectAutomation,
} from '../agent/automations/automation-projection.ts';
import openclawIntakeJobs from '../agent/automations/openclaw-intake-policy.ts';
import { codexIntakeJobs } from '../agent/automations/codex-intake-policy.ts';
import type { AgentManifest } from '../manifest/types.ts';
import { pickupFixture } from './issue-pickup-fixture.ts';

// reconstruct the shipped copy independently of the compatibility matcher.
function installedPrompt(id: string, runtime: 'codex' | 'openclaw', current: string) {
  if (id === 'github-issue-pickup')
    return current.replace('Never recreate cards,', 'Never reconstruct cards,');
  if (id === 'github-issue-assignment')
    return runtime === 'codex'
      ? current.replace('Return one final heartbeat,', 'Use one final heartbeat,')
      : current.replace('reproduce the discovery progress card', 'reproduce its presentation card');
  return runtime === 'codex'
    ? current.replace(
        /Return one quoted intake card.*?after activity\./u,
        'Use the returned intake cards in the final heartbeat. Keep scan obstacles and verified starts or resumes from this run; omit an empty card after other outcomes.',
      )
    : current.replace(
        /Return one consolidated intake card.*?empty card\./u,
        'Show each returned intake presentation once, including scan obstacles and verified chat creation or resumption. On Run Now, show the terminal result even when empty or waiting. A normal unchanged scheduled check stays quiet at the condition gate. Preserve a partial scan, obstacle or start when next returns unchanged and omit the subsequent empty card.',
      );
}

describe('agent/automation-prompt', () => {
  it('should resolve the complete assignment and pickup instructions without compacting standalone codex', async () => {
    const { policy } = pickupFixture('openclaw');
    const manifest: AgentManifest = {
      schemaVersion: 1,
      agent: { id: 'receiver' },
      models: {
        default: { model: 'openai/test', effort: 'medium' },
      },
      github: { username: 'receiver', notifications: policy },
    };
    const context = {
      agentId: 'receiver',
      workspaceDir: '/workspace',
      command: [],
      environment: {},
      timezone: 'UTC',
    };
    const jobs = openclawIntakeJobs(manifest);
    for (const id of ['github-issue-assignment', 'github-issue-pickup']) {
      const job = jobs.find((entry) => entry.id === id)!;
      assert.ok(job);
      assert.equal(job.payload.kind, 'prompt');
      const record = {
        id: job.id,
        marker: `agent-system:scope:${job.id}`,
        nativeId: `native-${job.id}`,
        hash: effectiveAutomation(job, context).hash,
        triggerHash: 'trigger',
        generation: 1,
        anchorMs: 0,
        removed: false,
        nativeHash: '',
      };
      const native = {
        ...projectAutomation(job, record, context),
        id: record.nativeId,
        configRevision: 'fixture-revision',
        state: {},
      };
      record.nativeHash = nativeAutomationHash(native);
      const service = {
        scope: async () => ({ context, store: { recordsForNativeId: async () => [record] } }),
      } as never;
      const result = await resolveAutomationPrompt(
        service,
        id === 'github-issue-assignment' ? ({ list: async () => [native] } as never) : undefined,
        manifest,
        {
          ...context,
          jobId: record.nativeId,
          runId: 'run',
          sessionKey: 'agent:receiver:scheduled',
          sessionId: 'session',
        },
        async (method) => {
          assert.equal(method, 'cron.list');
          return { jobs: [native], hasMore: false };
        },
      );
      assert.deepEqual(result, {
        prompt: job.payload.kind === 'prompt' ? job.payload.prompt : undefined,
      });
      assert.ok(result.prompt!.length > String(native.payload.message).length);
      assert.ok(!String(native.payload.message).includes('agent_system_'));
    }
    const portable = structuredClone(manifest);
    portable.github!.notifications!.runtimes = ['codex'];
    portable.github!.notifications!.issueAssignment!.model = 'default';
    for (const id of ['github-issue-assignment', 'github-issue-pickup']) {
      const job = codexIntakeJobs(portable).find((entry) => entry.id === id)!;
      assert.equal(job.payload.kind, 'prompt');
      assert.match(job.payload.kind === 'prompt' ? job.payload.prompt : '', /runtimeRoute/);
      assert.doesNotMatch(
        job.payload.kind === 'prompt' ? job.payload.prompt : '',
        /Scheduled request/,
      );
    }
  });

  it('should keep prior card layouts ready and inject current instructions in openclaw', async () => {
    const { policy } = pickupFixture('openclaw');
    policy.reviewRequest = { allowed: policy.issueAssignment!.allowed };
    const manifest: AgentManifest = {
      schemaVersion: 1,
      agent: { id: 'receiver' },
      models: {
        default: { model: 'openai/test', effort: 'medium' },
      },
      github: { username: 'receiver', notifications: policy },
    };
    const context = {
      agentId: 'receiver',
      workspaceDir: '/workspace',
      command: [],
      environment: {},
      timezone: 'UTC',
    };
    const jobs = openclawIntakeJobs(manifest);
    for (const id of ['github-issue-assignment', 'github-issue-pickup', 'github-review-request']) {
      const job = jobs.find((entry) => entry.id === id)!;
      assert.ok(job);
      assert.ok(job.payload.kind === 'prompt');
      const prompt = installedPrompt(id, 'openclaw', job.payload.prompt);
      assert.notEqual(prompt, job.payload.prompt);
      const previous = { ...job, payload: { kind: 'prompt' as const, prompt } };
      const { hash, triggerHash } = effectiveAutomation(previous, context);
      const record = {
        id: job.id,
        marker: `agent-system:scope:${job.id}`,
        nativeId: `native-${job.id}`,
        hash,
        ...(id === 'github-review-request' && { installedPrompt: { hash, text: prompt } }),
        triggerHash,
        generation: 1,
        anchorMs: 0,
        removed: false,
        nativeHash: '',
      };
      const native = {
        ...projectAutomation(previous, record, context),
        id: record.nativeId,
        configRevision: 'fixture-revision',
        state: {},
      };
      record.nativeHash = nativeAutomationHash(native);
      const service = {
        scope: async () => ({
          context,
          store: {
            read: async () => ({ records: [record] }),
            recordsForNativeId: async () => [record],
          },
        }),
      } as never;
      const ready = () =>
        notificationAutomationReadiness(
          service,
          manifest,
          context.workspaceDir,
          { list: async () => [native], isEnabled: () => true } as never,
          undefined,
          id,
        );
      assert.equal(await ready(), undefined);
      const result = await resolveAutomationPrompt(
        service,
        id === 'github-issue-assignment' ? ({ list: async () => [native] } as never) : undefined,
        manifest,
        {
          ...context,
          jobId: record.nativeId,
          runId: 'run',
          sessionKey: 'agent:receiver:scheduled',
          sessionId: 'session',
        },
        async (method) => {
          assert.equal(method, 'cron.list');
          return { jobs: [native], hasMore: false };
        },
      );
      assert.deepEqual(result, {
        prompt: job.payload.kind === 'prompt' ? job.payload.prompt : undefined,
      });
      record.hash = effectiveAutomation(
        {
          ...previous,
          payload: { kind: 'prompt', prompt: prompt + ' Extra instruction.' },
        },
        context,
      ).hash;
      assert.equal(await ready(), 'intake-automation-update-required');
    }
  });

  it('should keep verified codex heartbeats aligned across card edits only', async () => {
    const { policy } = pickupFixture('codex');
    policy.reviewRequest = { allowed: policy.issueAssignment!.allowed };
    const jobs = codexIntakeJobs({
      schemaVersion: 1,
      agent: { id: 'receiver' },
      models: { default: { model: 'openai/test', effort: 'medium' } },
      github: { username: 'receiver', notifications: policy },
    });
    const scope = 'a'.repeat(64);
    for (const id of ['github-issue-assignment', 'github-issue-pickup', 'github-review-request']) {
      const job = jobs.find((entry) => entry.id === id)!;
      assert.ok(job.payload.kind === 'prompt');
      const prompt = installedPrompt(id, 'codex', job.payload.prompt);
      assert.notEqual(prompt, job.payload.prompt);
      const definition = {
        ...codexAutomationDefinition(
          { ...job, payload: { kind: 'prompt', prompt } },
          scope,
          'receiver',
        ),
        kind: 'heartbeat' as const,
        destination: 'thread' as const,
        targetThreadId: 'coordinator',
        notificationPolicy: null,
      };
      assert.ok(codexPromptMatches(job, scope, definition.prompt));
      assert.ok(!codexPromptMatches(job, scope, 'Extra instruction. ' + definition.prompt));
      const nativeId = 'native-' + id;
      const plan = await planCodexAutomations({
        scope,
        workspace: '/workspace',
        agentId: 'receiver',
        manifestDigest: 'fixture',
        jobs: [job],
        saved: [{ id: nativeId, definition }],
        records: [{ id, nativeId, definition, removed: false }],
        bindings: new Map([[id, { id: definition.targetThreadId }]]),
        inputs: {},
      });
      assert.equal(plan.status, 'aligned');
    }
  });
});
