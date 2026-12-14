import type { ManifestDiagnostic } from '../../manifest/types.ts';
import { Type, type Static } from 'typebox';

import decodeIssuePickup, { issuePickupSchema } from './issue-pickup-schema.ts';
import { repositoryRouteSchema } from './repository-scope.ts';
import { automationModelProperties } from '../../manifest/automation-schema.ts';

import {
  assessmentConfigurationSchema,
  decodeAssessmentConfiguration,
} from '../../manifest/assessment-schema.ts';
import {
  recurringSchedule,
  type GitHubIdentityPin,
  type GitHubNotificationPolicy,
} from './workflow-policy.ts';

const login = Type.String({
  minLength: 1,
  maxLength: 100,
  pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$',
});
const nodeId = Type.String({ minLength: 1, maxLength: 255, pattern: '^[^\\s\\u0000]+$' });
export const githubIdentityReferenceSchema = Type.Union([
  Type.String({
    maxLength: 256,
    pattern: '^@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$',
  }),
  Type.String({
    minLength: 1,
    maxLength: 255,
    pattern: '^(?:[A-Z]+_[A-Za-z0-9_-]+|M[DTE][A-Za-z0-9+/]+={0,2})$',
  }),
  Type.Object({ login, 'node-id': nodeId }, { additionalProperties: false }),
  Type.Object({ name: login, 'node-id': nodeId }, { additionalProperties: false }),
  Type.Object({ owner: login, 'node-id': nodeId }, { additionalProperties: false }),
  Type.Object({ org: login, 'node-id': nodeId }, { additionalProperties: false }),
]);
const identities = () => Type.Array(githubIdentityReferenceSchema);
const customization = Type.Optional(assessmentConfigurationSchema);
const intervalMinutes = Type.Optional(Type.Integer({ minimum: 1, maximum: 1440 }));
const trigger = {
  paused: Type.Optional(Type.Boolean()),
  allowed: Type.Optional(identities()),
  schedule: Type.Optional(Type.Unknown()),
  'interval-minutes': intervalMinutes,
};

export const githubV3Properties = {
  'issue-pickup': Type.Optional(issuePickupSchema),
  'schema-version': Type.Optional(Type.Literal(3)),
  runtimes: Type.Optional(
    Type.Array(Type.Union([Type.Literal('openclaw'), Type.Literal('codex')]), {
      minItems: 1,
      uniqueItems: true,
    }),
  ),
  schedule: Type.Optional(Type.Unknown()),
  'interval-minutes': intervalMinutes,
  'max-concurrent-items': Type.Optional(Type.Integer({ minimum: 1 })),
  'issue-assignment': Type.Optional(
    Type.Object(
      {
        ...trigger,
        ...automationModelProperties,
        mode: Type.Optional(
          Type.Union([Type.Literal('plan'), Type.Literal('work'), Type.Literal('auto')]),
        ),
        assignees: Type.Optional(identities()),
        reviewers: Type.Optional(identities()),
        assessment: customization,
        implementation: customization,
        feedback: customization,
      },
      { additionalProperties: false },
    ),
  ),
  'review-request': Type.Optional(
    Type.Object(
      { ...trigger, ...automationModelProperties, review: customization, feedback: customization },
      { additionalProperties: false },
    ),
  ),
};

export const githubRoutingScopeProperties = {
  routing: Type.Array(repositoryRouteSchema),
};
export const externalGitHubV3Schema = Type.Object(
  { ...githubV3Properties, ...githubRoutingScopeProperties },
  { additionalProperties: false },
);
export type ExternalGitHubV3 = Static<typeof externalGitHubV3Schema>;

function identity(value: Static<typeof githubIdentityReferenceSchema>): GitHubIdentityPin {
  if (typeof value === 'string')
    return value.startsWith('@')
      ? { login: value.slice(1), nodeId: '', reference: value }
      : { login: '', nodeId: value, reference: value };
  const name =
    'login' in value
      ? value.login
      : 'name' in value
        ? value.name
        : 'owner' in value
          ? value.owner
          : value.org;
  return { login: name, nodeId: value['node-id'] };
}

