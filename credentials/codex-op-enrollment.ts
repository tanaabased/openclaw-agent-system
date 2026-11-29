import OpCredentialInput, { type OpCredentialInputSource } from './op-input.ts';
import { opServiceAccountTokenEnvironmentVariable } from './op-service.ts';
import { codexOpCredential } from './codex-op.ts';

export default async function enrollCodexOp(
  pluginData: string,
  source: OpCredentialInputSource,
  environmentVariable?: string,
) {
  const name = environmentVariable ?? opServiceAccountTokenEnvironmentVariable;
  const storeEnvironment = { ...process.env };
  const token = source === 'environment' ? storeEnvironment[name] : undefined;
  if (source === 'environment') delete storeEnvironment[name];
  const input = new OpCredentialInput({
    hostEnvironment: { [name]: token },
    input: process.stdin,
    output: process.stderr,
  });
  const credential = await codexOpCredential(pluginData, { input, storeEnvironment });
  return credential
    ? await credential.set(source, name)
    : { status: 'skipped' as const, code: 'codex-op-not-declared' };
}
