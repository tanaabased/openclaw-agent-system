import { builtinCommand } from '../agent/lifecycle/codex-command-tools.ts';
import runCodexBuiltin from './codex-builtin-command.ts';
import AgentSystemToolError from '../api/error.ts';
import readToolCommandStdin from '../api/read-command-stdin.ts';
import runCodexDeclaredTool from '../tools/declared/codex.ts';
import { doctorStatus } from '../core/lifecycle-presentation.ts';
import { fileURLToPath } from 'node:url';
import { presentCredential } from './credential-output.ts';
import { presentDoctor, presentInstall, presentInstallFailure } from './lifecycle-output.ts';
import {
  doctorCommand,
  installCommand,
  credentialSetCommand,
  credentialSource,
  outputOptions,
} from './operator-contract.ts';
import { withCliDebug, debugDefault } from '../core/cli-debug.ts';
import { Command, CommanderError, Help, InvalidArgumentError, Option } from 'commander';
import metadata from '../package.json' with { type: 'json' };
import { codexBindingCommand } from '../agent/identity/codex-binding-command.ts';
import { inspectCodexWorkspaceBinding } from '../agent/identity/codex-workspace-binding.ts';
import {
  CodexSetupError,
  inspectCodexSetup,
  installCodexSetup,
  withCodexSetupSignal,
} from '../agent/lifecycle/codex-setup.ts';
import enrollCodexOp from '../credentials/codex-op-enrollment.ts';
import { AgentSystemLifecycleError } from '../core/lifecycle-registry.ts';
import confirmSetupInstall from './setup-consent.ts';
import presentCliCommand from './presentation.ts';
import {
  type CliDiagnosticOptions,
  createCliStyles,
  defaultCliOutput,
  writeCliDiagnosticNotices,
  writeCliError,
  writeCliJson,
  writeCliSummary,
} from './output.ts';

