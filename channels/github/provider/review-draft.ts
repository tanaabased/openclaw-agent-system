import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

const body = Type.String({ minLength: 1 });
const side = Type.Union([Type.Literal('LEFT'), Type.Literal('RIGHT')]);
export const reviewDraftSchema = Type.Object(
  {
    event: Type.Union([
      Type.Literal('COMMENT'),
      Type.Literal('REQUEST_CHANGES'),
      Type.Literal('APPROVE'),
    ]),
    body,
    resolutions: Type.Optional(
      Type.Array(
        Type.Object(
          {
            source: Type.String({ minLength: 1 }),
            disposition: Type.Union([
              Type.Literal('addressed'),
              Type.Literal('withdrawn'),
              Type.Literal('not-required'),
            ]),
            evidence: Type.String({ pattern: '\\S' }),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    comments: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1, maxLength: 4096, pattern: '^[^\\u0000\\r\\n]+$' }),
          body,
          line: Type.Integer({ minimum: 1 }),
          side,
          startLine: Type.Optional(Type.Integer({ minimum: 1 })),
          startSide: Type.Optional(side),
        },
        { additionalProperties: false },
      ),
      { maxItems: 400 },
    ),
  },
  { additionalProperties: false },
);
export type ReviewDraft = Static<typeof reviewDraftSchema>;

export class ReviewDraftValidationError extends Error {
  readonly code = 'review-draft-invalid';

  constructor(readonly instruction: string) {
    super(`review-draft-invalid: ${instruction}`);
  }
}

export function assertReviewDraft(draft: unknown): asserts draft is ReviewDraft {
  const [error] = Value.Errors(reviewDraftSchema, draft);
  if (!error) return;
  // Only schema-owned field names and numeric indices belong in the diagnostic.
  const match =
    /^\/(event|body|resolutions(?:\/\d+(?:\/(?:source|disposition|evidence))?)?|comments(?:\/\d+(?:\/(?:path|body|line|side|startLine|startSide))?)?)$/u.exec(
      error.instancePath,
    );
  const field = ['draft', ...(match?.[1]?.split('/') ?? [])].join('.');
  const limit = 'limit' in error.params ? error.params.limit : undefined;
  const reasons: Record<string, string> = {
    maxLength: `must be at most ${limit} characters`,
    minLength: 'must not be empty',
    maxItems: `must contain at most ${limit} comments`,
    minimum: 'must be a positive integer',
    pattern: 'must be a single-line path without NUL characters',
    additionalProperties: 'contains unsupported fields; omit them',
  };
  const fields: Record<string, string> = {
    'draft.event': 'must be COMMENT, REQUEST_CHANGES, or APPROVE',
    'draft.body': 'must be a nonempty string',
    'draft.comments': 'must be an array',
  };
  const reason =
    reasons[error.keyword] ??
    fields[field] ??
    'must match the review draft schema; check required fields and their types';
  throw new ReviewDraftValidationError(`Correct ${field}: it ${reason}.`);
}

export function assertReviewReadback(draft: ReviewDraft, maximum: number): void {
  function check(text: string, field: string) {
    if (text.length > maximum)
      throw new ReviewDraftValidationError(
        `Shorten ${field}: GitHub review readback can verify at most ${maximum} characters per body, including the publication marker in the summary.`,
      );
  }
  check(draft.body, 'draft.body');
  for (const [index, comment] of draft.comments.entries())
    check(comment.body, `draft.comments.${index}.body`);
}

export const reviewEventState = {
  COMMENT: 'COMMENTED',
  REQUEST_CHANGES: 'CHANGES_REQUESTED',
  APPROVE: 'APPROVED',
} as const;
