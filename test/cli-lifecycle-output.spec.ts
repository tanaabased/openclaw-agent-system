import assert from 'node:assert/strict';

import ansis, { Ansis } from 'ansis';
import stringWidth from 'fast-string-width';

import { createCliStyles, type CliStyles, renderCliLifecycleTable } from '../cli/output.ts';
import { lifecycleTableLines } from '../core/lifecycle-presentation.ts';
import lifecycleDetails from '../cli/lifecycle-details.ts';
import writeLifecycleReport from '../cli/lifecycle-report.ts';
import { doctorFindings, installOutcomes } from './lifecycle-presentation-fixtures.ts';

const renderTable = (...args: Parameters<typeof renderCliLifecycleTable>) =>
  renderCliLifecycleTable(...args).slice(1, -1);

const plainStyles = createCliStyles({ NO_COLOR: '1' });
const markerStyles: CliStyles = {
  ...plainStyles,
  accent: (value) => `<accent>${value}</accent>`,
  action: (value) => `<action>${value}</action>`,
  bold: (value) => `<bold>${value}</bold>`,
  error: (value) => `<error>${value}</error>`,
  field: (value) => `<dim>${value}</dim>`,
  notice: (value) => `<notice>${value}</notice>`,
  status: (value) => `<status>${value}</status>`,
  target: (value) => `<target>${value}</target>`,
  warning: (value) => `<warning>${value}</warning>`,
};

