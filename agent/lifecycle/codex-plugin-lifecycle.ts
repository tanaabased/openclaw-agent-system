import { satisfies, valid, validRange } from 'semver';

import cliOutputComplete from '../../api/cli-output-complete.ts';
import {
  assertPrivateStateLocksHeld,
  privateStateLockSignal,
} from '../../core/private-state-lock-context.ts';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import codexPluginApplies from './codex-plugin-applicability.ts';
import {
  AgentSystemLifecycleError,
  type AgentSystemLifecycleContribution,
  type AgentSystemLifecycleContext,
  type AgentSystemLifecycleExecutionContext,
  type AgentSystemLifecycleFinding,
} from '../../core/lifecycle-registry.ts';

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  termination?: 'exit' | 'signal' | 'timeout' | 'no-output-timeout';
  signal?: string | null;
  killed?: boolean;
  stdoutTruncatedBytes?: number;
  stderrTruncatedBytes?: number;
}
interface PluginRecord {
  id: string;
  version?: string;
  origin?: string;
  rootDir?: string;
  enabled: boolean;
  status?: string;
}
interface PluginInspection {
  plugin: PluginRecord;
  install?: { source?: string; version?: string; sourcePath?: string; artifactKind?: string };
  compatibility?: Array<{ severity: string; code: string }>;
}
type Finding = Omit<AgentSystemLifecycleFinding, 'component'>;

export interface CodexPluginLifecycleDependencies {
  readConfig(): OpenClawConfig | Promise<OpenClawConfig>;
  readMinimumHostVersion(): Promise<unknown>;
  readPluginPackage(rootDir: string): Promise<{
    name?: string;
    version?: string;
    openclaw?: { compat?: { pluginApi?: string }; install?: { minHostVersion?: string } };
  }>;
  runOpenClawCommand(args: string[], cwd: string, signal?: AbortSignal): Promise<CommandResult>;
  withLock<T>(run: () => Promise<T>): Promise<T>;
}

function executionContext(
  context: AgentSystemLifecycleContext,
): AgentSystemLifecycleExecutionContext | undefined {
  return 'runtime' in context && context.runtime === 'openclaw'
    ? (context as AgentSystemLifecycleExecutionContext)
    : undefined;
}

function safeVersion(value: unknown): string {
  return typeof value === 'string' && value.length <= 100 && valid(value) === value
    ? value
    : 'unknown';
}

