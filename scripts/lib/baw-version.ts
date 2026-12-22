export const REQUIRED_BAW_VERSION = "1.13.3";
export const INSTALL_BAW = `npm install -g @binance/agentic-wallet@${REQUIRED_BAW_VERSION}`;

export class BawVersionError extends Error {}

export function versionFrom(read: () => string) {
  try {
    const version = read().trim().match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=\s|$)/)?.[1];
    if (version) Bun.semver.order(version, REQUIRED_BAW_VERSION);
    return version;
  } catch { return undefined; }
}

export function assessVersion(version?: string) {
  if (!version) return { level: "FAIL", message: `could not run baw --version. Install with ${INSTALL_BAW}` };
  const order = Bun.semver.order(version, REQUIRED_BAW_VERSION);
  if (order < 0) return { level: "FAIL", message: `baw ${version} is out of date. Run ${INSTALL_BAW} then baw auth signin` };
  if (order > 0) return { level: "WARN", message: `baw ${version} is newer than the version this skill is tested with; fast send falls back to normal calls` };
  return { level: "OK", message: `baw ${version}` };
}

export function latestInfo(version?: string) {
  if (!version) return "latest version: unknown";
  if (Bun.semver.order(version, REQUIRED_BAW_VERSION) > 0)
    return `Binance has published ${version}; this skill is tested with ${REQUIRED_BAW_VERSION}. If Binance refuses sign-in or previews, update the skill.`;
  return `latest version: ${version}`;
}
