import normalize from '../manifest/automation-schedule.ts';
import compile from '../agent/automations/codex-automation-schedule.ts';
import { notificationAuthorityDigest } from '../agent/notification-authority.ts';
import assert from 'node:assert/strict';

import { stringify } from 'yaml';

import { codexIntakeJobs } from '../agent/automations/codex-intake-policy.ts';
import openclawIntakeJobs from '../agent/automations/openclaw-intake-policy.ts';
import {
  githubNotificationRuntimeBlocker,
  githubNotificationRuntimeDiagnostics,
} from '../channels/github/notification-policy.ts';
import parseAgentManifest from '../manifest/parse.ts';

const actor = { login: 'pirog', 'node-id': 'MDQ6VXNlcjcxMzQyNA==' };
const policy = { 'schema-version': 3, routing: ['tanaabased/*'] };

function parse(configuration: unknown, username: unknown = 'pirog') {
  return parseAgentManifest(
    stringify({
      'schema-version': 1,
      agent: { id: 'pirog' },
      github: { host: 'github.com', username, ...(configuration as object) },
    }),
  );
}

function parsed(configuration: unknown) {
  const result = parse(configuration);
  if (result.status !== 'valid') throw new Error(JSON.stringify(result.diagnostics));
  const declaration = result.manifest.github?.notifications;
  assert.ok(declaration?.schemaVersion === 3);
  return declaration;
}

