import type { Readable } from 'node:stream';

import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from 'openclaw/plugin-sdk/plugin-entry';
import type { Static, TSchema } from 'typebox';

import type { AgentManifest } from '../manifest/types.ts';
import type { AgentSystemManifestValueResolver } from '../manifest/value-types.ts';
import type AgentManifestService from '../manifest/service.ts';
import type AgentSystemToolRuntime from './runtime.ts';

export type AgentSystemRisk = 'read' | 'write' | 'destructive' | 'admin' | 'unknown';

export interface AgentSystemOperation {
  action: string;
  risk: AgentSystemRisk;
  summary: string;
  resources?: Array<{ type: string; id: string }>;
  attributes?: Record<string, string | number | boolean>;
}

export interface AgentSystemToolGuidance {
  prompt: string;
}

export interface AgentSystemToolCommand {
  command: string;
  /** Stable logical name projected as an AGENT_SYSTEM_* strict-launcher binding. */
  environmentVariable: string;
  /** Static host executable for contextual shims only; managed failures never fall back. */
  hostFallback?: string;
}

export type { AgentSystemManifestValueResolver } from '../manifest/value-types.ts';

export interface AgentSystemCliResult {
  exitCode: number | null;
  resolvedExecutable?: string;
  stderr: string;
  stdout: string;
  timedOut: boolean;
  truncated: boolean;
  stdoutTruncatedBytes?: number;
  stderrTruncatedBytes?: number;
  termination?: 'exit' | 'signal' | 'timeout' | 'no-output-timeout';
  signal?: string | null;
  killed?: boolean;
}

export type CommandOutput = (stream: 'stdout' | 'stderr', chunk: Buffer) => Promise<void>;

export interface AgentSystemCliRunRequest {
  argv: string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  executable: string;
  excludedExecutableDirectories?: string[];
  inheritStdio?: boolean;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stdin?: string;
  stdinStream?: Readable;
  writeOutput?: CommandOutput;
  timeoutMs: number;
}

export type AgentSystemCliRunner = (
  request: AgentSystemCliRunRequest,
) => Promise<AgentSystemCliResult>;

export type AdmittedDirectory = string | { canonicalPath: string };

export interface AgentSystemToolScope {
  configurationMode?: 'inspect';
  source: 'agent-command' | 'command' | 'tool';
  /** trusted caller's monotonic execution deadline; never model input or credential expiry. */
  executionDeadline?: number;
  /** Native standalone process cwd, independent of file-transfer roots. */
  inheritedWorkingDirectory?: string;
  admittedWorkingDirectories?: readonly string[];
  agentId?: string;
  terminalColumns?: number;
  inheritStdio?: boolean;
  stdinStream?: Readable;
  writeOutput?: CommandOutput;
  toolCallId?: string;
  toolContext?: OpenClawPluginToolContext;
  workspaceDir?: string;
}

export type AgentSystemCredentialBinding =
  | string
  | {
      anyOf: readonly string[];
    };

export interface AgentSystemAuthorizationRequest {
  agentId: string;
  operation: AgentSystemOperation;
  toolId: string;
  toolName: string;
}

export type AgentSystemAuthorizationDecision =
  { status: 'allowed' } | { status: 'denied'; reason: string };

export interface AgentSystemAuditEvent {
  action: string;
  agentId: string;
  auditId: string;
  durationMs?: number;
  inputHash: string;
  phase: 'pending' | 'completed' | 'failed';
  toolId: string;
  risk: AgentSystemRisk;
  source: AgentSystemToolScope['source'];
  status?: string;
  toolName: string;
  truncated?: boolean;
}

/** Invocation-scoped child environment and resources that must be disposed before audit success. */
export interface AgentSystemToolResourceLease {
  dispose(): Promise<void>;
  environment?: Readonly<Record<string, string>>;
  sensitiveValues?: readonly string[];
}

