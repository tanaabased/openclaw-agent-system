import { fileURLToPath } from 'node:url';
import { installCodexLauncher } from './install-codex-launcher.ts';
import { Command, InvalidArgumentError, Option } from 'commander';
import debug from 'debug';
import metadata from '../package.json' with { type: 'json' };
import { codexBindingCommand } from '../agent/identity/codex-binding-command.ts';
import {
  CodexSetupError,
  inspectCodexSetup,
  installCodexSetup,
  withCodexSetupSignal,
} from '../agent/lifecycle/codex-setup.ts';
import enrollCodexOp from '../credentials/codex-op-enrollment.ts';
import { AgentSystemLifecycleError } from '../core/lifecycle-registry.ts';
import { lifecycleTableLines, orderDoctorFindings } from '../core/lifecycle-presentation.ts';
import confirmSetupInstall from './setup-consent.ts';
import lifecycleDetails from './lifecycle-details.ts';
import presentCliCommand from './presentation.ts';
import {
  type CliDiagnosticOptions,
  createCliStyles,
  defaultCliOutput,
  writeCliDiagnosticNotices,
  writeCliError,
  writeCliJson,
  writeCliLifecycleTable,
  writeCliSummary,
} from './output.ts';

export default async function runCodexOperator(pluginData: string, args: string[]) {
  const styles = createCliStyles();
  const output = defaultCliOutput;
  const root = new Command('agent-system')
    .description("manage the selected Codex profile's Agent System workspace.")
    .usage('[--codex-home <directory>] [options] [command]')
    .version(metadata.version, '-V, --version')
    .option('--json', 'write one structured json result.')
    .option('--debug', 'show command diagnostics on stderr.')
    .configureHelp({
      styleTitle: styles.action,
      styleUsage: (str) => str.replace(/\[[^\]]+\]/gu, (value) => styles.field(value)),
    })
    .addHelpText(
      'after',
      '\n' +
        styles.action('Environment Variables:') +
        '\n  CODEX_HOME  select the Codex profile (override with --codex-home <directory> before the command).',
    )
    .showHelpAfterError()
    .allowExcessArguments(false);
  const logger = debug('agent-system:cli');
  root.hook('preAction', (_root, command) => {
    if (root.opts().debug) logger.enabled = true;
    logger('run %s from %s', command.name(), fileURLToPath(import.meta.url));
  });

  // every action shares one diagnostic boundary, including partial installation failures.
  function action(command: Command, run: (options: CliDiagnosticOptions) => Promise<void>) {
    command.action(async () => {
      const options = { json: root.opts().json === true, output, styles };
      await presentCliCommand(async (view: typeof options) => {
        try {
          await run(view);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'command failed';
          const partial =
            error instanceof CodexSetupError
              ? error.partialInstall
              : error instanceof AgentSystemLifecycleError
                ? error.progress
                : undefined;
          const code =
            error instanceof CodexSetupError || error instanceof AgentSystemLifecycleError
              ? error.code
              : undefined;
          if (view.json)
            writeCliJson(view.output, { status: 'blocked', code, message, ...partial });
          else if (partial)
            writeCliSummary(
              view.output,
              partial.outcomes.map((item) => ({
                label: item.component,
                style: 'field',
                value: item.message,
              })),
              styles,
            );
          writeCliError(view.output, message, view);
          process.exitCode = 1;
        }
      })(options);
    });
  }

  action(
    root.command('doctor').alias('status').description('inspect workspace readiness.'),
    async (view) => {
      const result = await withCodexSetupSignal((signal) => inspectCodexSetup(pluginData, signal));
      const intakeBlocked =
        result.intake.status === 'blocked' && result.intake.code !== 'intake-policy-disabled';
      const status =
        result.findings.some((f) => f.status === 'blocked') ||
        intakeBlocked ||
        result.automations.status === 'blocked'
          ? 'blocked'
          : result.findings.some((f) => f.status === 'drift') ||
              result.automations.status !== 'aligned'
            ? 'drift'
            : 'healthy';
      if (view.json) writeCliJson(view.output, { ...result, status });
      else {
        const items = orderDoctorFindings(result.findings).map((item) =>
          lifecycleDetails(item, result.agentId),
        );
        if (intakeBlocked)
          items.unshift({
            component: 'issue-intake',
            status: 'blocked',
            message: [result.intake.code, result.intake.remediation].filter(Boolean).join(' '),
          });
        if (result.automations.status !== 'aligned')
          items.push({
            component: 'automations',
            status: result.automations.status === 'blocked' ? 'blocked' : 'drift',
            message: 'run Agent System Install in Codex to reconcile schedules.',
          });
        const lines = lifecycleTableLines(items);
        for (const finding of result.automations.findings)
          lines.push({
            attention: false,
            component: 'automation',
            label: finding.code,
            quiet: false,
            style: 'field',
            value: finding.automationName,
          });
        writeCliLifecycleTable(view.output, lines, result.workspaceDir, styles);
      }
      if (status !== 'healthy') process.exitCode = 1;
    },
  );
  const install = root
    .command('install')
    .description('apply workspace setup, or install only the shell launcher.')
    .option('--yes', 'accept installation without prompting.')
    .option('--non-interactive', 'run without interactive prompts.')
    .option('--skip-setup', 'skip all setup steps.')
    .option('--skip-setup-host', 'skip host setup steps.')
    .option('--skip-setup-agent', 'skip agent setup steps.')
    .option('--launcher', 'install only the shell launcher in a user-owned PATH directory.')
    .option('--destination <directory>', 'choose the directory for --launcher.');
  action(install, async (view) => {
    const opts = install.opts<{
      launcher?: boolean;
      destination?: string;
      yes?: boolean;
      nonInteractive?: boolean;
      skipSetup?: boolean;
      skipSetupHost?: boolean;
      skipSetupAgent?: boolean;
    }>();
    if (opts.launcher) {
      const path = await installCodexLauncher(
        fileURLToPath(new URL('./agent-system.cjs', import.meta.url)),
        opts.destination,
      );
      if (view.json) writeCliJson(view.output, { path });
      else
        writeCliSummary(view.output, [{ label: 'launcher', style: 'target', value: path }], styles);
      return;
    }
    if (opts.destination) throw new Error('--destination requires --launcher.');
    const result = await withCodexSetupSignal((signal) =>
      installCodexSetup(
        pluginData,
        signal,
        {},
        {
          ...opts,
          confirm: ({ workspaceDir, manifest }) =>
            confirmSetupInstall({
              ...view,
              styles,
              ...opts,
              runtime: 'codex',
              workspaceDir,
              setup: manifest.manifest.setup,
              setupHost: manifest.manifest.setupHost,
            }),
        },
      ),
    );
    if (view.json) writeCliJson(view.output, result);
    else {
      writeCliLifecycleTable(
        view.output,
        lifecycleTableLines(result.outcomes.map((item) => lifecycleDetails(item, result.agentId))),
        result.workspaceDir,
        styles,
      );
      writeCliDiagnosticNotices(view, [
        {
          severity: 'notice',
          message:
            'run agent-system doctor for fresh automation status. apply pending schedule changes in Codex.',
        },
      ]);
    }
    writeCliDiagnosticNotices(
      view,
      result.warnings
        .filter(
          (warning) =>
            !['setup-skipped', 'setup-host-skipped', 'setup-agent-skipped'].includes(warning.code),
        )
        .map((warning) => ({ severity: 'warning', message: warning.message })),
    );
  });

  const binding = root.command('binding').description('choose or inspect the bound workspace.');
  for (const [name, description] of Object.entries({
    inspect: 'show the current binding.',
    preview: 'check a workspace before binding.',
    bind: 'save the selected workspace.',
    unbind: 'remove the workspace binding.',
  })) {
    const command = binding.command(name).description(description);
    if (name === 'bind' || name === 'preview')
      command.requiredOption('--workspace <directory>', 'select the workspace.');
    if (name === 'bind' || name === 'unbind')
      command.option('--confirm', 'confirm the binding change.');
    if (name === 'bind') command.option('--allow-inactive', 'allow an inactive workspace binding.');
    action(command, async (view) => {
      const opts = command.opts();
      const result = await codexBindingCommand(name, {
        pluginData: name === 'preview' ? undefined : pluginData,
        workspace: opts.workspace,
        confirm: !!opts.confirm,
        allowInactive: !!opts.allowInactive,
      });
      if (view.json) writeCliJson(view.output, result);
      else {
        const preview = 'preview' in result ? result.preview : result;
        const detail =
          'workspaceDir' in preview ? preview.workspaceDir : 'path' in result ? result.path : '';
        const message =
          'message' in preview ? preview.message : 'message' in result ? result.message : '';
        writeCliSummary(
          view.output,
          [
            {
              label: result.status,
              style: 'target',
              value: [detail, message].filter(Boolean).join(' '),
            },
          ],
          styles,
        );
        if (result.status === 'confirmation-required')
          writeCliDiagnosticNotices(view, [
            {
              severity: 'warning',
              message:
                'fix the manifest or add --allow-inactive to bind this workspace explicitly.',
            },
          ]);
        if ('manifest' in preview)
          writeCliSummary(
            view.output,
            [
              {
                label: 'manifest',
                style: 'field',
                value: [preview.manifest.status, preview.manifest.agentId]
                  .filter(Boolean)
                  .join(' '),
              },
            ],
            styles,
          );
      }
      if (
        ['invalid', 'invalid-workspace', 'confirmation-required', 'rejected'].includes(
          result.status,
        )
      )
        process.exitCode = 1;
    });
  }
  const op = root
    .command('credentials')
    .description('manage workspace credentials.')
    .command('set')
    .description('enroll a credential.')
    .command('op')
    .description('enroll the bound 1Password service account.')
    .addOption(
      new Option(
        '--from-env [name]',
        'read OP_SERVICE_ACCOUNT_TOKEN or the named environment variable.',
      )
        .conflicts('stdin')
        .argParser((value) => {
          if (!/^[a-z_][a-z0-9_]*$/iu.test(value))
            throw new InvalidArgumentError('expected an environment variable name.');
          return value;
        }),
    )
    .option('--stdin', 'read the token from standard input.');
  action(op, async (view) => {
    const { fromEnv, stdin } = op.opts();
    const result = await enrollCodexOp(
      pluginData,
      stdin ? 'stdin' : fromEnv ? 'environment' : 'prompt',
      typeof fromEnv === 'string' ? fromEnv : undefined,
    );
    if (view.json) writeCliJson(view.output, result);
    if (result.status === 'blocked') {
      writeCliError(view.output, result.message, view);
      process.exitCode = 1;
    } else if (!view.json)
      writeCliSummary(
        view.output,
        [
          {
            label: result.status,
            style: 'status',
            value: 'message' in result ? result.message : result.code,
          },
        ],
        styles,
      );
  });
  await root.parseAsync(args.length ? args : ['--help'], { from: 'user' });
}
