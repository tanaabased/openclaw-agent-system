import type { Option } from 'commander';

interface CommandDefinition<C> {
  command(spec: string): C;
  alias(name: string): C;
  description(description: string): C;
  option(flags: string, description: string): C;
  addOption(option: Option): C;
  createOption(flags: string, description: string): Option;
}

const debugDescription = 'show command diagnostics on stderr.';
const jsonDescription = 'write one structured json result.';

export function outputOptions<C extends CommandDefinition<C>>(command: C) {
  return command.option('--json', jsonDescription).option('--debug', debugDescription);
}

export function doctorCommand<C extends CommandDefinition<C>>(root: C) {
  return outputOptions(
    root.command('doctor').alias('status').description('inspect workspace readiness.'),
  );
}

export function installCommand<C extends CommandDefinition<C>>(
  root: C,
  consentDescription = 'accept installation without prompting.',
) {
  return outputOptions(
    root
      .command('install')
      .description('apply workspace setup and reconcile configured lifecycle state.')
      .option('--yes', consentDescription)
      .option('--non-interactive', 'run without interactive prompts.')
      .option('--skip-setup', 'skip all setup checks and applies with a warning.')
      .option('--skip-setup-host', 'skip host setup checks and applies with a warning.')
      .option('--skip-setup-agent', 'skip agent setup checks and applies with a warning.'),
  );
}

export function credentialSetCommand<C extends CommandDefinition<C>>(
  root: C,
  environmentOption?: Option,
) {
  const command = root
    .command('set <credential>')
    .description('validate and store a workspace credential (op).');
  return outputOptions(command)
    .addOption(
      environmentOption ??
        command.createOption(
          '--from-env',
          'read OP_SERVICE_ACCOUNT_TOKEN from the process environment.',
        ),
    )
    .option('--stdin', 'read the credential from standard input.');
}

export function credentialSource(credential: string, environment: boolean, stdin: boolean) {
  if (credential !== 'op') throw new Error(`credentials: unsupported credential ${credential}`);
  if (environment && stdin)
    throw new Error('credentials: --from-env and --stdin cannot be used together');
  return environment ? 'environment' : stdin ? 'stdin' : 'prompt';
}