/** Shared static contract for CLI-backed and semantic tools. */
export interface AgentSystemToolDefinition<
  TParameters extends TSchema,
  TDeclaredConfiguration,
  TResolvedConfiguration = unknown,
> {
  apiVersion: 1;
  authorization?: {
    authorize?(
      operation: AgentSystemOperation,
      configuration: TDeclaredConfiguration,
    ): AgentSystemAuthorizationDecision | Promise<AgentSystemAuthorizationDecision>;
    policyId?: string;
  };
  id: string;
  configuration: {
    read(manifest: AgentManifest): TDeclaredConfiguration | undefined;
    resolve(
      configuration: TDeclaredConfiguration,
      resolver: AgentSystemManifestValueResolver,
    ): TResolvedConfiguration;
  };
  commands?: AgentSystemToolCommand[];
  guidance?: AgentSystemToolGuidance;
  /** Additional host executables derived only from declared, unresolved configuration. */
  requiredExecutables?(configuration: TDeclaredConfiguration): readonly string[];
  tool: {
    available?(context: OpenClawPluginToolContext): boolean;
    classify(
      input: Static<TParameters>,
      configuration: TDeclaredConfiguration,
    ): AgentSystemOperation;
    description: string;
    inputFromCommand(argv: string[], stdin?: string): Static<TParameters>;
    label: string;
    name: string;
    parameters: TParameters;
    validate?(input: Static<TParameters>, configuration: TDeclaredConfiguration): void;
  };
}

export interface AgentSystemCliToolDefinition<
  TParameters extends TSchema,
  TDeclaredConfiguration,
  TResolvedConfiguration,
  TOutput,
> extends AgentSystemToolDefinition<TParameters, TDeclaredConfiguration, TResolvedConfiguration> {
  runner: {
    /** Acquire after authorization; implementations must clean partial resources before throwing. */
    acquireResources?(
      input: Static<TParameters>,
      configuration: TResolvedConfiguration,
      scope: {
        agentId: string;
        admittedWorkingDirectories?: readonly string[];
        resolveEnvironment(name: string): string | undefined;
        signal?: AbortSignal;
        source: AgentSystemToolScope['source'];
        workspaceDir: string;
      },
    ): Promise<AgentSystemToolResourceLease | undefined> | AgentSystemToolResourceLease | undefined;
    argv(input: Static<TParameters>, configuration: TResolvedConfiguration): string[];
    credentialBindings?(
      configuration: TResolvedConfiguration,
    ): Record<string, AgentSystemCredentialBinding>;
    environment?(
      configuration: TResolvedConfiguration,
      scope: {
        agentId: string;
        source: AgentSystemToolScope['source'];
        terminalColumns?: number;
        workspaceDir: string;
      },
    ): Record<string, string>;
    executable: string;
    maxOutputBytes?: number;
    credentialRejected?(result: AgentSystemCliResult): boolean;
    /** inspect and snapshot request input using only the admitted, sanitized runner. */
    prepareRequest?(
      input: Static<TParameters>,
      configuration: TResolvedConfiguration,
      scope: {
        credential(name: string): string | undefined;
        requestSignal(): AbortSignal;
        cwd: string;
        stdinStream?: Readable;
        run(argv: string[], stdin?: string): Promise<AgentSystemCliResult>;
      },
    ): Promise<{ argv: string[]; stdin?: string }>;
    preflight?(configuration: TResolvedConfiguration):
      | {
          argv: string[];
          validate(result: AgentSystemCliResult): void;
        }
      | undefined;
    prepare?(
      configuration: TResolvedConfiguration,
      scope: { agentId: string; workspaceDir: string; configurationMode?: 'inspect' },
    ): Promise<void> | void;
    stdin?(input: Static<TParameters>, configuration: TResolvedConfiguration): string | undefined;
    timeoutMs?:
      number | ((input: Static<TParameters>, configuration: TResolvedConfiguration) => number);
    admittedWorkingDirectories?(
      input: Static<TParameters>,
      configuration: TResolvedConfiguration,
      scope: {
        source: AgentSystemToolScope['source'];
        workspaceDir: string;
      },
    ): Promise<readonly AdmittedDirectory[]> | readonly AdmittedDirectory[];
    workingDirectory?(
      input: Static<TParameters>,
      configuration: TResolvedConfiguration,
      scope: {
        commandWorkingDirectory?: string;
        inheritedWorkingDirectory?: string;
        executionWorkingDirectory?: string;
        admittedWorkingDirectories?: readonly string[];
        source: AgentSystemToolScope['source'];
        workspaceDir: string;
      },
    ): Promise<string | undefined> | string | undefined;
  };
  tool: AgentSystemToolDefinition<
    TParameters,
    TDeclaredConfiguration,
    TResolvedConfiguration
  >['tool'] & {
    normalize(result: AgentSystemCliResult, configuration: TResolvedConfiguration): TOutput;
  };
}

