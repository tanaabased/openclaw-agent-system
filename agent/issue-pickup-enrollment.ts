import { assertNotificationManagement } from './notification-reset-state.ts';
import reconcileIssuePickup from './issue-pickup-reconcile.ts';
import type DispatchStore from './tasks/dispatch/dispatch-state.ts';
import type { SharedDispatchRecord } from './tasks/dispatch/dispatch-state.ts';
import { pickupValue } from './storage/local-operation-rows.ts';
import { IntakeError } from '../channels/github/intake/record-store.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import type AssignmentClaimStore from './tasks/dispatch/assignment-claim-store.ts';
import { issuePickupEnrollmentSchema, issuePickupPolicyDigest } from './issue-pickup-authority.ts';
import { pickupMilestones } from '../channels/github/issue-pickup-projects.ts';
import type { GitHubNotificationPolicy } from '../channels/github/workflow-policy.ts';
import type { IssuePickupClient } from '../channels/github/provider/issue-pickup-client.ts';

import type { BoundStorage } from './storage/storage-lifecycle.ts';

const maximumBytes = 4 * 1024 * 1024;
const text = Type.String({ minLength: 1, maxLength: 4096 });
const recordSchema = Type.Object(
  {
    enrollment: issuePickupEnrollmentSchema,
    instanceId: text,
    timezone: text,
    nativeId: Type.Optional(text),
  },
  { additionalProperties: false },
);
const schema = Type.Object(
  { version: Type.Literal(1), records: Type.Array(recordSchema) },
  { additionalProperties: false },
);
export type PickupEnrollment = Static<typeof recordSchema>;

interface EnrollmentInput {
  policy: GitHubNotificationPolicy;
  runtime: 'codex' | 'openclaw';
  scope: string;
  workspaceDir: string;
  agentId: string;
  client: IssuePickupClient | (() => Promise<IssuePickupClient>);
  timezone: string;
  now: number;
  reconcile?: (record: PickupEnrollment, commit: () => Promise<void>) => Promise<void>;
}

async function resolvePickupTarget(policy: GitHubNotificationPolicy, client: IssuePickupClient) {
  const pickup = policy.issuePickup!;
  const targets = new Map<string, string | undefined>();
  for (const project of pickup.projects) {
    const [owner, name] = project.repository.split('/') as [string, string];
    const repository = name === '*' ? undefined : await client.getRepository(owner, name);
    if (
      repository &&
      `${repository.owner.login}/${repository.name}`.toLowerCase() !==
        project.repository.toLowerCase()
    )
      throw new IntakeError('issue-pickup-repository-changed');
    let milestoneNodeId: string | undefined;
    for (const reference of pickupMilestones(project)) {
      const [milestoneOwner, repo] = reference.repository.split('/') as [string, string];
      if (reference.repository !== project.repository.toLowerCase()) {
        const target = await client.getRepository(milestoneOwner, repo);
        if (`${target.owner.login}/${target.name}`.toLowerCase() !== reference.repository)
          throw new IntakeError('issue-pickup-milestone-invalid');
      }
      const milestone = await client.getMilestone?.(milestoneOwner, repo, reference.number);
      if (!milestone || milestone.number !== reference.number)
        throw new IntakeError('issue-pickup-milestone-invalid');
      milestoneNodeId ??= milestone.nodeId;
    }
    if (!repository) continue;
    if (targets.has(repository.nodeId)) throw new IntakeError('issue-pickup-repository-duplicate');
    targets.set(repository.nodeId, milestoneNodeId);
  }
  // keep the original enrollment shape readable by existing intake receipts.
  // namespace enrollment has no repository identity; selected effects always bind a real one.
  const [repositoryNodeId, milestoneNodeId] = [...targets][0] ?? [
    `selection:${pickup.projects[0]!.repository.toLowerCase()}`,
    undefined,
  ];
  return { repositoryNodeId, milestoneNodeId, account: client.identity };
}

