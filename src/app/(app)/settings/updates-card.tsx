import { canadianPackState } from '@/lib/canadian-pack';
import { classify, parseSemver, type UpdateSeverity } from '@/lib/update/semver';
import { readUpdateState } from '@/lib/update/state';
import { usesLegacyWatchtowerToken, watchtowerConfig, watchtowerConfigError } from '@/lib/update/watchtower';
import { APP_VERSION } from '@/lib/version';
import { UpdatesClient } from './updates-client';

/**
 * Only an admin's page renders this. The client half is told `canApplyInApp` and `legacyToken` as
 * booleans and nothing more: no prop carries WATCHTOWER_TOKEN or WATCHTOWER_URL, or any part of them.
 * Not async, so a test can render it without Next's server renderer.
 */
export function UpdatesCard() {
  const state = readUpdateState();

  const current = parseSemver(APP_VERSION);
  const remote = state.latestVersion === null ? null : parseSemver(state.latestVersion);
  const severity: UpdateSeverity = current !== null && remote !== null ? classify(current, remote) : 'none';

  // A comparison of two versions already here. Nothing on this page applies the preset rules.
  const pack = canadianPackState();

  // v1.58.1: warn only. Updates are never refused because of the token's value. v1.59.1: told to
  // the client as a boolean, which shows a quiet line and the helper Sheet instead of a banner.
  const legacyToken = usesLegacyWatchtowerToken();

  return (
    <UpdatesClient
      currentVersion={APP_VERSION}
      enabled={state.enabled}
      autoApply={state.autoApply}
      lastCheckedAt={state.lastCheckedAt}
      lastSuccessAt={state.lastSuccessAt}
      lastCheckError={state.lastCheckError}
      latestVersion={state.latestVersion}
      latestPublishedAt={state.latestPublishedAt}
      dismissedVersion={state.dismissedVersion}
      lastAppliedAt={state.lastAppliedAt}
      lastApplyError={state.lastApplyError}
      // Task 3d (symptom B): recordApplyRequested (state.ts) commits these BEFORE the
      // Watchtower fetch (MUST-7.4), so the database already knows an apply is in flight the
      // instant this server component next renders. Passing them through is what lets the
      // client render the pending block instead of a live Update now button.
      applyRequestedVersion={state.applyRequestedVersion}
      applyRequestedAt={state.applyRequestedAt}
      severity={severity}
      canApplyInApp={watchtowerConfig() !== null}
      legacyToken={legacyToken}
      watchtowerError={watchtowerConfigError()}
      canadianPackUpdate={
        // A notice put down for this version is not sent at all, so a reload does not bring it back.
        // The update itself stays on offer under Remembered rules.
        pack.updateAvailable && !pack.noticeDismissed
          ? { installedVersion: pack.installedVersion, bundledVersion: pack.bundledVersion }
          : null
      }
    />
  );
}
