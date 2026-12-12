import { createHash } from 'node:crypto';

import {
  claimBody,
  parseAssignmentClaim,
} from '../../../channels/github/provider/assignment-claim.ts';
import type { GitHubCanonicalIssueComment } from '../../../channels/github/provider/comment-admission.ts';
import type {
  default as AssignmentClaimStore,
  AssignmentClaimState,
} from './assignment-claim-store.ts';
import type { RepositoryScopeDecision } from '../../../channels/github/repository-scope.ts';

export type ClaimStore = Pick<
  AssignmentClaimStore,
  'assertClaimCurrent' | 'inspect' | 'assertUnclaimed' | 'checkpoint' | 'identity'
>;

/** reject new participation before a workflow reserves capacity or selects work. */
export async function claimRouteEligibility(
  store: Pick<ClaimStore, 'inspect'>,
  route: RepositoryScopeDecision,
) {
  if (route.decision === 'deny') return 'claim-route-denied';
  if (!route.eligibleInstanceIds) return;
  const identity = await store.inspect();
  if (!identity) throw new Error('instance-install-required');
  if (!route.eligibleInstanceIds.includes(identity.instanceId))
    return 'claim-route-instance-ineligible';
}

export interface ClaimSource {
  kind?: 'review-request';
  repositoryNodeId: string;
  owner: string;
  repository: string;
  issueNodeId: string;
  number: number;
  receivingNodeId: string;
  assignmentEventId: string;
  assignerNodeId: string;
}

export interface ClaimClient {
  verify(source: ClaimSource): Promise<void>;
  list(source: ClaimSource): Promise<GitHubCanonicalIssueComment[]>;
  create(source: ClaimSource, body: string): Promise<number>;
  update(
    source: ClaimSource,
    commentId: number,
    previousBody: string,
    body: string,
    beforePatch: () => Promise<void>,
  ): Promise<void>;
  remove(source: ClaimSource, commentId: number, previousBody: string): Promise<void>;
}

export function assignmentClaimKey(source: ClaimSource) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        source.repositoryNodeId,
        source.issueNodeId,
        source.receivingNodeId,
        source.assignmentEventId,
      ]),
    )
    .digest('hex');
}

export interface ClaimDecision {
  status: 'local' | 'pending' | 'owned' | 'other-owner' | 'recovery-required' | 'at-capacity';
  code?: string;
  winnerId?: number;
  instructions?: string;
  routing?: {
    eligibleInstanceIds: string[];
    instanceId: string;
    eligible: boolean;
    ownerInstanceId?: string;
  };
}

/** a local route must not bypass a visible election or initialize an installation identity. */
export async function selectAssignmentClaim(
  input: Parameters<typeof claimAssignment>[0] & {
    mode: 'local' | 'swarm' | 'deny';
  },
): Promise<ClaimDecision> {
  if (input.mode === 'deny') throw new Error('claim-route-denied');
  if (input.mode === 'swarm') return claimAssignment(input);
  await input.store.assertUnclaimed(assignmentClaimKey(input.source));
  await input.client.verify(input.source);
  const claims = await readAssignmentClaims(input.client, input.source);
  if (claims.length)
    return {
      status: 'recovery-required',
      code: 'claim-route-conflict',
      winnerId: claims[0]!.comment.databaseId,
    };
  return { status: 'local' };
}