// Activation owns nativeId and may finish independently of an enrollment lookup.
function sameEnrollment(a: PickupEnrollment | undefined, b: PickupEnrollment | undefined) {
  return isDeepStrictEqual(a && { ...a, nativeId: undefined }, b && { ...b, nativeId: undefined });
}

function assertEnrollmentCapacity(records: PickupEnrollment[]) {
  // Reserve the full native ID before admission so activation and replacement still fit.
  const reserved = records.map((entry) => ({ ...entry, nativeId: 'x'.repeat(4096) }));
  if (Buffer.byteLength(JSON.stringify({ version: 1, records: reserved })) > maximumBytes)
    throw new IntakeError('issue-pickup-enrollment-capacity');
}

/** installation enrollment owns native timing; repository routing owns work placement. */
export default class IssuePickupEnrollmentStore {
  constructor(
    readonly instance: AssignmentClaimStore,
    private readonly sqlite: { agentId: string; agent: BoundStorage['agent'] },
  ) {}

  async read(key: { runtime?: 'codex' | 'openclaw'; scope?: string } = {}) {
    const { agent, agentId } = this.sqlite;
    const { pickupEnrollments } = await agent.read({ pickupEnrollments: key });
    const records = pickupEnrollments.map((row) => {
      const value = pickupValue(row);
      if (!Value.Check(recordSchema, value) || value.enrollment.agentId !== agentId)
        throw new IntakeError('issue-pickup-enrollment-invalid');
      return value;
    });
    return { version: 1 as const, records };
  }

  private async save(
    state: Static<typeof schema>,
    record: PickupEnrollment,
    previous: PickupEnrollment | undefined,
    reserveCapacity: boolean,
  ) {
    if (!Value.Check(schema, state)) throw new IntakeError('issue-pickup-enrollment-invalid');
    const { runtime, scope, agentId } = record.enrollment;
    if (agentId !== this.sqlite.agentId) throw new IntakeError('issue-pickup-enrollment-conflict');
    return this.sqlite.agent.changePickupEnrollment(
      { runtime, scope },
      (current) => {
        if (!previous && !current) return record;
        if (!current || !previous || current.enrollment.id !== previous.enrollment.id)
          throw new IntakeError('issue-pickup-enrollment-changed');
        // Activation owns the native job ID. Install owns the enrollment and its timezone.
        if (!reserveCapacity) {
          if (current.nativeId !== previous.nativeId && current.nativeId !== record.nativeId)
            throw new IntakeError('issue-pickup-enrollment-changed');
          return { ...current, nativeId: record.nativeId };
        }
        if (!sameEnrollment(current, previous))
          throw new IntakeError('issue-pickup-enrollment-changed');
        return { ...record, ...(current.nativeId && { nativeId: current.nativeId }) };
      },
      reserveCapacity ? assertEnrollmentCapacity : undefined,
    );
  }

  async owner() {
    const identity = await this.instance.inspect();
    if (!identity) throw new IntakeError('instance-install-required');
    return identity;
  }

  async inspect(policy: GitHubNotificationPolicy, runtime: 'codex' | 'openclaw', scope: string) {
    const identity = await this.owner();
    const { records: matches } = await this.read({ runtime, scope });
    if (matches.length !== 1) throw new IntakeError('issue-pickup-activation-required');
    const record = matches[0]!;
    if (
      record.instanceId !== identity.instanceId ||
      !policy.issuePickup ||
      !policy.runtimes.includes(runtime)
    )
      throw new IntakeError('issue-pickup-enrollment-changed');
    return record;
  }