describe('cli/lifecycle-output', () => {
  it('should use the same emphasis for totals and rows in compact lifecycle sections', () => {
    const items = [
      ...doctorFindings,
      ...installOutcomes,
      ...['ZEBRA', 'ALPHA'].map((name, index) => ({
        component: 'automations',
        code: 'automation-healthy',
        automationName: name,
        stepId: String(index),
        status: 'healthy' as const,
        message: `Automation ${index}: healthy`,
      })),
    ];
    const render = (styles: CliStyles, terminalColumns: number) => {
      const stdout: string[] = [];
      writeLifecycleReport(
        {
          styles,
          terminalColumns,
          output: { writeStdout: (value) => stdout.push(value), writeStderr() {} },
        },
        items,
        '/Work/LongWorkspacePath/AgentX',
        'AgentX',
      );
      return stdout.join('');
    };
    const styles = createCliStyles({ FORCE_COLOR: '3' });
    const colored = render(styles, 160);
    const plain = ansis.strip(colored);
    assert.equal(plain, render(plainStyles, 160));
    assert.match(
      plain,
      /system & agent +─+\nagent[\s\S]*\n\nenvironment +─+\npath[\s\S]*tools & access +─+\ngit /u,
    );
    assert.match(
      plain,
      /automations +─+\nautomation +healthy +name: ALPHA\nautomation +healthy +name: ZEBRA/u,
    );
    const terminal = new Ansis(3);
    assert.ok(colored.includes(terminal.green('4 healthy')));
    assert.ok(colored.includes(terminal.green('healthy')));
    assert.ok(colored.includes(styles.section('system & agent')));
    assert.ok(colored.includes(styles.field('2 unchanged')));
    assert.ok(colored.includes(styles.field('unchanged')));
    for (const status of ['created', 'updated', 'removed']) {
      assert.ok(colored.includes(styles.bold(styles.action('1 ' + status))));
      assert.ok(colored.includes(styles.bold(styles.action(status))));
    }
    assert.ok(colored.includes(styles.warning('1 manual')));
    assert.ok(colored.includes(styles.error('2 blocked')));
    const narrow = render(plainStyles, 32);
    assert.equal(ansis.strip(render(styles, 32)), narrow);
    assert.ok(
      narrow
        .trimEnd()
        .split('\n')
        .every((line) => stringWidth(line) <= 32),
    );
    assert.ok(narrow.replace(/\s+/gu, ' ').includes('Keep the full remediation available'));
  });

  it('should keep retired confirmations dim and real retirement problems actionable', () => {
    const rows = lifecycleTableLines([
      lifecycleDetails({
        component: 'automations',
        stepId: 'backup',
        code: 'automation-retired',
        status: 'healthy',
        message: 'Automation backup: retired.',
      }),
      ...['automation-retired-id', 'automation-ownership-conflict'].map((code) =>
        lifecycleDetails({
          component: 'automations',
          stepId: 'backup',
          code,
          status: 'blocked',
          message: 'Automation backup: ' + code,
        }),
      ),
    ]);
    const rendered = renderTable(rows, '/workspace', markerStyles, 240);
    assert.match(
      rendered[0]!,
      /^automation +<dim>neutral<\/dim> +<dim>name: BACKUP; condition: retired/u,
    );
    assert.ok(
      rows
        .slice(1)
        .every(
          ({ attention, style, label }) => attention && style === 'error' && label === 'blocked',
        ),
    );
    assert.ok(rows.slice(1).every(({ value }) => !value.includes('confirmation disappears')));
  });
  it('should keep tables flush left and separate logical rows without splitting wrapped lines', () => {
    const rows = renderCliLifecycleTable(
      lifecycleTableLines(doctorFindings),
      '/workspace',
      plainStyles,
      240,
    );
    assert.equal(rows[0], '');
    assert.equal(rows.at(-1), '');
    assert.equal(rows.at(-2), 'workspace  /workspace');
    assert.ok(rows[1]!.startsWith('agent'));
    assert.equal(rows[2], '');
    assert.ok(rows[3]!.startsWith('security'));
    assert.equal(rows.at(-3), '');
  });
  it('should allow compact lifecycle rows without changing wrapped rows or footer', () => {
    const lines = lifecycleTableLines(installOutcomes);
    const padded = renderCliLifecycleTable(lines, '/Work/AgentX', plainStyles, 40);
    const compact = renderCliLifecycleTable(lines, '/Work/AgentX', plainStyles, 40, {
      rowPadding: 0,
    });
    assert.deepEqual(compact.filter(Boolean), padded.filter(Boolean));
    assert.equal(
      padded.filter((line) => line === '').length - compact.filter((line) => line === '').length,
      lines.length - 1,
    );
    assert.equal(compact.at(-2), 'workspace  /Work/AgentX');
  });

  it('should style individual cells and keep workspace metadata neutral', () => {
    const rows = renderTable(
      lifecycleTableLines([...doctorFindings, ...installOutcomes]),
      '/workspace',
      markerStyles,
      240,
    ).filter(Boolean);
    for (const row of rows) {
      assert.equal(row.includes('<target>'), false);
    }
    assert.match(rows[0]!, /^agent +<status>healthy<\/status> +<dim>/);
    assert.match(rows[1]!, /^<bold>security<\/bold> +<warning>warning<\/warning> +This/);
    assert.match(rows[2]!, /^<bold>git<\/bold> +<error>blocked<\/error> +Git/);
    assert.match(rows[3]!, /^<bold>github-notifications<\/bold> +<dim>manual<\/dim> +Manual/);
    assert.match(rows[4]!, /^<bold>path<\/bold> +<warning>drift<\/warning> +Executable/);
    assert.match(rows[7]!, /^agent +<status>unchanged<\/status> +<dim>/);
    for (const row of rows.slice(8, 11)) {
      assert.match(row, /<action>(updated|created|removed)<\/action> +[^<]/);
      assert.equal(row.includes('<dim>') || row.includes('<bold>'), false);
    }
    assert.equal(rows.at(-1), 'workspace  <bold>/workspace</bold>');
  });

  it('should keep colored and no-color layouts identical, with no-color taking precedence', () => {
    const lines = lifecycleTableLines([...doctorFindings, ...installOutcomes]);
    const colored = renderTable(lines, '/workspace', createCliStyles({ FORCE_COLOR: '3' }), 80);
    const plain = renderTable(
      lines,
      '/workspace',
      createCliStyles({ NO_COLOR: '', FORCE_COLOR: '3' }),
      80,
    );
    assert.ok(colored.some((line) => line.includes('\u001b[')));
    assert.ok(plain.every((line) => !line.includes('\u001b')));
    assert.deepEqual(
      colored.map((line) => ansis.strip(line)),
      plain,
    );
    assert.equal(colored.at(-1), 'workspace  \u001b[1m/workspace\u001b[22m');
    for (const row of colored.filter((line) => line && !line.trimStart().startsWith('workspace'))) {
      if (row.startsWith(' ')) {
        // eslint-disable-next-line no-control-regex -- Explanations must not contain ANSI foreground colors.
        assert.equal(/\u001b\[(?:3[0-7]|38;)/.test(row), false);
      }
    }
  });

  it('should wrap under the explanation column without losing words or explicit paragraphs', () => {
    const message =
      'Restore the configured file before retrying this operation.\n\nKeep all remediation words.';
    const rows = renderTable(
      lifecycleTableLines([{ component: 'git', status: 'blocked', message }]),
      '/workspace',
      plainStyles,
      40,
    ).slice(0, -2);
    const offset = 'git  blocked  '.length;
    assert.ok(rows.length > 3);
    assert.ok(rows.every((row) => stringWidth(row) <= 40));
    assert.ok(rows.slice(1).every((row) => row.startsWith(' '.repeat(offset))));
    assert.equal(
      rows
        .map((row) => row.slice(offset))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
      message.replace(/\s+/g, ' '),
    );
    assert.ok(rows.includes(' '.repeat(offset)));
  });

  it('should stack explanations when a useful third column does not fit', () => {
    const message = 'Use native tools and restrict generic execution.';
    const rows = renderTable(
      lifecycleTableLines([{ component: 'github-notifications', status: 'manual', message }]),
      '/workspace',
      plainStyles,
      40,
    );
    assert.equal(rows[0], 'github-notifications  manual');
    assert.ok(rows.slice(1, -2).every((row) => row.startsWith('  ') && stringWidth(row) <= 40));
    assert.equal(
      rows
        .slice(1, -2)
        .map((row) => row.trim())
        .join(' '),
      message,
    );
  });

  it('should preserve oversized tokens and keep even very narrow headers readable', () => {
    const token = '/workspace/a-very-long-unbroken-file-name';
    for (const columns of [1, 2, 12, 40, 80]) {
      const rows = renderTable(
        lifecycleTableLines([
          { component: 'github-notifications', status: 'manual', message: token },
        ]),
        '/workspace',
        plainStyles,
        columns,
      ).slice(0, -2);
      assert.ok(rows.every((row) => stringWidth(row) <= columns));
      assert.equal(rows.join('').replace(/\s/g, ''), `github-notificationsmanual${token}`);
    }
  });

  it('should measure terminal cells rather than code units', () => {
    const rows = renderTable(
      lifecycleTableLines([
        { component: '工具', status: 'healthy', message: '检查 café e\u0301 ready' },
        { component: 'path', status: 'healthy', message: 'Path ready' },
      ]),
      '/workspace',
      plainStyles,
      80,
    ).filter(Boolean);
    assert.equal(rows[0]!.indexOf('healthy'), 4);
    assert.equal(rows[1]!.indexOf('healthy'), 6);
    assert.equal(stringWidth(rows[0]!.slice(0, rows[0]!.indexOf('healthy'))), 6);
    assert.ok(rows[0]!.endsWith('检查 café e\u0301 ready'.normalize()));
  });

  it('should use a deterministic width when terminal width is absent or invalid', () => {
    const lines = lifecycleTableLines(doctorFindings);
    const expected = renderCliLifecycleTable(lines, '/workspace', plainStyles, 80);
    for (const columns of [undefined, 0, -1, NaN, Infinity]) {
      assert.deepEqual(
        renderCliLifecycleTable(lines, '/workspace', plainStyles, columns),
        expected,
      );
    }
    assert.deepEqual(renderCliLifecycleTable([], '/workspace', plainStyles), [
      '',
      'workspace  /workspace',
      '',
    ]);
  });
});
