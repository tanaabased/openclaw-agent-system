import { lt, valid } from 'semver';

export interface CodexPluginRequirement {
  spec: string;
  version: string;
  minimumHostVersion: string;
}

function exactCodexVersion(spec: unknown): string | undefined {
  if (typeof spec !== 'string' || !spec.startsWith('@openclaw/codex@')) return undefined;
  const version = spec.slice('@openclaw/codex@'.length);
  return valid(version) === version ? version : undefined;
}

/** read only agent system's release-owned prerequisite, never workspace configuration. */
export default function codexPluginRequirement(
  metadata: {
    openclaw?: {
      agentSystem?: {
        codexPlugin?: string;
        codexPluginBefore?: { hostVersion?: string; spec?: string };
      };
      compat?: { minGatewayVersion?: string };
    };
  },
  hostVersion?: string,
): CodexPluginRequirement | undefined {
  const settings = metadata.openclaw?.agentSystem;
  const minimumHostVersion = metadata.openclaw?.compat?.minGatewayVersion;
  const spec = settings?.codexPlugin;
  const version = exactCodexVersion(spec);
  if (!spec || !version || !minimumHostVersion || valid(minimumHostVersion) !== minimumHostVersion)
    return undefined;

  const before = settings?.codexPluginBefore;
  if (before !== undefined) {
    const olderVersion = exactCodexVersion(before?.spec);
    if (
      !before?.spec ||
      !olderVersion ||
      !before.hostVersion ||
      valid(before.hostVersion) !== before.hostVersion ||
      !lt(minimumHostVersion, before.hostVersion)
    )
      return undefined;
    if (hostVersion && valid(hostVersion) && lt(hostVersion, before.hostVersion))
      return { spec: before.spec, version: olderVersion, minimumHostVersion };
  }
  return { spec, version, minimumHostVersion };
}
