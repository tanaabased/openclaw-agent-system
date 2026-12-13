import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import { assessmentSchema, selectedProfileSchema } from '../../agent/models/model-routing.ts';
import WorkflowRequestError from '../../agent/tasks/workflow-request-error.ts';
import {
  assertReviewDraft,
  ReviewDraftValidationError,
  reviewDraftSchema,
} from '../../channels/github/provider/review-draft.ts';

/** authored choices only; native invocation selects ownership, credentials and retained effects. */
export const reviewRequestSchema = Type.Object(
  {
    action: Type.Literal('review'),
    operation: Type.Union([
      Type.Literal('check'),
      Type.Literal('scan'),
      Type.Literal('next'),
      Type.Literal('prepare'),
      Type.Literal('reconcile'),
      Type.Literal('context'),
      Type.Literal('publish'),
      Type.Literal('launch'),
      Type.Literal('retire'),
    ]),
    target: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    assessment: Type.Optional(assessmentSchema),
    overrides: Type.Optional(Type.Partial(selectedProfileSchema)),
    draft: Type.Optional(reviewDraftSchema),
  },
  { additionalProperties: false },
);

export function assertReviewRequestDraft(authored: object) {
  if (!('draft' in authored) || authored.draft === undefined) return;
  try {
    assertReviewDraft(authored.draft);
  } catch (error) {
    if (!(error instanceof ReviewDraftValidationError)) throw error;
    throw new WorkflowRequestError(error.code, error.instruction);
  }
}

export function parseReviewRequest(authored: Record<string, unknown>) {
  type ReviewRequest = Static<typeof reviewRequestSchema>;
  if (!Value.Check(reviewRequestSchema, authored)) {
    assertReviewRequestDraft(authored);
    throw new Error('review-request-invalid');
  }
  const input: ReviewRequest = authored;
  if (input.operation === 'prepare' && !input.target?.trim())
    throw new WorkflowRequestError(
      'review-prepare-target-required',
      'Set target to the exact PR URL returned by review next for this assessment. If unavailable, call review next first.',
    );
  const allowed: Record<ReviewRequest['operation'], string[]> = {
    check: [],
    scan: [],
    next: ['target'],
    prepare: ['target', 'title', 'assessment', 'overrides'],
    reconcile: ['target'],
    context: [],
    publish: ['draft'],
    launch: ['target', 'overrides'],
    retire: ['target'],
  };
  if (
    Object.keys(authored).some(
      (key) => !['action', 'operation', ...allowed[input.operation]].includes(key),
    )
  )
    throw new Error('review-operation-arguments-invalid');
  return input;
}