/** normalize execution policy without resolving identities or activating runtime components. */
export default function decodeGitHubV3(
  value: ExternalGitHubV3,
  diagnostics?: ManifestDiagnostic[],
): GitHubNotificationPolicy {
  const issue = value['issue-assignment'];
  const review = value['review-request'];
  const reviewers = (issue?.reviewers ?? []).map(identity);
  const pickup = value['issue-pickup'];
  if (pickup?.schedule !== undefined && pickup.scans !== undefined)
    diagnostics?.push({
      code: 'github-issue-pickup-scans-ignored',
      fieldPath: '/github/issue-pickup/scans',
      message:
        'schedule takes precedence. Remove scans or omit schedule to use evenly spaced scans.',
      severity: 'warning',
    });

  function cadence(input: unknown, fieldPath: string) {
    if (input === undefined) return {};
    try {
      return { schedule: recurringSchedule(input) };
    } catch (error) {
      if (!diagnostics) throw error;
      diagnostics.push({
        code: 'github-schedule-invalid',
        fieldPath,
        message: 'Use a recurring interval or five-field cron schedule without count or until.',
        severity: 'error',
      });
      return {};
    }
  }
  return {
    schemaVersion: 3,
    runtimes: value.runtimes ?? ['openclaw', 'codex'],
    ...cadence(value.schedule, '/github/schedule'),
    intervalMinutes: value['interval-minutes'] ?? 5,
    maxConcurrentItems: value['max-concurrent-items'] ?? 3,
    ...(pickup ? { issuePickup: decodeIssuePickup(pickup) } : {}),
    routing: value.routing,
    ...(issue === undefined
      ? {}
      : {
          issueAssignment: {
            ...cadence(issue.schedule, '/github/issue-assignment/schedule'),
            ...(issue.model === undefined ? {} : { model: issue.model }),
            ...(issue.effort === undefined ? {} : { effort: issue.effort }),
            ...(issue['interval-minutes'] === undefined
              ? {}
              : { intervalMinutes: issue['interval-minutes'] }),
            paused: issue.paused ?? false,
            allowed: (issue.allowed ?? []).map(identity),
            mode: issue.mode ?? 'auto',
            ...(issue.assessment
              ? { assessment: decodeAssessmentConfiguration(issue.assessment) }
              : {}),
            ...(issue.implementation
              ? { implementation: decodeAssessmentConfiguration(issue.implementation) }
              : {}),
            feedback: {
              inherit: true,
              allowed: reviewers,
              ...decodeAssessmentConfiguration(issue.feedback ?? {}),
            },
            pullRequest: {
              defaultAssignmentActor: true,
              recipients: [
                { source: 'assignment-actor' as const, roles: ['assignee' as const] },
                ...(issue.assignees ?? []).map((entry) => ({
                  ...identity(entry),
                  roles: ['assignee' as const],
                })),
                ...reviewers.map((pin) => ({ ...pin, roles: ['reviewer' as const] })),
              ],
            },
          },
        }),
    ...(review === undefined
      ? {}
      : {
          reviewRequest: {
            ...cadence(review.schedule, '/github/review-request/schedule'),
            paused: review.paused ?? false,
            ...(review.model ? { model: review.model } : {}),
            ...(review.effort ? { effort: review.effort } : {}),
            ...(review['interval-minutes'] === undefined
              ? {}
              : { intervalMinutes: review['interval-minutes'] }),
            allowed: (review.allowed ?? []).map(identity),
            ...(review.review ? { review: decodeAssessmentConfiguration(review.review) } : {}),
            feedback: {
              inherit: true,
              allowed: [],
              ...decodeAssessmentConfiguration(review.feedback ?? {}),
            },
          },
        }),
  };
}
