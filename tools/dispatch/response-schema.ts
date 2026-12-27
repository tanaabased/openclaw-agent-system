import { Type } from 'typebox';

const count = Type.Integer({ minimum: 0 });
export const mergeReadinessSchema = Type.Object(
  {
    url: Type.String({
      pattern: '^https://github[.]com/[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+/pull/[1-9][0-9]*$',
    }),
    current: Type.Boolean(),
    state: Type.String(),
    isDraft: Type.Boolean(),
    headRefOid: Type.String(),
    reviewDecision: Type.String(),
    reviewer: Type.String(),
    approvalHead: Type.String(),
    checksHead: Type.String(),
    passed: count,
    failed: count,
    total: count,
    unresolvedThreads: count,
    threadResolutionRequired: Type.Optional(Type.Boolean()),
    mergeable: Type.String(),
    mergeStateStatus: Type.String(),
  },
  { additionalProperties: false },
);

export const responseRequestSchema = Type.Object(
  {
    action: Type.Literal('response'),
    blocks: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Object({ mergeReadiness: mergeReadinessSchema }, { additionalProperties: false }),
          Type.Object(
            {
              section: Type.Optional(
                Type.Union([
                  Type.Literal('assessment'),
                  Type.Literal('assessment-reply'),
                  Type.Literal('work'),
                  Type.Literal('delivery'),
                  Type.Literal('delivery-reply'),
                  Type.Literal('debug'),
                ]),
              ),
              markdown: Type.String(),
            },
            { additionalProperties: false },
          ),
        ]),
      ),
    ),
  },
  { additionalProperties: false },
);