export async function readAssignmentClaims(client: ClaimClient, source: ClaimSource) {
  const comments = await client.list(source);
  const claims = comments
    .filter((comment) => comment.author?.nodeId === source.receivingNodeId)
    .map((comment) => {
      const claim = parseAssignmentClaim(comment);
      // unknown or damaged control metadata cannot establish that this work is unclaimed.
      if (
        !claim &&
        /^Assignment (?:claim registered|accepted) on `/u.test(comment.body) &&
        comment.body.includes('<!-- agent-system-claim:')
      )
        throw new Error('claim-metadata-unresolved');
      return { comment, claim };
    });
  return claims
    .filter(({ claim }) => claim?.assignmentEventId === source.assignmentEventId)
    .sort((a, b) => a.comment.databaseId - b.comment.databaseId);
}

/** operator acceptance consumes an assignment without waiting for automatic placement. */
export async function claimManualAssignment(input: {
  store: ClaimStore;
  client: ClaimClient;
  source: ClaimSource;
  requestId: string;
}) {
  const { store, client, source, requestId } = input;
  await store.identity();
  return store.checkpoint(async (state, save) => {
    await client.verify(source);
    const claims = await readAssignmentClaims(client, source);
    const key = assignmentClaimKey(source);
    const retained = state.claims[key];
    if (retained?.manualPostPending) {
      const body = claimBody(
        { instanceId: state.instanceId, assignmentEventId: source.assignmentEventId },
        state.displayName,
        true,
      );
      const own = claims.filter(({ comment }) => comment.body === body);
      if (own.length !== 1) throw new Error('claim-publication-unconfirmed');
      retained.commentId = own[0]!.comment.databaseId;
      delete retained.manualPostPending;
      await save();
    }
    // preserve any prior automatic or manual acceptance; another deliberate task still starts.
    if (claims.length)
      return { status: 'handled' as const, winnerId: claims[0]!.comment.databaseId };
    if (retained) throw new Error('claim-publication-unconfirmed');
    state.claims[key] = {
      instanceId: state.instanceId,
      firstPass: requestId,
      attempted: true,
      manualPostPending: true,
    };
    await save();
    const commentId = await client.create(
      source,
      claimBody(
        {
          instanceId: state.instanceId,
          assignmentEventId: source.assignmentEventId,
        },
        state.displayName,
        true,
      ),
    );
    state.claims[key]!.commentId = commentId;
    delete state.claims[key]!.manualPostPending;
    await save();
    return { status: 'handled' as const, winnerId: commentId };
  });
}

/** two passes reduce ordinary contention; provider omissions are a documented recovery risk. */
export async function claimAssignment(input: {
  store: ClaimStore;
  client: ClaimClient;
  source: ClaimSource;
  passId: string;
  hasCapacity: boolean;
  eligibleInstanceIds?: string[];
  nativeAttempted?: boolean;
}): Promise<ClaimDecision> {
  const { store, client, source, passId } = input;
  if (!passId) throw new Error('claim-pass-required');
  let routing: ClaimDecision['routing'];
  const select = async (
    state: AssignmentClaimState,
    save: () => Promise<void>,
  ): Promise<ClaimDecision> => {
    await client.verify(source);
    const claims = await readAssignmentClaims(client, source);
    const eligible =
      !input.eligibleInstanceIds || input.eligibleInstanceIds.includes(state.instanceId);
    if (input.eligibleInstanceIds)
      routing = {
        eligibleInstanceIds: input.eligibleInstanceIds,
        instanceId: state.instanceId,
        eligible,
        ...(claims[0] ? { ownerInstanceId: claims[0].claim!.instanceId } : {}),
      };
    let record = state.claims[assignmentClaimKey(source)];
    if (record && record.instanceId !== state.instanceId)
      return { status: 'recovery-required', code: 'claim-instance-rotated' };
    if (record?.recovery) return { status: 'recovery-required', code: 'claim-recovery-reserved' };
    if (record?.manualPostPending)
      return { status: 'recovery-required', code: 'claim-publication-unconfirmed' };
    const retainedWinner = record?.winnerId;
    if (retainedWinner && !claims.some(({ comment }) => comment.databaseId === retainedWinner))
      return { status: 'recovery-required', code: 'claim-winner-missing' };
    if (retainedWinner && claims[0]?.comment.databaseId !== retainedWinner)
      return { status: 'recovery-required', code: 'claim-winner-changed' };
    if (!record) {
      if (claims.length) {
        state.claims[assignmentClaimKey(source)] = {
          instanceId: state.instanceId,
          firstPass: passId,
          attempted: false,
          winnerId: claims[0]!.comment.databaseId,
        };
        await save();
        return { status: 'other-owner', winnerId: claims[0]!.comment.databaseId };
      }
      if (!eligible) return { status: 'pending', code: 'claim-route-instance-ineligible' };
      if (!input.hasCapacity) return { status: 'at-capacity' };
      record = {
        instanceId: state.instanceId,
        firstPass: passId,
        attempted: true,
        automaticPostPending: true,
      };
      state.claims[assignmentClaimKey(source)] = record;
      await save();
      await client.verify(source);
      record.commentId = await client.create(
        source,
        claimBody(
          {
            instanceId: state.instanceId,
            assignmentEventId: source.assignmentEventId,
          },
          state.displayName,
        ),
      );
      delete record.automaticPostPending;
      await save();
      return { status: 'pending' };
    }
    if (!record.attempted) return { status: 'other-owner', winnerId: record.winnerId };
    if (record.firstPass === passId) return { status: 'pending' };
    if (!record.commentId) {
      const matches = claims.filter(({ claim }) => claim!.instanceId === record.instanceId);
      record.commentId = matches.length === 1 ? matches[0]!.comment.databaseId : undefined;
      if (!record.commentId)
        return { status: 'recovery-required', code: 'claim-publication-unconfirmed' };
      delete record.automaticPostPending;
      await save();
    }
    const winner = claims[0];
    if (!winner) return { status: 'recovery-required', code: 'claim-comment-missing' };
    if (record.winnerId && record.winnerId !== winner.comment.databaseId)
      return { status: 'recovery-required', code: 'claim-winner-changed' };
    record.winnerId = winner.comment.databaseId;
    await save();
    const own = claims.find(({ comment }) => comment.databaseId === record.commentId);
    if (winner.claim!.instanceId !== state.instanceId) {
      if (own) {
        if (own.claim!.instanceId !== state.instanceId)
          return { status: 'recovery-required', code: 'claim-comment-changed' };
        if (record.cleanupRunning)
          return {
            status: 'other-owner',
            winnerId: record.winnerId,
            code: 'claim-cleanup-pending',
          };
        record.cleanupRunning = true;
        record.cleanupPending = true;
        await save();
        try {
          await client.verify(source);
          await client.remove(source, own.comment.databaseId, own.comment.body);
        } catch {
          delete record.cleanupRunning;
          await save();
          return {
            status: 'other-owner',
            winnerId: record.winnerId,
            code: 'claim-cleanup-pending',
          };
        }
        delete record.cleanupRunning;
        record.cleaned = true;
        record.cleanupPending = false;
        await save();
      } else if (!record.cleaned && !record.cleanupPending) {
        return { status: 'recovery-required', code: 'claim-comment-missing' };
      } else if (record.cleanupPending) {
        delete record.cleanupRunning;
        record.cleaned = true;
        record.cleanupPending = false;
        await save();
      }
      return { status: 'other-owner', winnerId: record.winnerId };
    }
    if (!own || own.claim!.instanceId !== state.instanceId)
      return { status: 'recovery-required', code: 'claim-comment-changed' };
    if (record.commentId !== record.winnerId)
      return { status: 'recovery-required', code: 'claim-identity-shared' };
    // a route edit cannot transfer a claim or abandon an uncertain native creation.
    if (!eligible && !record.nativeReceipt && !input.nativeAttempted)
      return {
        status: 'pending',
        code: 'claim-route-owner-ineligible',
        winnerId: record.winnerId,
      };
    if (!input.hasCapacity) return { status: 'at-capacity' };
    await client.verify(source);
    await store.assertClaimCurrent(state, assignmentClaimKey(source));
    return { status: 'owned', winnerId: record.winnerId };
  };
  await store.identity();
  const decision = await store.checkpoint(select);
  if (!routing) return decision;
  const instructions =
    decision.code === 'claim-route-owner-ineligible'
      ? 'The retained claimant is outside the selected pool. Restore its eligibility or use managed task recovery; do not transfer ownership or delete claim evidence.'
      : decision.code === 'claim-route-instance-ineligible'
        ? 'This installation is outside the selected pool. Leave the assignment pending and inspect the target UUIDs and their intake, pause and capacity state; do not try a later rule or infer offline status from silence.'
        : decision.status === 'other-owner'
          ? `Retain the observed owner ***${routing.ownerInstanceId?.slice(-4)}. Pool edits do not authorize takeover.`
          : decision.status === 'at-capacity'
            ? 'This eligible installation has no available capacity. Leave the assignment pending without borrowing capacity or falling through.'
            : undefined;
  return { ...decision, routing, ...(instructions ? { instructions } : {}) };
}

/** the native adapter must verify creation before supplying this receipt. */
export async function acceptAssignmentClaim(input: {
  store: ClaimStore;
  client: ClaimClient;
  source: ClaimSource;
  nativeReceipt: string;
  expectedCommentId?: number;
  assertReserved?: () => Promise<void>;
}) {
  if (!input.nativeReceipt) throw new Error('claim-native-receipt-required');
  return input.store.checkpoint(async (state, save) => {
    const record = state.claims[assignmentClaimKey(input.source)];
    if (
      !record ||
      record.instanceId !== state.instanceId ||
      record.commentId !== record.winnerId ||
      !record.commentId
    )
      throw new Error('claim-owner-required');
    if (input.expectedCommentId !== undefined && input.expectedCommentId !== record.commentId)
      throw new Error('claim-winner-changed');
    await input.assertReserved?.();
    if (record.recovery && record.recovery.successorReceipt !== input.nativeReceipt)
      throw new Error('claim-recovery-reserved');
    if (record.nativeReceipt && record.nativeReceipt !== input.nativeReceipt)
      throw new Error('claim-native-receipt-conflict');
    record.nativeReceipt = input.nativeReceipt;
    await save();
    await input.client.verify(input.source);
    const comments = (await readAssignmentClaims(input.client, input.source)).map(
      ({ comment }) => comment,
    );
    const winner = comments[0];
    if (winner?.databaseId !== record.winnerId) throw new Error('claim-winner-changed');
    const current = comments.find((comment) => comment.databaseId === record.commentId);
    const metadata = current && parseAssignmentClaim(current);
    if (
      !current ||
      current.author?.nodeId !== input.source.receivingNodeId ||
      metadata?.instanceId !== state.instanceId ||
      metadata.assignmentEventId !== input.source.assignmentEventId
    )
      throw new Error('claim-comment-changed');
    const body = claimBody(metadata, state.displayName, true);
    if (current.body !== body) {
      // Only the worker which commits this transition may issue the edit.
      if (record.acceptanceEditPending) throw new Error('claim-acceptance-unconfirmed');
      await input.client.update(input.source, current.databaseId, current.body, body, async () => {
        await input.assertReserved?.();
        record.acceptanceEditPending = true;
        await save();
      });
    }
    if (record.acceptanceEditPending) {
      delete record.acceptanceEditPending;
      await save();
    }
  });
}
