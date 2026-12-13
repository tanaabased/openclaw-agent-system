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
        codexPluginBefore?: { hostVersion?: string; spec?: string }[];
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

  const ranges = settings?.codexPluginBefore ?? [];
  if (!Array.isArray(ranges)) return undefined;
  let previous = minimumHostVersion;
  let selected = { spec, version, minimumHostVersion };
  for (const before of ranges) {
    const olderVersion = exactCodexVersion(before?.spec);
    if (
      !before?.spec ||
      !olderVersion ||
      !before.hostVersion ||
      valid(before.hostVersion) !== before.hostVersion ||
      !lt(previous, before.hostVersion)
    )
      return undefined;
    if (
      selected.spec === spec &&
      hostVersion &&
      valid(hostVersion) &&
      lt(hostVersion, before.hostVersion)
    )
      selected = { spec: before.spec, version: olderVersion, minimumHostVersion };
    previous = before.hostVersion;
  }
  return selected;
}
