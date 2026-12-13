import type { CommandStreams } from '../../agent/command-stream.ts';
import { constants } from 'node:os';
import { delimiter, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  codexBindingSnapshot,
  sameBindingSnapshot,
  resolveCodexSelectedEnvironment,
  type CodexSetupDependencies,
} from '../../agent/lifecycle/codex-setup.ts';
import runCodexSetupProcess from '../../agent/codex-process-runner.ts';
import { commandTerminationGraceMs } from '../../api/cli-budget.ts';
import { baselineEnvironment } from '../../api/cli-execution.ts';
import { excludedToolExecutableDirectories } from '../../api/executable-requirements.ts';
import AgentSystemToolError from '../../api/error.ts';
import { codexShimDirectory } from '../../paths/codex-declared-shims.ts';
import runDeclaredTool, { type DeclaredInvocation } from './run.ts';

export default async function runCodexDeclaredTool(
  pluginData: string,
  input: DeclaredInvocation,
  signal?: AbortSignal,
  dependencies: CodexSetupDependencies = {},
  streams?: Partial<CommandStreams> & { inheritStdio?: boolean },
) {
  const selected = await codexBindingSnapshot(pluginData, dependencies.inspectBinding);
  const manifest = selected.manifest.manifest;
  const base = dependencies.baseEnvironment ?? process.env;
  const cwd = process.cwd();
  const hostPath = (base.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter);
  async function assertCurrent() {
    if (
      !sameBindingSnapshot(
        selected,
        await codexBindingSnapshot(pluginData, dependencies.inspectBinding),
      )
    )
      throw new AgentSystemToolError(
        'agent_not_resolved',
        'the Codex binding or declaration changed.',
      );
  }
  return runDeclaredTool(input, {
    inheritStdio: streams?.inheritStdio,
    stdinStream: streams?.input,
    writeOutput: streams?.output,
    declarations: manifest.tools ?? {},
    workspace: selected.workspaceDir,
    cwd,
    hostPath,
    baseline: baselineEnvironment(base),
    hostExclusions: excludedToolExecutableDirectories(manifest, selected.workspaceDir),
    shimDirectories: [
      codexShimDirectory(pluginData),
      fileURLToPath(new URL('../../bin/', import.meta.url)),
    ],
    authorize: assertCurrent,
    async resolveValues(names) {
      if (!names.length) return {};
      const resolved = await resolveCodexSelectedEnvironment(
        pluginData,
        selected,
        new Set(names),
        dependencies,
        signal,
      );
      if (resolved.status !== 'resolved')
        throw new AgentSystemToolError(
          'credential_unavailable',
          'a declared environment value is unavailable.',
        );
      return resolved.environment.values;
    },
    async run(request) {
      await assertCurrent();
      const result = await (dependencies.runCommandWithTimeout ?? runCodexSetupProcess)(
        [request.executable, ...request.argv],
        {
          baseEnv: {},
          env: request.environment,
          cwd,
          input: request.stdin ?? '',
          inheritStdio: request.inheritStdio
            ? request.stdin === undefined
              ? 'all'
              : 'output'
            : undefined,
          stdinStream: request.stdinStream,
          writeOutput: request.writeOutput,
          signal,
          killGraceMs: commandTerminationGraceMs,
          killProcessTree: true,
          timeoutMs: request.timeoutMs,
        },
      );
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode:
          result.code ??
          (request.inheritStdio && result.signal && result.termination !== 'timeout'
            ? 128 + constants.signals[result.signal]
            : null),
        timedOut: result.termination === 'timeout',
        truncated: !!(result.stdoutTruncatedBytes || result.stderrTruncatedBytes),
      };
    },
    signal,
  });
}