describe('channels/github/notification-policy', () => {
  it('should share calendar defaults but prefer local intervals and explicit workflow schedules', () => {
    const model = 'openai/gpt-6-luna';
    const schedule = { cron: '*/15 9-11 * * 1-5', timezone: 'America/New_York' };
    const config = {
      ...policy,
      schedule,
      'interval-minutes': 11,
      'issue-assignment': { model, 'interval-minutes': 7 },
      'review-request': { model },
      'issue-pickup': { model, projects: [{ repository: 'tanaabased/*' }] },
    };
    const local = {
      ...config,
      'issue-assignment': { ...config['issue-assignment'], schedule },
      'review-request': { model, schedule: { every: '13 minutes' } },
    };
    assert.equal(
      notificationAuthorityDigest(parsed(config)),
      notificationAuthorityDigest(parsed(local)),
    );
    for (const input of [config, local]) {
      const result = parse(input);
      if (result.status !== 'valid') assert.fail(JSON.stringify(result.diagnostics));
      for (const jobs of [codexIntakeJobs, openclawIntakeJobs]) {
        const projected = jobs(result.manifest);
        const get = (id: string) => projected.find((job) => job.id === 'github-' + id)!.schedule;
        const calendar = get(input === config ? 'review-request' : 'issue-assignment');
        assert.deepEqual(calendar, normalize(schedule));
        assert.ok(
          compile(calendar).endsWith(
            'RRULE:FREQ=WEEKLY;BYHOUR=9,10,11;BYMINUTE=0,15,30,45;BYDAY=MO,TU,WE,TH,FR;BYSECOND=0',
          ),
        );
        assert.deepEqual(
          input === config ? get('issue-assignment') : get('review-request'),
          normalize(input === config ? 'every 7 minutes' : 'every 13 minutes'),
        );
        assert.equal(compile(get('issue-pickup')), 'FREQ=DAILY;BYHOUR=3,4;BYMINUTE=0,15,30,45');
      }
    }
  });

  it('should reject invalid, one-shot or finite polling even when overridden', () => {
    for (const schedule of [
      null,
      'in 1 hour',
      '2026-10-01T09:00:00Z',
      { every: '1 hour', count: 2 },
      { cron: '0 9 * * *', until: '2026-10-01T09:00:00Z' },
      'invalid',
    ]) {
      for (const settings of [
        { schedule, 'issue-assignment': { schedule: 'every 5 minutes' } },
        { 'issue-assignment': { schedule } },
        { 'review-request': { schedule } },
      ]) {
        const result = parse({ ...policy, ...settings });
        assert.equal(result.status, 'invalid');
        assert.ok(result.diagnostics.some((d) => d.code === 'github-schedule-invalid'));
      }
    }
  });

  const pollingIntervals = [
    { name: 'review override only', review: 60, expected: [5, 60] },
    { name: 'assignment override only', assignment: 1, expected: [1, 5] },
    {
      name: 'both overrides over a global interval',
      global: 11,
      assignment: 9,
      review: 1440,
      expected: [9, 1440],
    },
    { name: 'the global interval', global: 17, expected: [17, 17] },
    { name: 'the default interval', expected: [5, 5] },
  ];
  for (const { name, global, assignment, review, expected } of pollingIntervals) {
    it(`should project ${name} to both runtimes`, () => {
      const model = 'openai/gpt-6-luna';
      const result = parse({
        ...policy,
        'interval-minutes': global,
        'issue-assignment': { model, 'interval-minutes': assignment },
        'review-request': { model, 'interval-minutes': review },
      });
      if (result.status !== 'valid') assert.fail(JSON.stringify(result.diagnostics));
      for (const jobs of [codexIntakeJobs, openclawIntakeJobs]) {
        const projected = jobs(result.manifest);
        for (const [id, minutes] of [
          ['github-issue-assignment', expected[0]!],
          ['github-review-request', expected[1]!],
        ] as const) {
          assert.deepEqual(projected.find((job) => job.id === id)?.schedule, {
            kind: 'every',
            missedRun: 'native',
            seconds: minutes * 60,
          });
        }
      }
    });
  }

  it('should allow native OpenClaw assignment and review workflows', () => {
    const supported = {
      ...policy,
      runtimes: ['openclaw', 'codex'],
      'issue-assignment': { allowed: [actor], mode: 'plan', feedback: {} },
      'review-request': undefined,
    };
    assert.equal(githubNotificationRuntimeBlocker(parsed(supported), 'openclaw'), undefined);
    assert.deepEqual(
      githubNotificationRuntimeDiagnostics(
        parsed({
          ...supported,
          'issue-assignment': {
            ...supported['issue-assignment'],
            assessment: { skill: 'custom:assess' },
          },
        }),
        'openclaw',
      ),
      [],
    );
    for (const mode of ['work', 'auto']) {
      assert.deepEqual(
        githubNotificationRuntimeDiagnostics(
          parsed({
            ...supported,
            'issue-assignment': { ...supported['issue-assignment'], mode },
          }),
          'openclaw',
        ),
        [],
      );
    }
    const review = parsed({ ...supported, 'review-request': { allowed: [{ ...actor }] } });
    assert.equal(githubNotificationRuntimeBlocker(review, 'openclaw'), undefined);
    assert.deepEqual(githubNotificationRuntimeDiagnostics(review, 'openclaw'), []);
    for (const skill of [
      'agent-system-task-assessment',
      'agent-system:agent-system-task-assessment',
    ]) {
      assert.equal(
        githubNotificationRuntimeBlocker(
          parsed({
            ...supported,
            'issue-assignment': { ...supported['issue-assignment'], assessment: { skill } },
          }),
          'openclaw',
        ),
        undefined,
      );
    }
  });

  it('should report every unavailable capability without hiding required assignment blockers', () => {
    const declaration = parsed({
      ...policy,
      'issue-assignment': {
        allowed: [actor],
        mode: 'work',
        feedback: {},
        assessment: { skill: 'custom:assess' },
      },
      'review-request': { allowed: [{ ...actor }] },
    });
    const diagnostics = githubNotificationRuntimeDiagnostics(declaration, 'openclaw');
    assert.deepEqual(
      new Set(
        diagnostics.filter(({ status }) => status === 'warning').map(({ fieldPath }) => fieldPath),
      ),
      new Set(),
    );
    assert.deepEqual(
      new Set(
        diagnostics.filter(({ status }) => status === 'blocked').map(({ fieldPath }) => fieldPath),
      ),
      new Set(),
    );
    assert.equal(githubNotificationRuntimeBlocker(declaration, 'openclaw'), undefined);
    assert.deepEqual(
      githubNotificationRuntimeDiagnostics(declaration, 'codex').map(({ workflow, status }) => ({
        workflow,
        status,
      })),
      [],
    );
  });

  it('should normalize assessment skill ids and retain optional guidance forms', () => {
    for (const [skill, normalized] of [
      ['assess', 'assess'],
      ['$assess', 'assess'],
      ['company:assess', 'company:assess'],
      [' $company:assess ', 'company:assess'],
    ]) {
      for (const guidance of [
        undefined,
        'Prefer small fixes.',
        'First investigate.\nThen plan.',
        { file: 'guidance/assessment.md' },
      ]) {
        const assessment = parsed({
          ...policy,
          'issue-assignment': {
            assessment: { skill, ...(guidance === undefined ? {} : { guidance }) },
          },
        }).issueAssignment!.assessment!;
        assert.equal(assessment.skill, normalized);
        assert.deepEqual(assessment.guidance, guidance);
      }
    }
    assert.deepEqual(
      parsed({ ...policy, 'issue-assignment': { assessment: { guidance: 'Be concise.' } } })
        .issueAssignment!.assessment,
      { guidance: 'Be concise.' },
    );
    for (const assessment of [
      { skill: 'run arbitrary instructions' },
      { skill: { file: 'SKILL.md' } },
      { skill: { inline: 'Assess.' } },
      { skill: '$' },
      { skill: 'a\nb' },
      { skill: '../skill' },
      { guidance: '' },
      { guidance: { file: 'guide.md', inline: 'Also this' } },
      { implementation: {} },
    ])
      assert.equal(parse({ ...policy, 'issue-assignment': { assessment } }).status, 'invalid');
  });
  it('should reject legacy mixtures and unsupported customization or mode fields', () => {
    for (const extra of [
      { 'approved-actors': [actor] },
      { 'approved-issue-assigners': [actor] },
      { 'assignment-types': ['issue'] },
      { 'initial-mode': 'work' },
      { 'max-concurrent-issues': 2 },
      { 'pull-request': { reviewers: [actor] } },
      { 'issue-assignment': { mode: 'guided' } },
      { 'issue-assignment': { guidance: 'implement everything' } },
      { 'review-request': { mode: 'work' } },
      { feedback: { mode: 'work' } },
    ])
      assert.equal(parse({ ...policy, ...extra }).status, 'invalid', JSON.stringify(extra));
    assert.equal(parse({ 'issue-assignment': { allowed: [actor] } }).status, 'invalid');
  });

  it('should require bounded cadence, capacity, runtime selection, and explicit repository scope', () => {
    for (const extra of [
      { runtimes: [] },
      { runtimes: ['other'] },
      { runtimes: ['codex', 'codex'] },
      { 'interval-minutes': 0 },
      { 'interval-minutes': 1441 },
      { 'interval-minutes': 1.5 },
      { 'max-concurrent-items': 0 },
      { 'max-concurrent-items': 1.5 },
      { routing: null },
      { routing: ['owner/**'] },
      { 'schema-version': 4 },
    ])
      assert.equal(parse({ ...policy, ...extra }).status, 'invalid', JSON.stringify(extra));
    for (const workflow of ['issue-assignment', 'review-request']) {
      for (const interval of [0, 1441, 1.5]) {
        const configuration = { ...policy, [workflow]: { 'interval-minutes': interval } };
        assert.equal(parse(configuration).status, 'invalid', JSON.stringify(configuration));
      }
    }
    assert.equal(parse({ 'schema-version': 3 }).status, 'invalid');
    for (const username of [null, '', { 'from-environment': 'GH_USER' }]) {
      assert.equal(parse(policy, username).status, 'invalid');
    }
  });

  it('should reject incomplete pins and ambiguous identities within each authority list', () => {
    for (const key of ['issue-assignment', 'review-request']) {
      for (const allowed of [
        [{ login: 'pirog' }],
        [{ ...actor, 'node-id': 'contains space' }],
        [{ ...actor, 'operator-owner': 'true' }],
        [actor, { ...actor, login: 'renamed' }],
        [actor, { login: 'PIROG', 'node-id': 'U_other' }],
      ])
        assert.equal(parse({ ...policy, [key]: { allowed } }).status, 'invalid');
    }
  });
});