// upstream output can include credentials, paths, and arbitrary plugin prose; report only bounded facts.
function commandFailure(
  operation: string,
  result?: CommandResult,
  spec?: string,
): AgentSystemLifecycleError {
  const code = result && Number.isSafeInteger(result.code) ? result.code : 'unknown';
  const output = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`.slice(-65_536);
  const category =
    spec && /\bETARGET\b|no matching version found/i.test(output)
      ? 'version-unavailable'
      : /timed?\s*out|timeout/i.test(output)
        ? 'timeout'
        : /EACCES|EPERM|permission denied/i.test(output)
          ? 'permission'
          : /ENOTFOUND|ECONN|network|fetch failed/i.test(output)
            ? 'transport'
            : /install.?policy|capabilit|denied|blocked/i.test(output)
              ? 'policy'
              : 'unknown';
  return new AgentSystemLifecycleError(
    'codex-plugin',
    `codex-plugin-${operation}-failed`,
    `Codex prerequisite ${operation}${spec ? ` for ${spec}` : ''} failed (exit=${code}; category=${category}). Inspect OpenClaw plugin diagnostics, then rerun install; upstream output was withheld.`,
  );
}

function finding(
  code: string,
  message: string,
  remediation: string,
  status: Finding['status'] = 'blocked',
): Finding {
  return { code: `codex-plugin-${code}`, message, remediation, status };
}

/** one shared openclaw prerequisite, independently inspected and reconciled only by install. */
export default function createCodexPluginLifecycleContribution(
  dependencies: CodexPluginLifecycleDependencies,
): AgentSystemLifecycleContribution {
  async function command(
    context: AgentSystemLifecycleExecutionContext,
    operation: string,
    args: string[],
    spec?: string,
  ): Promise<CommandResult> {
    context.signal?.throwIfAborted();
    await context.assertCurrent?.();
    let result: CommandResult;
    try {
      result = await dependencies.runOpenClawCommand(
        args,
        context.workspaceDir,
        privateStateLockSignal(context.signal),
      );
    } catch {
      context.signal?.throwIfAborted();
      throw commandFailure(operation, undefined, spec);
    }
    context.signal?.throwIfAborted();
    await context.assertCurrent?.();
    assertPrivateStateLocksHeld();
    if (result.code !== 0 || !cliOutputComplete(result))
      throw commandFailure(operation, result, spec);
    return result;
  }

  async function inspect(
    context: AgentSystemLifecycleExecutionContext,
  ): Promise<{ spec: string; finding: Finding }> {
    const hostOutput = (await command(context, 'host-inspection', ['--version'])).stdout.trim();
    const hostVersion = safeVersion(
      hostOutput.match(
        /(?:^|\s)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/,
      )?.[1],
    );
    const minimumHostVersion = safeVersion(await dependencies.readMinimumHostVersion());
    if (minimumHostVersion === 'unknown')
      throw new AgentSystemLifecycleError(
        'codex-plugin',
        'codex-plugin-declaration-invalid',
        'Agent System package metadata has no valid minimum Gateway version. Reinstall a valid Agent System package.',
      );
    const spec = `@openclaw/codex@${hostVersion}`;
    if (hostVersion === 'unknown' || !satisfies(hostVersion, `>=${minimumHostVersion}`)) {
      return {
        spec,
        finding: finding(
          'host-incompatible',
          `Expected host >=${minimumHostVersion}; actual host ${hostVersion}.`,
          `Upgrade OpenClaw to >=${minimumHostVersion} before installing or enabling Codex.`,
        ),
      };
    }
    const expected = `Expected ${spec}; host >=${minimumHostVersion}; actual host ${hostVersion}`;
    let plugins: PluginRecord[];
    try {
      const inventory = JSON.parse(
        (await command(context, 'inspection', ['plugins', 'list', '--json'])).stdout,
      ) as { plugins?: PluginRecord[] };
      if (!Array.isArray(inventory.plugins)) throw new Error('invalid inventory');
      plugins = inventory.plugins.filter((plugin) => plugin.id === 'codex');
    } catch (error) {
      if (error instanceof AgentSystemLifecycleError) throw error;
      throw commandFailure('inspection');
    }
    if (plugins.length === 0)
      return {
        spec,
        finding: finding(
          'missing',
          `${expected}; actual plugin missing.`,
          'Run openclaw agent-system install to provision the shared prerequisite.',
          'drift',
        ),
      };
    if (plugins.length !== 1)
      return {
        spec,
        finding: finding(
          'conflict',
          `${expected}; multiple Codex installations were discovered.`,
          'Resolve duplicate shared Codex installations explicitly, then rerun install.',
        ),
      };
    let report: PluginInspection;
    try {
      report = JSON.parse(
        (await command(context, 'inspection', ['plugins', 'inspect', 'codex', '--json'])).stdout,
      ) as PluginInspection;
    } catch (error) {
      if (error instanceof AgentSystemLifecycleError) throw error;
      throw commandFailure('inspection');
    }
    const plugin = report.plugin;
    if (!plugin || plugin.id !== 'codex' || typeof plugin.enabled !== 'boolean')
      throw commandFailure('inspection');
    const actual = safeVersion(plugin.version);
    const versions = `${expected}; actual plugin ${actual}`;
    if (
      actual !== hostVersion ||
      plugin.origin !== 'global' ||
      !plugin.rootDir ||
      !report.install ||
      report.install.source !== 'npm' ||
      report.install.sourcePath !== undefined ||
      report.install.artifactKind !== undefined ||
      safeVersion(report.install.version) !== actual
    ) {
      return {
        spec,
        finding: finding(
          'conflict',
          `${versions}; shared installation does not match the required version or managed source.`,
          `Review openclaw plugins inspect codex --json and explicitly reconcile the shared installation to ${spec}; agent installation will not replace it.`,
        ),
      };
    }
    let metadata: Awaited<ReturnType<CodexPluginLifecycleDependencies['readPluginPackage']>>;
    try {
      metadata = await dependencies.readPluginPackage(plugin.rootDir);
    } catch {
      throw commandFailure('inspection');
    }
    if (metadata.name !== '@openclaw/codex' || metadata.version !== actual) {
      return {
        spec,
        finding: finding(
          'conflict',
          `${versions}; installed package identity disagrees with OpenClaw discovery.`,
          'Repair the shared Codex package identity explicitly, then rerun install.',
        ),
      };
    }
    const ranges = [
      metadata.openclaw?.compat?.pluginApi,
      metadata.openclaw?.install?.minHostVersion,
    ].filter((value) => value !== undefined);
    if (
      !metadata.openclaw?.compat?.pluginApi ||
      ranges.some(
        (range) =>
          typeof range !== 'string' || !validRange(range) || !satisfies(hostVersion, range),
      ) ||
      report.compatibility?.some(({ severity }) => severity === 'error') ||
      plugin.status === 'error'
    ) {
      return {
        spec,
        finding: finding(
          'incompatible',
          `${versions}; installed plugin compatibility or discovery is blocked.`,
          'Inspect openclaw plugins inspect codex --json and resolve the reported host/plugin incompatibility before enabling it.',
        ),
      };
    }
    return {
      spec,
      finding: plugin.enabled
        ? finding('ready', `${versions}; enabled shared prerequisite.`, '', 'healthy')
        : finding(
            'disabled',
            `${versions}; shared plugin disabled.`,
            'Run openclaw agent-system install to enable the matching shared prerequisite.',
            'drift',
          ),
    };
  }

  return {
    id: 'codex-plugin',
    isConfigured: () => true,
    async inspect(input) {
      const context = executionContext(input);
      if (!context) return [];
      try {
        if (!(await codexPluginApplies(context.manifest, dependencies.readConfig))) return [];
        return [(await inspect(context)).finding];
      } catch (error) {
        context.signal?.throwIfAborted();
        return [
          finding(
            error instanceof AgentSystemLifecycleError
              ? error.code.replace(/^codex-plugin-/, '')
              : 'inspection-failed',
            error instanceof AgentSystemLifecycleError
              ? error.message
              : 'Codex prerequisite inspection failed; upstream details were withheld.',
            'Restore OpenClaw plugin inspection, then rerun Doctor.',
          ),
        ];
      }
    },
    async reconcile(input) {
      const context = executionContext(input);
      if (!context) return { outcomes: [] };
      if (!(await codexPluginApplies(context.manifest, dependencies.readConfig)))
        return { outcomes: [] };
      const preflight = await inspect(context);
      if (preflight.finding.status === 'blocked') {
        throw new AgentSystemLifecycleError(
          'codex-plugin',
          preflight.finding.code,
          `${preflight.finding.message} ${preflight.finding.remediation}`,
        );
      }
      // serialize agent system installs per profile; never write a parallel plugin ledger.
      return dependencies.withLock(async () => {
        const current = await inspect(context);
        const { spec, finding: state } = current;
        if (state.status === 'blocked')
          throw new AgentSystemLifecycleError(
            'codex-plugin',
            state.code,
            `${state.message} ${state.remediation}`,
          );
        if (state.code === 'codex-plugin-ready')
          return {
            outcomes: [
              {
                code: 'codex-plugin-unchanged',
                message: `${spec} shared prerequisite`,
                status: 'unchanged' as const,
              },
            ],
          };
        if (state.code === 'codex-plugin-missing') {
          // trusted official npm source needs no force flag; an existing install remains protected.
          await command(
            context,
            'install',
            ['plugins', 'install', `npm:${spec}`, '--pin', '--accept-capabilities'],
            spec,
          );
        } else {
          await command(context, 'enable', ['plugins', 'enable', 'codex', '--accept-capabilities']);
        }
        let verified = await inspect(context);
        if (
          state.code === 'codex-plugin-missing' &&
          verified.finding.code === 'codex-plugin-disabled'
        ) {
          await command(context, 'enable', ['plugins', 'enable', 'codex', '--accept-capabilities']);
          verified = await inspect(context);
        }
        if (verified.finding.code !== 'codex-plugin-ready')
          throw new AgentSystemLifecycleError(
            'codex-plugin',
            'codex-plugin-verification-failed',
            `${verified.finding.message} ${verified.finding.remediation}`,
          );
        return {
          outcomes: [
            {
              code:
                state.code === 'codex-plugin-missing'
                  ? 'codex-plugin-installed'
                  : 'codex-plugin-enabled',
              message: `${spec} shared prerequisite`,
              status:
                state.code === 'codex-plugin-missing' ? ('created' as const) : ('updated' as const),
            },
          ],
        };
      });
    },
  };
}
