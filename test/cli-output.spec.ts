import assert from 'node:assert/strict';

import ansis from 'ansis';
import stringWidth from 'fast-string-width';

import {
  type CliNotice,
  createCliStyles,
  defaultCliOutput,
  renderCliNotices,
  renderCliSummary,
  writeCliDiagnostics,
  writeCliDiagnosticNotices,
  writeCliJson,
  writeCliSummary,
} from '../cli/output.ts';

const plainStyles = createCliStyles({ NO_COLOR: '1' });

describe('cli/output', () => {
  it('should preserve raw stdout bytes including nul delimiters without appending newlines', () => {
    const chunks: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((value: string) => {
      chunks.push(value);
      return true;
    }) as typeof process.stdout.write;
    try {
      for (const value of ['path.ts\0', 'unterminated', 'complete\n', ''])
        defaultCliOutput.writeStdout(value);
    } finally {
      process.stdout.write = write;
    }
    assert.deepEqual(chunks, ['path.ts\0', 'unterminated', 'complete\n', '']);
  });

  it('should render structured context evidence and recovery in one block at narrow widths', () => {
    const notices: CliNotice[] = [
      {
        condition: {
          key: 'configuration',
          component: 'setup',
          fieldPath: '/AgentX/Field',
          stepId: 'StepX',
          resource: 'ResourceX',
          occurrence: 'AttemptX',
        },
        code: 'configuration-invalid',
        severity: 'error',
        message: 'Configuration unavailable.',
        details: ['safe evidence: OP_NAME /Work/AgentX'],
        remediation: ['run the documented recovery command'],
      },
    ];
    for (const columns of [12, 80]) {
      const plain = renderCliNotices(notices, plainStyles, columns).join('\n');
      const color = renderCliNotices(notices, createCliStyles({ FORCE_COLOR: '3' }), columns).join(
        '\n',
      );
      assert.equal(ansis.strip(color), plain);
      assert.equal(plain.match(/✖ error/gu)?.length, 1);
      assert.ok(plain.split('\n').every((line) => stringWidth(line) <= columns));
      const compact = plain.replace(/\s/gu, '');
      for (const value of [
        'setup:',
        'code=configuration-invalid',
        'field=/AgentX/Field',
        'step=StepX',
        'resource=ResourceX',
        'occurrence=AttemptX',
        'safe evidence: OP_NAME /Work/AgentX',
        'run the documented recovery command',
      ])
        assert.ok(compact.includes(value.replace(/\s/gu, '')));
    }
  });
  it('should retain severity on stderr without decorating machine output', () => {
    for (const json of [false, true]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      writeCliDiagnosticNotices(
        {
          json,
          output: {
            writeStdout: (text) => stdout.push(text),
            writeStderr: (text) => stderr.push(text),
          },
          styles: createCliStyles({ NO_COLOR: '1' }),
          terminalColumns: 24,
        },
        [
          { severity: 'notice', message: 'Useful context.' },
          { severity: 'warning', message: 'Work is incomplete.' },
          { severity: 'error', message: 'Operation failed.' },
        ],
      );
      assert.deepEqual(stdout, []);
      assert.equal(stderr.join('').includes('\u001b'), false);
      if (json)
        assert.equal(stderr.join(''), 'Useful context.\nWork is incomplete.\nOperation failed.\n');
      else {
        assert.match(stderr.join(''), /info/u);
        assert.match(stderr.join(''), /warning/u);
        assert.match(stderr.join(''), /error/u);
        assert.ok(
          stderr
            .join('')
            .split('\n')
            .every((line) => stringWidth(line) <= 24),
        );
      }
    }
  });

  it('should stably sort human severities without mutating notices or mixed-case data', () => {
    const notices = Object.freeze([
      { severity: 'notice' as const, message: 'info A: /Work/AgentX OP_TOKEN' },
      { severity: 'warning' as const, message: 'warning A: HTTP 403' },
      { severity: 'error' as const, message: 'error A: InvalidToken' },
      { severity: 'warning' as const, message: 'warning B: AgentY' },
      { severity: 'error' as const, message: 'error B: GitHub' },
      { severity: 'notice' as const, message: 'info B: 2026-10-07T23:00:00Z' },
    ]);
    const original = structuredClone(notices);
    const lines = renderCliNotices(notices, plainStyles, 120);
    assert.deepEqual(
      lines.filter((line) => line.startsWith('  ')),
      [notices[2]!, notices[4]!, notices[1]!, notices[3]!, notices[0]!, notices[5]!].map(
        ({ message }) => `  ${message}`,
      ),
    );
    assert.deepEqual(notices, original);
  });

  it('should share terminal-cell alignment and explicit padding for compact summaries', () => {
    const input = [
      { label: '工具', style: 'action' as const, value: 'keep AgentX /Work/File.JSON' },
      { label: 'e\u0301', style: 'status' as const, value: 'ready OP_TOKEN' },
    ];
    const compact = renderCliSummary(input, plainStyles, { terminalColumns: 120 });
    assert.deepEqual(compact, ['工具  keep AgentX /Work/File.JSON', 'e\u0301     ready OP_TOKEN']);
    assert.deepEqual(
      renderCliSummary(input, plainStyles, { rowPadding: 1, terminalColumns: 120 }),
      [compact[0], '', compact[1]],
    );
    for (const terminalColumns of [12, 32, 80]) {
      const colored = renderCliSummary(input, createCliStyles({ FORCE_COLOR: '3' }), {
        terminalColumns,
      });
      const plain = renderCliSummary(input, plainStyles, { terminalColumns });
      assert.deepEqual(
        colored.map((line) => ansis.strip(line)),
        plain,
      );
      assert.ok(plain.every((line) => stringWidth(line) <= terminalColumns));
      assert.match(plain.join('').replace(/\s/gu, ''), /AgentX\/Work\/File.JSON/u);
    }
  });

  it('should color status labels but not action or success explanations', () => {
    const colored = renderCliSummary(
      [
        { label: 'installed', style: 'action', value: 'explanation stays neutral' },
        { label: 'healthy', style: 'status', value: 'success prose stays neutral' },
        { label: 'target', style: 'target', value: '/Work/AgentX' },
      ],
      createCliStyles({ FORCE_COLOR: '3' }),
      { terminalColumns: 120 },
    );
    assert.ok(colored[0]!.includes('\u001b[38;2;0;200;138minstalled'));
    assert.ok(colored[0]!.endsWith('explanation stays neutral'));
    assert.ok(colored[1]!.endsWith('success prose stays neutral'));
    assert.ok(colored[2]!.includes('\u001b[38;2;219;39;119m/Work/AgentX'));
  });

  it('should align each summary to its own longest label without color', () => {
    assert.deepEqual(
      renderCliSummary(
        [
          { label: 'valid', style: 'status', value: 'op credential for data' },
          { label: 'source', style: 'target', value: 'store:file' },
          { label: 'environments', style: 'field', value: '1' },
        ],
        plainStyles,
      ),
      ['valid         op credential for data', 'source        store:file', 'environments  1'],
    );
  });

  it('should apply semantic and brand styling only when color is enabled', () => {
    const lines = renderCliSummary(
      [
        { label: 'stored', style: 'action', value: 'op credential for data' },
        { label: 'store', style: 'target', value: 'file' },
      ],
      createCliStyles({ FORCE_COLOR: '1' }),
    );

    assert.equal(
      lines.every((line) => line.includes('\u001B[')),
      true,
    );
    assert.deepEqual(
      lines.map((line) => ansis.strip(line)),
      ['stored  op credential for data', 'store   file'],
    );
  });

  it('should render error and warning summaries with semantic styles', () => {
    const markerStyles = {
      ...plainStyles,
      accent: (value: string) => `<accent>${value}</accent>`,
      action: (value: string) => `<action>${value}</action>`,
      bold: (value: string) => `<bold>${value}</bold>`,
      error: (value: string) => `<error>${value}</error>`,
      field: (value: string) => `<field>${value}</field>`,
      notice: (value: string) => `<notice>${value}</notice>`,
      status: (value: string) => `<status>${value}</status>`,
      target: (value: string) => `<target>${value}</target>`,
      warning: (value: string) => `<warning>${value}</warning>`,
    };

    assert.deepEqual(
      renderCliSummary(
        [
          { label: 'blocked', style: 'error', value: 'inspection failed' },
          { label: 'drift', style: 'warning', value: 'configuration differs' },
        ],
        markerStyles,
      ),
      [
        '<error>blocked</error>  inspection failed',
        '<warning>drift</warning>    configuration differs',
      ],
    );
  });

  it('should align optional lifecycle components as a third summary column', () => {
    assert.deepEqual(
      renderCliSummary(
        [
          { component: 'manifest', label: 'valid', style: 'status', value: 'Agent manifest' },
          { component: 'github', label: 'valid', style: 'status', value: 'Tool configuration' },
          { label: 'manifest', style: 'target', value: '/workspace/agent.yaml' },
        ],
        plainStyles,
      ),
      [
        'valid     manifest  Agent manifest',
        'valid     github    Tool configuration',
        'manifest            /workspace/agent.yaml',
      ],
    );
  });

  it('should write one trailing newline for human summaries', () => {
    const written: string[] = [];

    writeCliSummary(
      { writeStderr() {}, writeStdout: (value) => written.push(value) },
      [{ label: 'valid', style: 'status', value: 'agent system manifest' }],
      plainStyles,
    );

    assert.deepEqual(written, ['valid  agent system manifest\n']);
  });

  it('should keep json output undecorated', () => {
    const written: string[] = [];

    writeCliJson(
      { writeStderr() {}, writeStdout: (value) => written.push(value) },
      { agentId: 'data' },
    );

    assert.deepEqual(written, ['{\n  "agentId": "data"\n}\n']);
  });

  it('should write diagnostics only to stderr', () => {
    const stderr: string[] = [];
    const stdout: string[] = [];

    writeCliDiagnostics(
      {
        writeStderr: (value) => stderr.push(value),
        writeStdout: (value) => stdout.push(value),
      },
      ['first diagnostic', 'second diagnostic'],
    );

    assert.deepEqual(stderr, ['first diagnostic\nsecond diagnostic\n']);
    assert.deepEqual(stdout, []);
  });

  it('should render labelled notices with hanging indentation and neutral content', () => {
    const lines = renderCliNotices(
      [
        {
          severity: 'notice',
          message: 'Channel-wide operator recognition remains subject to tool policy.',
        },
        { severity: 'warning', message: 'Reload the Gateway, then verify a fresh assignment.' },
      ],
      plainStyles,
      32,
    );

    assert.deepEqual(lines, [
      '',
      'messages',
      '',
      '⚠ warning',
      '  Reload the Gateway, then',
      '  verify a fresh assignment.',
      '',
      'ℹ info',
      '  Channel-wide operator',
      '  recognition remains subject to',
      '  tool policy.',
    ]);
  });

  it('should style only notice labels when color is enabled', () => {
    const lines = renderCliNotices(
      [{ severity: 'notice', message: 'Information remains readable.' }],
      createCliStyles({ FORCE_COLOR: '1' }),
    );

    assert.equal(ansis.strip(lines[3] ?? ''), 'ℹ info');
    assert.equal(lines[4], '  Information remains readable.');
    assert.notEqual(lines[3], ansis.strip(lines[3] ?? ''));
    assert.equal(lines[1], '\u001b[1mmessages\u001b[22m');
  });
  it('should render red errors with neutral guidance at narrow widths and honor no-color', () => {
    const notices = [
      { severity: 'warning' as const, message: 'Keep accumulated warning.' },
      {
        severity: 'error' as const,
        message: 'collaboration: Cannot reconcile. code=collaboration-failed',
      },
      {
        severity: 'notice' as const,
        message: 'Unattempted work: models. Fix configuration then rerun install.',
      },
    ];
    for (const columns of [1, 12, 32, 80]) {
      const colored = renderCliNotices(notices, createCliStyles({ FORCE_COLOR: '3' }), columns);
      const plain = renderCliNotices(
        notices,
        createCliStyles({ NO_COLOR: '', FORCE_COLOR: '3' }),
        columns,
      );
      assert.deepEqual(
        colored.map((line) => ansis.strip(line)),
        plain,
      );
      assert.ok(plain.every((line) => stringWidth(line) <= columns && !line.includes('\u001b')));
      assert.match(plain.join('').replace(/\s+/gu, ''), /Cannotreconcile/u);
    }
    const colored = renderCliNotices(notices, createCliStyles({ FORCE_COLOR: '1' }), 120);
    assert.ok(colored.some((line) => line.includes('✖ error') && line.includes('\u001b[31m')));
    assert.ok(
      colored.some((line) => line.includes('Cannot reconcile') && !line.includes('\u001b[')),
    );
    assert.ok(
      colored.includes('  Unattempted work: models. Fix configuration then rerun install.'),
    );
  });
});