  async prepare(
    input: EnrollmentInput,
    journal?: Pick<DispatchStore<SharedDispatchRecord>, 'readEnvelope' | 'exclusive'>,
  ) {
    if (journal) await assertNotificationManagement(input.scope, this.sqlite.agent);
    const generation = (await journal?.readEnvelope())?.resetGeneration;
    const identity = await this.owner();
    const key = { runtime: input.runtime, scope: input.scope };
    const {
      records: [expected],
    } = await this.read(key);
    const client = typeof input.client === 'function' ? await input.client() : input.client;
    const target = await resolvePickupTarget(input.policy, client);
    const apply = (reconcile = input.reconcile) =>
      this.apply(input, target, identity.instanceId, expected, reconcile);
    if (!journal) return apply();
    return journal.exclusive(async (state, save) => {
      if (state.resetGeneration !== generation)
        throw new Error('notification-reset-stale-operation');
      return apply((record, commit) => reconcileIssuePickup(state, save, record, commit));
    });
  }

  private async apply(
    input: EnrollmentInput,
    { repositoryNodeId, milestoneNodeId, account }: Awaited<ReturnType<typeof resolvePickupTarget>>,
    instanceId: string,
    expected: PickupEnrollment | undefined,
    reconcile: EnrollmentInput['reconcile'],
  ) {
    const currentIdentity = await this.owner();
    if (currentIdentity.instanceId !== instanceId)
      throw new IntakeError('issue-pickup-enrollment-changed');
    const state = await this.read();
    const matches = state.records.filter(
      (record) =>
        record.enrollment.scope === input.scope && record.enrollment.runtime === input.runtime,
    );
    if (matches.length > 1) throw new IntakeError('issue-pickup-enrollment-conflict');
    const existing = matches[0];
    if (!sameEnrollment(expected, existing))
      throw new IntakeError('issue-pickup-enrollment-changed');
    if (existing) {
      if (
        existing.enrollment.workspaceDir !== input.workspaceDir ||
        existing.enrollment.agentId !== input.agentId
      )
        throw new IntakeError('issue-pickup-enrollment-conflict');
      if (
        existing.enrollment.account.nodeId !== account.nodeId ||
        existing.instanceId !== instanceId
      )
        throw new IntakeError('issue-pickup-enrollment-changed');
      const changed =
        existing.enrollment.repositoryNodeId !== repositoryNodeId ||
        existing.enrollment.milestoneNodeId !== milestoneNodeId ||
        existing.enrollment.policyDigest !== issuePickupPolicyDigest(input.policy) ||
        existing.timezone !== input.timezone;
      if (changed && !reconcile) throw new IntakeError('issue-pickup-enrollment-changed');
      let updated: PickupEnrollment = changed
        ? {
            ...existing,
            timezone: input.timezone,
            enrollment: {
              ...existing.enrollment,
              repositoryNodeId,
              milestoneNodeId,
              policyDigest: issuePickupPolicyDigest(input.policy),
            },
          }
        : existing;
      // Target and window edits do not change the native job or its activation.
      const commit = async () => {
        if (!changed) return;
        state.records[state.records.indexOf(existing)] = updated;
        updated = await this.save(state, updated, existing, true);
      };
      if (reconcile) await reconcile(updated, commit);
      else await commit();
      return updated;
    }
    const record: PickupEnrollment = {
      instanceId,
      timezone: input.timezone,
      enrollment: {
        id: randomUUID(),
        runtime: input.runtime,
        scope: input.scope,
        workspaceDir: input.workspaceDir,
        agentId: input.agentId,
        account: { login: account.login, nodeId: account.nodeId },
        repositoryNodeId,
        milestoneNodeId,
        policyDigest: issuePickupPolicyDigest(input.policy),
        startedAt: input.now,
      },
    };
    state.records.push(record);
    await this.save(state, record, undefined, true);
    return record;
  }

  async activate(id: string, nativeId: string, previousNativeId?: string) {
    const state = await this.read();
    const record = state.records.find((entry) => entry.enrollment.id === id);
    if (!record || (record.nativeId && record.nativeId !== (previousNativeId ?? nativeId)))
      throw new IntakeError('issue-pickup-enrollment-changed');
    const activated = { ...record, nativeId };
    state.records[state.records.indexOf(record)] = activated;
    await this.save(state, activated, record, false);
  }
}