export default async function runCodexOperator(pluginData: string, args: string[]) {
  const styles = createCliStyles();
  const output = defaultCliOutput;
  const root: Command = outputOptions(new Command('agent-system'))
    .description("manage the selected Codex profile's Agent System workspace.")
    .usage('[command] [options]')
    .addHelpCommand(false)
    .version(metadata.version, '-V, --version')
    .configureHelp({
      formatHelp(command, helper) {
        if (command !== root) return Help.prototype.formatHelp.call(this, command, helper);
        const commands = root.commands
          .flatMap((child) => (child.commands.length ? child.commands : [child]))
          .map((leaf) => ({
            name: [
              ...(leaf.parent !== root ? [leaf.parent!.name()] : []),
              leaf.name(),
              ...(leaf === op ? ['op'] : []),
            ].join(' '),
            description: leaf.description(),
          }))
          .sort((left, right) => left.name.localeCompare(right.name, 'en'));
        const options = helper.visibleOptions(root);
        const width = Math.max(
          ...commands.map(({ name }) => name.length),
          ...options.map((option) => helper.optionTerm(option).length),
        );
        const row = (term: string, description: string) =>
          helper.formatItem(term, width, description, helper);

        return [
          `${styles.action('usage:')} ${styles.field('[AGENT_SYSTEM_DEBUG=1]')} ${styles.bold(root.name())} ${styles.field(root.usage())}`,
          '',
          root.description(),
          '',
          styles.action('commands:'),
          ...commands.map(({ name, description }) => row(styles.bold(name), description)),
          '',
          styles.action('global options:'),
          ...options.map((option) =>
            row(
              helper.optionTerm(option),
              helper.styleOptionDescription(helper.optionDescription(option)),
            ),
          ),
          '',
        ].join('\n');
      },
      commandUsage(command) {
        const usage = Help.prototype.commandUsage.call(this, command);
        if (command === op) return usage.replace('<credential>', 'op');
        return command.name() === 'doctor' ? usage.replace('doctor|status', 'doctor') : usage;
      },
      visibleOptions(command) {
        const local = Help.prototype.visibleOptions.call(this, command);
        return [
          ...local,
          ...root.options.filter(
            (option) =>
              command !== root &&
              option.long !== '--version' &&
              !local.some((item) => item.long === option.long),
          ),
        ];
      },
      styleTitle: (title) => styles.action(title.toLowerCase()),
      styleCommandText: styles.bold,
      styleUsage: (str) =>
        str.replace(/^[^ [<]+(?: [^ [<]+)*|\[[^\]]+\]/gu, (value) =>
          value.startsWith('[') ? styles.field(value) : styles.bold(value),
        ),
      optionDescription(option) {
        const description = Help.prototype.optionDescription.call(this, option);
        return option.long === '--debug'
          ? description + ` [default: ${debugDefault(process.env) ? 'on' : 'off'}]`
          : description;
      },
      styleOptionDescription: (str) =>
        str.replace(/\[default: [^\]]+\]/gu, (value) => styles.field(value)),
    })
    .addHelpText('afterAll', ({ command }) =>
      [
        '',
        styles.action('environment variables:'),
        '  AGENT_SYSTEM_DEBUG  same as --debug. set to 0 to suppress RUNNER_DEBUG.',
        '  RUNNER_DEBUG        enable debug when AGENT_SYSTEM_DEBUG is unset.',
        '  NO_COLOR            disable color, even when FORCE_COLOR is set.',
        '  FORCE_COLOR         override terminal color detection; use 0 to disable.',
        ...(command === root || command.name() === 'install'
          ? ['  CI, NONINTERACTIVE  run install without interactive prompts when enabled.']
          : []),
        ...(command === root || command.name() === 'set'
          ? ['  OP_SERVICE_ACCOUNT_TOKEN  default token source with --from-env.']
          : []),
      ].join('\n'),
    )
    .showHelpAfterError()
    .allowExcessArguments(false);

  // every action shares one diagnostic boundary, including partial installation failures.
  function action(command: Command, run: (options: CliDiagnosticOptions) => Promise<void>) {
    command.action(async () => {
      const flags = command.optsWithGlobals();
      const options = {
        json: flags.json === true,
        output,
        styles,
        terminalColumns: process.stdout.columns,
      };
      await withCliDebug(
        command.name(),
        flags.debug === true,
        process.env,
        () =>
          presentCliCommand(async (view: typeof options) => {
            try {
              await run(view);
            } catch (error) {
              const message = error instanceof Error ? error.message : 'command failed';
              const code =
                error instanceof CodexSetupError ||
                error instanceof AgentSystemLifecycleError ||
                error instanceof AgentSystemToolError
                  ? error.code
                  : undefined;
              if (view.json) writeCliJson(view.output, { status: 'blocked', code, message });
              writeCliError(view.output, message, view);
              process.exitCode = 1;
            }
          })(options),
        fileURLToPath(import.meta.url),
      );
    });
  }

  const tool = root
    .command('tool <id> [args...]')
    .usage('[options] <id> [-- <args...>]')
    .addOption(new Option('--contextual-shim').hideHelp())
    .description('run a configured tool or workspace-declared CLI. pass its arguments after --.');
  action(tool, async (view) => {
    const [id, ...argv] = tool.args;
    const contextual = !!tool.opts().contextualShim;
    const result = await withCodexSetupSignal(async (signal) => {
      if (id && builtinCommand(id))
        return runCodexBuiltin(pluginData, id, argv, contextual, process.stdin, signal);
      if (contextual)
        throw new AgentSystemToolError(
          'invalid_arguments',
          'only registered contextual commands support host handoff.',
        );
      return runCodexDeclaredTool(
        pluginData,
        { id: id!, argv, stdin: await readToolCommandStdin(process.stdin) },
        signal,
      );
    });
    if (view.json) writeCliJson(view.output, result);
    else {
      view.output.writeStdout(result.stdout);
      view.output.writeStderr(result.stderr);
    }
    process.exitCode = result.exitCode ?? 1;
  });

  const acknowledgeFeedback = root
    .command('acknowledge-feedback <source>')
    .description('acknowledge one confirmed mismatched feedback send by GitHub permalink.');
  action(acknowledgeFeedback, async (view) => {
    if (process.env.CODEX_THREAD_ID)
      throw new AgentSystemToolError('approval_denied', 'run this command from your terminal.');
    const { default: acknowledge } =
      await import('../agent/tasks/feedback/codex-feedback-acknowledgment.ts');
    const result = await withCodexSetupSignal((signal) =>
      acknowledge(pluginData, acknowledgeFeedback.args[0]!, { signal }),
    );
    if (view.json) writeCliJson(view.output, result);
    else
      writeCliSummary(
        view.output,
        [
          { label: 'feedback', style: 'target', value: result.source },
          {
            label: 'outcome',
            style: 'status',
            value: result.repeated ? 'mismatch already acknowledged' : 'mismatch acknowledged',
          },
        ],
        view.styles,
      );
  });

  action(doctorCommand(root), async (view) => {
    const result = await withCodexSetupSignal((signal) =>
      inspectCodexSetup(pluginData, signal, {}, 'operator-cli'),
    );
    const intakeBlocked =
      result.intake.status === 'blocked' && result.intake.code !== 'intake-policy-disabled';
    const findings = [...result.findings];
    if (intakeBlocked)
      findings.push({
        component: 'issue-intake',
        status: 'blocked',
        code: result.intake.code ?? 'intake-blocked',
        message: result.intake.code ?? 'issue intake blocked',
        remediation: result.intake.remediation,
      });
    for (const finding of result.automations.findings) {
      const healthy =
        finding.code === 'automation-healthy' || finding.code === 'automation-retired';
      const disabled =
        finding.code === 'automation-disabled' || finding.code === 'automation-disabled-retained';
      findings.push({
        ...finding,
        component: 'automations',
        stepId: finding.id,
        status: healthy ? 'healthy' : disabled ? 'skipped' : 'warning',
        message: healthy
          ? `Automation ${finding.id}: healthy`
          : disabled
            ? `Automation ${finding.id} is disabled`
            : finding.code,
      });
    }
    if (result.automations.sidebarPlacement)
      findings.push({
        component: 'automation-sidebar',
        status: 'warning',
        code: result.automations.sidebarPlacement.code,
        message:
          'sidebar placement was not checked; run Agent System Doctor in Codex to verify it.',
      });
    if (result.automations.status !== 'aligned')
      findings.push({
        component: 'automations',
        status: result.automations.status === 'blocked' ? 'blocked' : 'drift',
        code: result.automations.status,
        message: 'run Agent System Install in Codex to reconcile schedules.',
      });
    const status = doctorStatus(findings);
    presentDoctor(view, { ...result, status }, findings, result.agentId);
    if (status !== 'healthy') process.exitCode = 1;
  });
  const install = installCommand(root);
  action(install, async (view) => {
    const opts = install.opts();
    let agentId: string | undefined;
    let workspace: string | undefined;
    try {
      const result = await withCodexSetupSignal((signal) =>
        installCodexSetup(
          pluginData,
          signal,
          {},
          {
            ...opts,
            confirm: ({ workspaceDir, manifest }) => {
              agentId = manifest.manifest.agent.id;
              workspace = workspaceDir;
              return confirmSetupInstall({
                ...view,
                styles,
                ...opts,
                runtime: 'codex',
                workspaceDir,
                setup: manifest.manifest.setup,
                setupHost: manifest.manifest.setupHost,
              });
            },
          },
        ),
      );
      presentInstall({ ...view, ...opts }, result, result.agentId);
      if (!view.json)
        writeCliDiagnosticNotices(view, [
          {
            severity: 'notice',
            message:
              'run agent-system doctor for fresh automation status. apply pending schedule changes in Codex.',
          },
        ]);
    } catch (error) {
      const lifecycle = error instanceof AgentSystemLifecycleError ? error : undefined;
      const setup = error instanceof CodexSetupError ? error : undefined;
      if (!workspace || setup?.code === 'setup-declined') throw error;
      const message = error instanceof Error ? error.message : 'Installation failed.';
      const code = lifecycle?.code ?? setup?.code ?? 'install-failed';
      presentInstallFailure(
        { ...view, ...opts },
        {
          agentId,
          workspaceDir: workspace,
          blocked: {
            component:
              lifecycle?.component ?? setup?.partialInstall?.findings[0]?.component ?? 'install',
            stepId: lifecycle?.stepId,
            code,
            message,
          },
          progress: lifecycle?.progress ?? setup?.partialInstall,
          diagnosticMessage: message,
          extra: {
            code,
            message,
            ...(setup?.partialInstall ? { findings: setup.partialInstall.findings } : {}),
          },
        },
      );
      process.exitCode = 1;
    }
  });

  const binding = root
    .command('binding')
    .description('choose or inspect the bound workspace.')
    .addHelpCommand(false);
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
    if (name === 'bind')
      command
        .option('--destination <directory>', 'choose a user-owned launcher directory.')
        .option('--allow-inactive', 'allow an inactive workspace binding.');
    action(command, async (view) => {
      const opts = command.opts();
      const result = await codexBindingCommand(name, {
        pluginData: name === 'preview' ? undefined : pluginData,
        workspace: opts.workspace,
        confirm: !!opts.confirm,
        allowInactive: !!opts.allowInactive,
        launcher: name === 'bind',
        destination: opts.destination,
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
        if ('launcher' in result && result.launcher) {
          const launcher = result.launcher;
          if (launcher.status === 'healthy')
            writeCliSummary(
              view.output,
              [{ label: 'launcher', style: 'target', value: launcher.message }],
              styles,
            );
          else
            writeCliDiagnosticNotices(view, [
              {
                severity: 'warning',
                code: launcher.code,
                message: launcher.message,
                remediation: [launcher.remediation ?? 'rerun Binding.'],
              },
            ]);
        }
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
  const op = credentialSetCommand(
    root.command('credentials').description('manage workspace credentials.').addHelpCommand(false),
    new Option(
      '--from-env [name]',
      'read OP_SERVICE_ACCOUNT_TOKEN or the named environment variable.',
    ).argParser((value) => {
      if (!/^[a-z_][a-z0-9_]*$/iu.test(value))
        throw new InvalidArgumentError('expected an environment variable name.');
      return value;
    }),
  );
  action(op, async (view) => {
    const { fromEnv, stdin } = op.opts();
    const source = credentialSource(op.args[0]!, !!fromEnv, !!stdin);
    const result = await enrollCodexOp(
      pluginData,
      source,
      typeof fromEnv === 'string' ? fromEnv : undefined,
    );
    if (result.status === 'blocked') {
      if (view.json) writeCliJson(view.output, result);
      writeCliError(view.output, result.message, view);
      process.exitCode = 1;
    } else
      presentCredential(
        view,
        result,
        { style: 'status', value: 'message' in result ? result.message : result.code },
        source,
      );
  });
  // install after creating subcommands so only root help waits for binding inspection.
  root.exitOverride((error) => {
    if (error.code === 'commander.helpDisplayed') throw error;
    process.exit(error.exitCode);
  });
  try {
    await root.parseAsync(args.length ? args : ['--help'], { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError) || error.code !== 'commander.helpDisplayed') throw error;
    const binding = await inspectCodexWorkspaceBinding(pluginData).catch(() => undefined);
    const heading = `\n${styles.action('binding:')}\n`;
    if (binding?.status === 'unbound') {
      output.writeStdout(`${heading}  unbound`);
    } else if (
      binding?.status === 'bound' &&
      binding.preview.status === 'ready' &&
      binding.preview.manifest.status === 'loaded'
    ) {
      output.writeStdout(
        `${heading}  agent: ${binding.preview.manifest.manifest.agent.id}\n` +
          `  workspace: ${binding.preview.workspaceDir}`,
      );
    } else {
      output.writeStdout(`${heading}  unreadable binding or workspace manifest`);
    }
  }
}