export interface AgentSystemSemanticToolDefinition<
  TParameters extends TSchema,
  TDeclaredConfiguration,
  TResolvedConfiguration,
  TOutput,
> extends AgentSystemToolDefinition<TParameters, TDeclaredConfiguration, TResolvedConfiguration> {
  execute(
    input: Static<TParameters>,
    configuration: TResolvedConfiguration,
    scope: {
      agentId: string;
      resolveEnvironment(name: string): string | undefined;
      signal?: AbortSignal;
      source: AgentSystemToolScope['source'];
      executionDeadline?: number;
      toolContext?: OpenClawPluginToolContext;
      workspaceDir: string;
    },
  ): Promise<TOutput>;
}

export interface AgentSystemToolExecutionMetadata {
  auditId: string;
  operation: AgentSystemOperation;
}

export interface AgentSystemCliToolExecutionPayload<TOutput = unknown> {
  commandResult: AgentSystemCliResult;
  kind: 'cli';
  output: TOutput;
}

export interface AgentSystemSemanticToolExecutionPayload<TOutput = unknown> {
  kind: 'semantic';
  output: TOutput;
}

export type AgentSystemToolExecutionPayload<TOutput = unknown> =
  AgentSystemCliToolExecutionPayload<TOutput> | AgentSystemSemanticToolExecutionPayload<TOutput>;

export type AgentSystemCliToolExecutionResult<TOutput = unknown> =
  AgentSystemToolExecutionMetadata & AgentSystemCliToolExecutionPayload<TOutput>;

export type AgentSystemSemanticToolExecutionResult<TOutput = unknown> =
  AgentSystemToolExecutionMetadata & AgentSystemSemanticToolExecutionPayload<TOutput>;

export type AgentSystemToolExecutionResult<TOutput = unknown> =
  AgentSystemCliToolExecutionResult<TOutput> | AgentSystemSemanticToolExecutionResult<TOutput>;

export interface RegisteredAgentSystemTool {
  apiVersion: 1;
  commands: readonly AgentSystemToolCommand[];
  guidance?: AgentSystemToolGuidance;
  id: string;
  isConfigured(manifest: AgentManifest): boolean;
  requiredExecutables?(manifest: AgentManifest): readonly string[];
  invoke(
    runtime: AgentSystemToolRuntime,
    argv: string[],
    scope: AgentSystemToolScope,
    stdin?: string,
    signal?: AbortSignal,
  ): Promise<AgentSystemToolExecutionResult>;
  registerTools(
    api: Pick<OpenClawPluginApi, 'registerTool'>,
    runtime: AgentSystemToolRuntime,
  ): void;
  registerTrustedPolicy?(
    api: Pick<OpenClawPluginApi, 'registerTrustedToolPolicy'>,
    manifestService: Pick<AgentManifestService, 'loadForAgentId'>,
  ): void;
  toolNames: readonly string[];
}
