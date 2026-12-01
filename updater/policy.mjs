import { clockMilliseconds, compareVersions, parseUtcTimestamp } from "./releases.mjs";

export const DAY_MS = 24 * 60 * 60_000;
export const GRACE_MS = 7 * DAY_MS;
export const WARNING_MS = 5 * 60_000;
export const RETRY_MS = 60 * 60_000;

/** @param {import("./releases.mjs").Release} release */
function deadlineMilliseconds(release) {
  return parseUtcTimestamp(release.publishedAt) + GRACE_MS;
}

/** @param {import("./releases.mjs").Release} release */
export function updateDeadline(release) {
  return new Date(deadlineMilliseconds(release)).toISOString();
}

/**
 * @param {import("./releases.mjs").Release[]} releases Validated releases.
 * @param {{currentVersion: string, updaterVersion: string, platform: string, now: import("./releases.mjs").Clock, automatic: boolean}} options
 */
export function selectUpdate(releases, { currentVersion, updaterVersion, platform, now, automatic }) {
  if (typeof automatic !== "boolean") throw new TypeError("Expected an explicit update selection mode");
  const checkedAt = clockMilliseconds(now);
  let selected = null;
  for (const release of releases) {
    if (compareVersions(release.version, currentVersion) <= 0
      || compareVersions(updaterVersion, release.minUpdaterVersion) < 0
      || compareVersions(currentVersion, release.upgradeFrom.min) < 0
      || compareVersions(currentVersion, release.upgradeFrom.maxExclusive) >= 0
      || !release.platforms.includes(platform)
      || (automatic && deadlineMilliseconds(release) > checkedAt)) {
      continue;
    }
    if (selected === null || compareVersions(release.version, selected.version) > 0) {
      selected = release;
    }
  }
  return selected;
}
