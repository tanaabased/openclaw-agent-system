import normalize, { type AutomationSchedule } from '../../manifest/automation-schedule.ts';
import type { AutomationModelSettings } from '../../manifest/automation-schema.ts';
import type { AssessmentConfiguration } from '../../manifest/assessment-schema.ts';
import type { IssuePickupPolicy } from './issue-pickup-schema.ts';
import type { RepositoryRoute } from './repository-scope.ts';

/** input provenance is retained without selecting a separate execution engine. */
export interface GitHubIdentityPin {
  login: string;
  nodeId: string;
  /** compact input must be resolved by an authorized consumer before matching or publication. */
  reference?: string;
}

export type GitHubRecipientRole = 'assignee' | 'reviewer';
export type GitHubPullRequestRecipient = (GitHubIdentityPin | { source: 'assignment-actor' }) & {
  roles: GitHubRecipientRole[];
};

export type GitHubApprovedActor = GitHubIdentityPin;

export type GitHubFeedbackPolicy = {
  inherit: boolean;
  allowed: GitHubIdentityPin[];
} & AssessmentConfiguration;

/** effective workflow controls shared by the configuration decoder and native runtimes. */
export interface GitHubNotificationPolicy {
  issuePickup?: IssuePickupPolicy;
  schemaVersion: 3;
  runtimes: Array<'openclaw' | 'codex'>;
  schedule?: AutomationSchedule;
  intervalMinutes: number;
  maxConcurrentItems: number;
  routing: RepositoryRoute[];
  issueAssignment?: AutomationModelSettings & {
    schedule?: AutomationSchedule;
    intervalMinutes?: number;
    paused?: boolean;
    allowed: GitHubApprovedActor[];
    mode: 'plan' | 'work' | 'auto';
    assessment?: AssessmentConfiguration;
    implementation?: AssessmentConfiguration;
    pullRequest?: { recipients?: GitHubPullRequestRecipient[]; defaultAssignmentActor?: boolean };
    feedback?: GitHubFeedbackPolicy;
  };
  reviewRequest?: AutomationModelSettings & {
    schedule?: AutomationSchedule;
    intervalMinutes?: number;
    paused?: boolean;
    allowed: GitHubApprovedActor[];
    review?: AssessmentConfiguration;
    feedback?: GitHubFeedbackPolicy;
  };
}

export function recurringSchedule(value: unknown): AutomationSchedule {
  const schedule = normalize(value);
  if (
    (schedule.kind !== 'cron' && schedule.kind !== 'every') ||
    schedule.count !== undefined ||
    schedule.until !== undefined
  )
    throw new Error('github-recurring-schedule-required');
  return schedule;
}

export function githubWorkflowSchedule(
  policy: GitHubNotificationPolicy,
  workflow: 'issueAssignment' | 'reviewRequest',
): AutomationSchedule {
  const settings = policy[workflow];
  if (settings?.schedule) return settings.schedule;
  if (settings?.intervalMinutes === undefined && policy.schedule) return policy.schedule;
  return {
    kind: 'every',
    seconds: (settings?.intervalMinutes ?? policy.intervalMinutes) * 60,
    missedRun: 'native',
  };
}

export type GitHubNotificationsDeclaration = GitHubNotificationPolicy;
