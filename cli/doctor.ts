import presentCliCommand from './presentation.ts';
import loadCommandManifest from './load-command-manifest.ts';
import type AgentDoctorService from '../agent/lifecycle/doctor-service.ts';
import type AgentManifestService from '../manifest/service.ts';
import { presentDoctor } from './lifecycle-output.ts';
import { type CliOutput, type CliStyles } from './output.ts';

export interface DoctorAgentSystemOptions {
  agentId?: string;
  doctorService: Pick<AgentDoctorService, 'inspect'>;
  json: boolean;
  manifestService: Pick<AgentManifestService, 'loadForAgentId' | 'loadForCommandDirectory'>;
  output: CliOutput;
  setExitCode(code: number): void;
  styles?: CliStyles;
  terminalColumns?: number;
  workspaceDir: string;
}

/** Inspect every configured Agent System lifecycle component without applying repairs. */
async function doctorAgentSystem(options: DoctorAgentSystemOptions): Promise<void> {
  const manifest = await loadCommandManifest(options);
  if (!manifest) return;
  const result = await options.doctorService.inspect(
    {
      runtime: 'openclaw',
      manifest: manifest.manifest,
      workspaceDir: manifest.scope.workspaceDir,
    },
    true,
  );
  presentDoctor(options, result, result.findings, manifest.manifest.agent.id);
  if (result.status !== 'healthy') options.setExitCode(result.status === 'partial' ? 2 : 1);
}

export default presentCliCommand(doctorAgentSystem);
