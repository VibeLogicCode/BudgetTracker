import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
/** The same with plain line endings, for a check that counts characters: a Windows checkout has CRLF. */
const readPlain = (name: string) => read(name).replace(/\r\n/g, '\n');

function bash(args: string[]) {
  return spawnSync('bash', args, { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

function hasCommand(command: string): boolean {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' });
  return probe.status === 0;
}

const SHELL_SCRIPTS = ['install/install-linux.sh', 'install/install-synology.sh', 'install/update.sh'];

describe('shell script syntax', () => {
  it.each(SHELL_SCRIPTS)('%s parses with bash -n', (script) => {
    const result = bash(['-n', script]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.each(SHELL_SCRIPTS)('%s uses a strict shell mode', (script) => {
    expect(read(script)).toContain('set -euo pipefail');
  });

  it.each(SHELL_SCRIPTS)('%s starts with a bash shebang', (script) => {
    expect(read(script).split('\n')[0]).toMatch(/^#!\/usr\/bin\/env bash$/);
  });
});

describe('install-linux.sh --help', () => {
  it('documents every flag the spec requires', () => {
    const result = bash(['install/install-linux.sh', '--help']);
    expect(result.status).toBe(0);
    for (const flag of ['--update', '--uninstall', '--purge-data', '--load', '--dry-run', '--port']) {
      expect(result.stdout).toContain(flag);
    }
  });

  it('rejects an unknown flag with a non-zero exit', () => {
    const result = bash(['install/install-linux.sh', '--wat']);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/unknown option/i);
  });
});

describe('install-linux.sh --dry-run', () => {
  const result = bash(['install/install-linux.sh', '--dry-run']);

  it('exits cleanly without touching anything', () => {
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(root, '.env'))).toBe(false);
  });

  it('plans the whole documented sequence', () => {
    const out = result.stdout;
    expect(out).toMatch(/dry.run/i);
    expect(out).toContain('SECRET_KEY');
    expect(out).toContain('.env');
    expect(out).toContain('docker compose build');
    expect(out).toContain('docker compose up -d');
    expect(out).toContain('/api/health');
    expect(out).toContain('http://');
  });

  it('targets the same compose service and image as the Dockerfile task', () => {
    expect(result.stdout).toContain('budget-tracker');
  });

  it('honours --port in the planned URL and the override file', () => {
    const ported = bash(['install/install-linux.sh', '--dry-run', '--port', '8123']);
    expect(ported.status).toBe(0);
    expect(ported.stdout).toContain('8123');
    expect(ported.stdout).toContain('docker-compose.override.yml');
  });

  it('plans a docker load instead of a build when given --load', () => {
    const loaded = bash(['install/install-linux.sh', '--dry-run', '--load', 'budget-tracker.tar']);
    expect(loaded.status).toBe(0);
    expect(loaded.stdout).toContain('docker load');
    expect(loaded.stdout).toContain('budget-tracker.tar');
    expect(loaded.stdout).not.toContain('docker compose build');
  });

  it('plans an update that preserves data', () => {
    const updated = bash(['install/install-linux.sh', '--dry-run', '--update']);
    expect(updated.status).toBe(0);
    expect(updated.stdout).toMatch(/preserv|kept|untouched/i);
    expect(updated.stdout).not.toContain('rm -rf');
  });

  it('plans an uninstall that keeps /data unless --purge-data is given', () => {
    const kept = bash(['install/install-linux.sh', '--dry-run', '--uninstall']);
    expect(kept.status).toBe(0);
    expect(kept.stdout).toContain('docker compose down');
    expect(kept.stdout).toMatch(/data.*(kept|preserved)/i);
    expect(kept.stdout).not.toMatch(/delete .*data/i);

    const purged = bash(['install/install-linux.sh', '--dry-run', '--uninstall', '--purge-data']);
    expect(purged.status).toBe(0);
    expect(purged.stdout).toMatch(/delete/i);
    expect(purged.stdout).toContain('data');
    // Fold (a): a dry run must never claim a deletion actually happened.
    expect(purged.stdout).not.toContain('Data deleted.');
  });

  it('never generates a key it would then print in full', () => {
    expect(result.stdout).not.toMatch(/SECRET_KEY=[A-Za-z0-9+/_-]{20,}/);
  });

  it('does not print the success banner or exit 0 when the health wait fails', () => {
    // dry-run always simulates success, so this asserts the CONTROL FLOW
    // exists rather than triggering a real failure: do_install/do_update must
    // branch on wait_for_health and only call print_success on the true path.
    const source = read('install/install-linux.sh');
    expect(source).toContain('print_failure()');
    expect(source).toMatch(/if wait_for_health "\$port"; then\s*\n\s*print_success "\$port"\s*\n\s*else\s*\n\s*print_failure "\$port"\s*\n\s*exit 1/);
  });
});

describe('install-linux.sh --port statefulness', () => {
  const overridePath = path.join(root, 'docker-compose.override.yml');

  afterEach(() => {
    if (fs.existsSync(overridePath)) fs.rmSync(overridePath);
  });

  it('removes a stale override left by an earlier --port run when re-run without --port', () => {
    fs.writeFileSync(overridePath, '# stale override from a previous run\nservices:\n  budget-tracker:\n    ports:\n      - "8080:3000"\n');
    const result = bash(['install/install-linux.sh', '--dry-run']);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/removing the port override/i);
    expect(result.stdout).toContain('docker-compose.override.yml');
  });

  it('uses the effective port (from the override file) in the banner and health check, not just $PORT', () => {
    const source = read('install/install-linux.sh');
    expect(source).toContain('effective_port()');
    expect(source).toMatch(/port="\$\(effective_port\)"/);
  });
});

describe('update.sh — manual-only, semver-safe, self-rolling-back', () => {
  const result = bash(['install/update.sh', '--dry-run']);

  it('exits cleanly and reports the version and dependency state', () => {
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/version/i);
    expect(result.stdout).toMatch(/lockfile|Dependencies/i);
  });

  it('reads the real version out of package.json, the same field the app reports', () => {
    // app_version() greps package.json with sed. If that field ever moves or the parse
    // drifts, this catches it — the alternative is an update log that says "unknown".
    const version = (JSON.parse(read('package.json')) as { version: string }).version;
    expect(result.stdout).toContain(`Before — app version ${version}`);
    expect(result.stdout).toContain(`App version: ${version} -> ${version}`);
  });

  it('states plainly that it is manual only', () => {
    expect(result.stdout).toMatch(/manual only/i);
    expect(result.stdout).toMatch(/no scheduler/i);
    expect(result.stdout).toMatch(/no auto-update/i);
    // v1.3.1 (MUST-16.8): the "no in-app banner" claim is no longer true of the product as a
    // whole, so this script now says which path it is and where the other one lives.
    expect(result.stdout).toMatch(/Settings -> About/);
    expect(result.stdout).toMatch(/build-from-\s*source/i);
  });

  it('refreshes the base image', () => {
    expect(result.stdout).toContain('docker pull node:22-bookworm-slim');
  });

  it('takes patch and minor dependency updates only, never majors', () => {
    expect(result.stdout).toContain('npm update');
    expect(result.stdout).toMatch(/patch and minor/i);
    expect(result.stdout).toMatch(/majors? .*(not|never)/i);
    // A major-bumping command must appear nowhere in the script.
    const source = read('install/update.sh');
    expect(source).not.toMatch(/npm-check-updates|\bncu\b|npm install .*@latest/);
  });

  it('tags a rollback point before replacing anything', () => {
    expect(result.stdout).toContain('docker tag budget-tracker:latest budget-tracker:previous');
    const out = result.stdout;
    expect(out.indexOf('docker tag budget-tracker:latest budget-tracker:previous')).toBeLessThan(out.indexOf('docker compose build'));
  });

  it('rebuilds, restarts and health-checks', () => {
    expect(result.stdout).toContain('docker compose build');
    expect(result.stdout).toContain('docker compose up -d');
    expect(result.stdout).toContain('docker inspect');
  });

  it('checks health via the container itself (docker inspect), never a hardcoded host port', () => {
    // CRITICAL fix: the updater cannot know what host port an install used
    // (--port is an install-time-only flag), so it must never hit a host URL
    // like http://127.0.0.1:3000/api/health directly -- that would falsely
    // report "unhealthy" (and auto-rollback a perfectly good update) on any
    // install that mapped the container to a different host port.
    const source = read('install/update.sh');
    expect(source).not.toMatch(/http:\/\/127\.0\.0\.1:3000/);
    expect(source).not.toMatch(/HEALTH_URL/);
    expect(source).toContain("docker inspect --format '{{.State.Health.Status}}' ${SERVICE}");
    expect(result.stdout).toContain("docker inspect --format '{{.State.Health.Status}}' budget-tracker");
  });

  it('has a rollback branch that restores the previous tag and re-verifies', () => {
    const source = read('install/update.sh');
    expect(source).toContain('rollback()');
    expect(source).toContain('docker tag "$ROLLBACK_IMAGE" "$IMAGE"');
    expect(source).toMatch(/rollback \|\| exit 1/);
    // The rollback path restarts and re-checks health rather than leaving it down.
    const rollbackBody = source.slice(source.indexOf('rollback()'), source.indexOf('cd "$PROJECT_DIR"'));
    expect(rollbackBody).toContain('docker compose up -d');
    expect(rollbackBody).toContain('wait_for_health');
    expect(rollbackBody).toContain('docker compose logs');
  });

  it('bails explicitly instead of crashing when no rollback point exists', () => {
    const source = read('install/update.sh');
    expect(source).toContain('docker image inspect "$ROLLBACK_IMAGE"');
    expect(source).toMatch(/No rollback point exists/i);
    // The guard must come before the tag command, not after.
    expect(source.indexOf('docker image inspect "$ROLLBACK_IMAGE"')).toBeLessThan(
      source.indexOf('docker tag "$ROLLBACK_IMAGE" "$IMAGE"'),
    );
  });

  it('warns about leftover git/npm mutations whenever a rollback happens', () => {
    const source = read('install/update.sh');
    expect(source).toContain('warn_dirty_tree()');
    expect(source).toMatch(/git checkout -- package\.json package-lock\.json|git stash/i);
    // Called from both rollback exits: the "no rollback point" bail and the
    // normal end-of-rollback path.
    const rollbackBody = source.slice(source.indexOf('rollback()'), source.indexOf('cd "$PROJECT_DIR"'));
    const occurrences = rollbackBody.match(/warn_dirty_tree/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });

  it('never puts /data in a destructive command, in any branch', () => {
    const source = read('install/update.sh');
    expect(source).not.toMatch(/rm\s+-rf/);
    expect(source).not.toMatch(/docker\s+compose\s+down\s+.*-v/);
    expect(result.stdout).toMatch(/\/data.*(untouched|preserved|kept)/i);
  });

  it('honours the skip flags', () => {
    const skipped = bash(['install/update.sh', '--dry-run', '--skip-git', '--no-pull', '--no-deps']);
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).not.toContain('docker pull node:22-bookworm-slim');
    expect(skipped.stdout).not.toContain('[dry-run] would run: npm update');
    expect(skipped.stdout).toMatch(/Skipped \(--skip-git\)/);
    expect(skipped.stdout).toMatch(/Skipped \(--no-pull\)/);
    expect(skipped.stdout).toMatch(/Skipped \(--no-deps\)/);
  });

  it('documents every flag in --help', () => {
    const help = bash(['install/update.sh', '--help']);
    expect(help.status).toBe(0);
    for (const flag of ['--dry-run', '--skip-git', '--no-pull', '--no-deps']) {
      expect(help.stdout).toContain(flag);
    }
    expect(help.stdout).toMatch(/AUTO-ROLLBACK/i);
  });

  it('rejects an unknown flag', () => {
    const bad = bash(['install/update.sh', '--yolo']);
    expect(bad.status).not.toBe(0);
    expect(`${bad.stdout}${bad.stderr}`).toMatch(/unknown option/i);
  });
});

describe("the updater is opt-in and never bypasses the scheduler's gate", () => {
  it('does not shell out to the updater scripts or drive Docker from the scheduler', () => {
    const scheduler = read('src/lib/scheduler.ts');
    expect(scheduler).not.toMatch(/update\.(sh|ps1)/);
    expect(scheduler).not.toMatch(/npm update|docker (pull|compose)/);
  });

  it('MUST-8.9: the tick cannot lose its dormancy gate while the tick stays', () => {
    const scheduler = read('src/lib/scheduler.ts');
    expect(scheduler).toContain('runUpdateTick');
    expect(scheduler).toContain('isUpdateCheckEnabled');
  });
});

describe('install-synology.sh --dry-run', () => {
  it('exits cleanly and defaults the install root to the project checkout (no /volume1 assumption)', () => {
    const result = bash(['install/install-synology.sh', '--dry-run']);
    expect(result.status).toBe(0);
    // The default root is the checkout itself — the only directory
    // docker-compose.yml's relative ./data mount can actually use — so the
    // script works on /volume2 (or any volume) exactly as well as /volume1.
    expect(result.stdout).not.toContain('/volume1/docker/budget-tracker');
    expect(result.stdout).toMatch(/Synology install root: .*[/\\](Budget Tracker|BudgetTracker|budget-tracker)/);
    expect(result.stdout).toContain('docker compose up -d');
  });

  it('resolves its own project directory instead of trusting CWD', () => {
    const source = read('install/install-synology.sh');
    expect(source).toContain('SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"');
    expect(source).toContain('PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"');
    expect(source).toContain('cd "$PROJECT_DIR"');
    // Guards against a docker-compose.yml-less CWD before doing anything destructive.
    expect(source).toMatch(/docker-compose\.yml.*was not found/);
  });

  it('falls back to /dev/urandom for SECRET_KEY generation, same as install-linux.sh', () => {
    const source = read('install/install-synology.sh');
    expect(source).toContain('generate_secret()');
    expect(source).toContain('/dev/urandom');
    expect(source).toMatch(/neither openssl nor \/dev\/urandom is available/);
  });

  it('does not print the success banner or exit 0 when the health wait fails', () => {
    const source = read('install/install-synology.sh');
    expect(source).toContain('print_failure()');
    expect(source).toMatch(/if wait_for_health; then/);
  });

  describe('--root validation (a bad --root can rm -rf the wrong directory)', () => {
    it('refuses "/" as the install root', () => {
      const result = bash(['install/install-synology.sh', '--dry-run', '--root', '/']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/must not be '\/'/);
    });

    it('refuses an install root that is not the project folder (compose mounts ./data inside it)', () => {
      const result = bash(['install/install-synology.sh', '--dry-run', '--root', '/tmp']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/must be this project folder/);
    });

    it('refuses an install root that does not exist', () => {
      const result = bash(['install/install-synology.sh', '--dry-run', '--root', '/no/such/dir/budget-tracker']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/does not exist/);
    });

    it('accepts an explicit --root equal to the project folder', () => {
      const result = bash(['install/install-synology.sh', '--dry-run', '--root', root]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('docker compose up -d');
    });
  });
});

/**
 * install/windows-quickstart.ps1 (2026-09-24). The question behind it was "how can a user install
 * it on a Windows PC?" -- and the honest answer was that they could not, easily: install-windows.ps1
 * needs the repo checked out and BUILDS the image, which is the right script for somebody working
 * on the code and the wrong one for somebody who just wants to run the app.
 *
 * This one pulls the same published image the NAS file pulls. These guards exist because two
 * install paths that quietly diverge is how the Windows one ends up the weak one.
 */
describe('the Windows quick start pulls what the NAS pulls', () => {
  const quickstart = read('install/windows-quickstart.ps1');
  const nas = read('install/synology-compose-pull.yml');

  it('pulls the published image and never builds one', () => {
    expect(quickstart).toContain('ghcr.io/vibelogiccode/budgettracker');
    expect(quickstart).toMatch(/Invoke-Compose @\('pull'\)/);
    // `docker compose build` needs a Dockerfile and a source tree, neither of which this script
    // has. Reaching for it would be the bug, not a fallback.
    expect(quickstart).not.toMatch(/compose',\s*'build'|Invoke-Compose @\('build'/);
  });

  /** Every hardening line the NAS file carries, carried here too. */
  it.each(['read_only: true', 'cap_drop', 'no-new-privileges:true', 'noexec', 'restart: unless-stopped'])(
    'carries %s, as the NAS compose file does',
    (line) => {
      expect(nas).toContain(line);
      expect(quickstart).toContain(line);
    },
  );

  /**
   * Watchtower holds Docker's control socket. Its HTTP endpoint is reachable by service name on
   * the project's private network and must never be published to the host -- the token behind it
   * is a fence between two containers, not a secret fit for the open internet.
   */
  it('never publishes watchtower own port', () => {
    expect(quickstart).toContain('WATCHTOWER_HTTP_API_UPDATE');
    expect(quickstart).not.toMatch(/"\d+:8080"/);
  });

  it('wires the app and watchtower to the same token, or the update button does nothing', () => {
    const token = /WATCHTOWER_HTTP_API_TOKEN: "([^"]+)"/.exec(quickstart)?.[1];
    const sent = /WATCHTOWER_TOKEN: "([^"]+)"/.exec(quickstart)?.[1];
    expect(token).toBeTruthy();
    expect(sent).toBe(token);
  });

  // v1.58.1: no install ships a token that every other install shares.
  it('requires the operator own update token in the pull compose, in both places', () => {
    expect(nas).not.toContain('budget-tracker-local-update');
    const required = /"\$\{WATCHTOWER_TOKEN:\?[^}]+\}"/;
    expect(new RegExp(`WATCHTOWER_TOKEN: ${required.source}`).test(nas)).toBe(true);
    expect(new RegExp(`WATCHTOWER_HTTP_API_TOKEN: ${required.source}`).test(nas)).toBe(true);
  });

  it('ships an env example whose token value is empty', () => {
    const example = read('install/synology-pull.env.example');
    expect(/^WATCHTOWER_TOKEN=$/m.test(example)).toBe(true);
    expect(example).not.toMatch(/^WATCHTOWER_TOKEN=\S/m);
  });

  it('generates a random token per install and no longer writes the shared literal', () => {
    const yaml = quickstart.slice(quickstart.indexOf('$yaml = @"'), quickstart.indexOf('"@', quickstart.indexOf('$yaml = @"') + 10));
    expect(yaml).not.toContain('budget-tracker-local-update');
    expect(yaml).toContain('WATCHTOWER_TOKEN: "${WatchtowerToken}"');
    expect(yaml).toContain('WATCHTOWER_HTTP_API_TOKEN: "${WatchtowerToken}"');
    expect(quickstart).toContain('System.Security.Cryptography.RandomNumberGenerator');
  });

  it('prints the first-run setup token it finds in the container log', () => {
    expect(quickstart).toContain(String.raw`Budget Tracker setup token: (\S+)`);
    expect(quickstart).toContain('docker logs');
  });

  it('notes the upstream watchtower project is unmaintained beside the image, in both files', () => {
    for (const source of [nas, quickstart]) {
      expect(source).toMatch(/upstream project is no longer maintained[^\n]*\n\s*image: containrrr\/watchtower:latest/);
    }
  });

  it('keeps the label scope on, so watchtower only ever touches this app', () => {
    expect(quickstart).toContain('WATCHTOWER_LABEL_ENABLE: "true"');
    expect(quickstart).toContain('com.centurylinklabs.watchtower.enable: "true"');
  });

  /** The install lives in the user profile, never inside a repo the user may not even have. */
  it('installs outside the project, and says where the data is', () => {
    expect(quickstart).toContain("'BudgetTracker'");
    expect(quickstart).toContain('LOCALAPPDATA');
    expect(quickstart).toMatch(/secret\.key/);
  });

  /** -PurgeData is the only destructive flag, and it must say so before it runs. */
  it('keeps data on uninstall unless -PurgeData is given', () => {
    expect(quickstart).toContain('IRREVERSIBLE');
    expect(quickstart).toMatch(/Your data was kept/);
  });

  /**
   * Asked directly: whether a machine with virtualization disabled would show an error.
   * It has to be checked BEFORE the Docker install, or the script downloads two gigabytes onto a
   * machine that cannot run the result and then blames the wrong thing three minutes later.
   */
  it('names hardware virtualization before it installs anything', () => {
    expect(quickstart).toContain('function Test-Virtualization');
    expect(quickstart).toMatch(/Intel VT-x/);
    expect(quickstart).toMatch(/SVM Mode/);
    // HypervisorPresent alone, or the firmware flag alone, each condemn a working machine.
    expect(quickstart).toContain('HypervisorPresent');
    expect(quickstart).toContain('VirtualizationFirmwareEnabled');
    const preflight = quickstart.slice(quickstart.indexOf('function Test-Prerequisites'));
    const body = preflight.slice(0, preflight.indexOf('function Get-IanaTimeZone'));
    expect(body.indexOf('Test-Virtualization')).toBeLessThan(body.indexOf('Install-DockerDesktop'));
  });

  /**
   * Reported from a real install: Docker Desktop was installed and answered `--version`, WSL was
   * not installed, and the engine refused every command. Docker Desktop's own window said exactly
   * that; this script did not look, so it blamed the engine three minutes later.
   */
  it('checks WSL before it asks the engine anything', () => {
    expect(quickstart).toContain('function Test-WslReady');
    expect(quickstart).toContain('wsl --install --no-distribution');
    const body = quickstart.slice(quickstart.indexOf('function Test-Prerequisites'));
    const preflight = body.slice(0, body.indexOf('function Get-IanaTimeZone'));
    expect(preflight.indexOf('Test-WslReady')).toBeLessThan(preflight.indexOf('Start-DockerEngine'));
  });

  /** wsl.exe ships as a stub that prints "wsl is not installed", so presence proves nothing. */
  it('reads what wsl reports rather than trusting that the command exists', () => {
    expect(quickstart).toContain('wsl --status');
    expect(quickstart).toContain("'not installed'");
    // wsl.exe writes UTF-16; the NULs have to come out or the match silently fails.
    expect(quickstart).toMatch(/-replace "`0", ''/);
  });

  /**
   * THE PROBE MUST STAY QUIET. `& docker info 2>&1` promotes a native command's stderr to error
   * records, and with $ErrorActionPreference = 'Stop' that makes a perfectly normal "engine is not
   * up yet" probe THROW -- which is how the real install got a wall of red PowerShell text instead
   * of this script's own diagnosis.
   */
  it('probes the docker engine without merging its stderr', () => {
    expect(quickstart).toContain('function Test-DockerEngine');
    const probe = quickstart.slice(quickstart.indexOf('function Test-DockerEngine'));
    const body = probe.slice(0, probe.indexOf('function Start-DockerEngine'));
    expect(body).toContain('& docker info 2>$null');
    expect(body).not.toContain('2>&1');
  });

  /**
   * Reported 2026-09-24, from a real install: `docker compose pull` refused the generated file
   * with "did not find expected hexadecimal number" at the TZ line.
   *
   * Write-Output writes to the SUCCESS stream, which in PowerShell is also a function's return
   * value. Get-IanaTimeZone printed two lines of explanation and then returned 'UTC', so the
   * caller received all three joined into one string -- Windows path included -- and `\U` inside a
   * double-quoted YAML scalar is an eight-hex-digit escape.
   *
   * Wait-Healthy had the same defect and it mattered more there: it returns $true/$false, and an
   * array of console lines is always truthy, so the failure banner could never appear.
   */
  it('keeps console messages out of the success stream', () => {
    for (const writer of ['Write-Step', 'Write-Info']) {
      const line = new RegExp(`function ${writer} \\{[^\\n]*`).exec(quickstart)?.[0] ?? '';
      expect(line).toContain('Write-Host');
      expect(line).not.toContain('Write-Output');
    }
  });

  it('refuses to write a time zone that is not one', () => {
    expect(quickstart).toMatch(/\$TimeZone -notmatch '\^\[A-Za-z0-9_\+\/-\]\+\$'/);
  });

  /** The broken file outlived the run that wrote it, and only a -Force nobody knew about cleared it. */
  it('replaces an existing compose file that docker cannot read', () => {
    expect(quickstart).toContain('function Test-ComposeFileValid');
    expect(quickstart).toContain('config -q');
    expect(quickstart).toMatch(/is not valid YAML; replacing it/);
  });

  it('offers a version pin, so a household can stay on a known-good release', () => {
    expect(quickstart).toMatch(/\$Version = 'latest'/);
    expect(quickstart).toContain('image: ${Registry}:${Tag}');
  });

  /** Both the one-liner and the parameterised form, or somebody will paste the one that cannot take flags. */
  it('documents how to run it straight from the web', () => {
    expect(quickstart).toContain('irm https://raw.githubusercontent.com/VibeLogicCode/BudgetTracker/main/install/windows-quickstart.ps1 | iex');
    expect(quickstart).toContain('[scriptblock]::Create(');
  });
});

describe('PowerShell scripts', () => {
  const pwshAvailable = hasCommand('pwsh');
  const check = (script: string) =>
    spawnSync(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path '${script}'), [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 } else { exit 0 }`,
      ],
      { cwd: root, encoding: 'utf8' },
    );

  it.runIf(pwshAvailable)('install-windows.ps1 parses without errors', () => {
    const result = check('install/install-windows.ps1');
    expect(result.stdout.trim()).toBe('');
    expect(result.status).toBe(0);
  });

  it.runIf(pwshAvailable)('update.ps1 parses without errors', () => {
    const result = check('install/update.ps1');
    expect(result.stdout.trim()).toBe('');
    expect(result.status).toBe(0);
  });

  it.runIf(pwshAvailable)('windows-quickstart.ps1 parses without errors', () => {
    const result = check('install/windows-quickstart.ps1');
    expect(result.stdout.trim()).toBe('');
    expect(result.status).toBe(0);
  });

  /**
   * A REAL RUN, not a text scan. -DryRun is supposed to reach the end of the script having
   * changed nothing, and the first draft of this script did not: it printed what it would create
   * and then tried to `cd` into that folder anyway. A parse check cannot see that; running it can.
   *
   * The install folder is named explicitly so the assertion afterwards is about a path this test
   * owns, and the run must leave it absent.
   */
  /**
   * THE REGRESSION TEST for the compose file that docker refused. Renders the real function with a
   * deliberately poisoned time zone -- the exact shape a polluted success stream produced -- and
   * requires the written line to be a plain zone. A text scan cannot prove this; rendering can.
   */
  it.runIf(pwshAvailable)('windows-quickstart.ps1 writes a compose file with a clean TZ line', () => {
    const out = path.join(os.tmpdir(), `bt-compose-${process.pid}.yml`);
    const script = [
      "$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'install/windows-quickstart.ps1').Path, [ref]$null, [ref]$null)",
      '$fns = $ast.FindAll({$args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst]}, $true)',
      'Invoke-Expression (($fns | ForEach-Object { $_.Extent.Text }) -join [Environment]::NewLine)',
      "$DryRun = $false; $Registry = 'ghcr.io/vibelogiccode/budgettracker'; $Port = 3000",
      `Write-ComposeFile -Path '${out.replace(/\\/g, '\\\\')}' -Tag 'latest' -TimeZone 'C:\\Users\\someone\\docker-compose.yml and more UTC'`,
    ].join('; ');
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    const yaml = fs.readFileSync(out, 'utf8');
    fs.rmSync(out, { force: true });
    const tz = /^\s+TZ: "(.*)"$/m.exec(yaml);
    expect(tz).not.toBeNull();
    expect(tz![1]).toBe('UTC');
    // The escape that made docker refuse the file in the first place.
    expect(yaml).not.toContain('\\U');
  });

  it.runIf(pwshAvailable)('windows-quickstart.ps1 finishes a dry run without creating anything', () => {
    const target = path.join(os.tmpdir(), `bt-quickstart-dryrun-${process.pid}`);
    const result = spawnSync(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-File', 'install/windows-quickstart.ps1', '-DryRun', '-InstallDir', target],
      { cwd: root, encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('DRY RUN');
    expect(result.stdout).toContain('Budget Tracker is running.');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('declares the same flags as the shell installer', () => {
    const source = read('install/install-windows.ps1');
    for (const flag of ['Update', 'Uninstall', 'PurgeData', 'Load', 'DryRun', 'Port']) {
      expect(source).toContain(`$${flag}`);
    }
    expect(source).toMatch(/wsl/i);
    expect(source).toMatch(/Docker Desktop/i);
  });

  it('update.ps1 mirrors the shell updater: manual-only, semver-safe, rollback', () => {
    const source = read('install/update.ps1');
    for (const flag of ['DryRun', 'SkipGit', 'NoDeps', 'NoPull']) {
      expect(source).toContain(`$${flag}`);
    }
    expect(source).toMatch(/manual only/i);
    expect(source).toMatch(/Settings -> About/);
    expect(source).toMatch(/build-from-\s*source/i);
    expect(source).toContain('node:22-bookworm-slim');
    expect(source).toContain('npm');
    expect(source).toMatch(/PATCH AND MINOR ONLY/i);
    expect(source).toContain('budget-tracker:previous');
    expect(source).toContain('Invoke-Rollback');
    expect(source).toContain('/api/health');
    expect(source).not.toMatch(/Remove-Item.*data/i);
  });

  it('update.ps1 checks health via docker inspect, never a hardcoded host port', () => {
    const source = read('install/update.ps1');
    expect(source).not.toMatch(/127\.0\.0\.1:3000/);
    expect(source).not.toMatch(/\$HealthUrl/);
    expect(source).toContain("docker inspect --format '{{.State.Health.Status}}' $Service");
  });

  it('update.ps1 guards the rollback tag so a missing rollback image bails instead of throwing past the diagnostics', () => {
    const source = read('install/update.ps1');
    expect(source).toMatch(/No rollback point exists/i);
    // The guard (docker image inspect) must appear before the tag Invoke-Step call.
    expect(source.indexOf('docker image inspect $RollbackImage')).toBeLessThan(
      source.indexOf("Invoke-Step 'docker' @('tag', $RollbackImage, $Image)"),
    );
    expect(source).toContain('Write-DirtyTreeWarning');
    expect(source).toMatch(/git checkout -- package\.json package-lock\.json|git stash/i);
  });

  it('install-windows.ps1 removes a stale port override when re-run without -Port', () => {
    const source = read('install/install-windows.ps1');
    expect(source).toContain('$OverrideFile');
    expect(source).toMatch(/removing the port override/i);
    expect(source).toContain('Get-EffectivePort');
  });

  it('install-windows.ps1 does not print a success banner or exit 0 when the health wait fails', () => {
    const source = read('install/install-windows.ps1');
    expect(source).toContain('Show-FailureBanner');
    expect(source).toMatch(/if \(Wait-Healthy -EffectivePort \$effectivePort\) \{/);
  });

  it('install-windows.ps1 only reports "Data deleted." when a deletion actually happened', () => {
    const source = read('install/install-windows.ps1');
    // "Data deleted." must be reachable only through the branch that ran
    // Remove-Item and then verified the path is really gone -- not unconditionally.
    expect(source).toMatch(/Test-Path \$dataPath[\s\S]{0,80}Write-Warn|if \(Test-Path \$dataPath\) \{\s*Write-Warn/);
    expect(source).not.toMatch(/Remove-Item -Recurse -Force \$dataPath -ErrorAction SilentlyContinue\s*\n\s*Write-Info 'Data deleted\.'/);
  });
});

describe('install/synology-compose.yml', () => {
  const compose = read('install/synology-compose.yml');
  const original = read('docker-compose.yml');

  it('keeps every hardening setting from the main compose file', () => {
    for (const needle of ['read_only: true', 'tmpfs:', '/tmp', 'cap_drop:', 'no-new-privileges:true', 'healthcheck:', '/api/health']) {
      expect(compose).toContain(needle);
      expect(original).toContain(needle);
    }
  });

  it('uses the same service, image and container names', () => {
    expect(compose).toContain('budget-tracker');
    expect(compose).toContain('budget-tracker:latest');
  });

  it('ships SECRET_KEY commented out as an optional override, because Container Manager has no .env', () => {
    expect(compose).toMatch(/#\s*SECRET_KEY:/);
    expect(compose).not.toMatch(/^\s*SECRET_KEY:/m);
    expect(compose).not.toContain('${SECRET_KEY');
  });

  it('does not tell the reader to uncomment a second, already-active image line (fold b)', () => {
    // There is exactly one "image: budget-tracker:latest" line -- Option B's
    // instruction is only to comment out "build: .", never to "uncomment"
    // anything, since the image line is unconditionally active already.
    const imageLines = compose.match(/^\s*image: budget-tracker:latest\s*$/gm) ?? [];
    expect(imageLines.length).toBe(1);
    expect(compose).not.toMatch(/uncomment the next line/i);
  });
});

describe('INSTALL.md', () => {
  const install = read('INSTALL.md');

  it('has a prerequisite matrix with the architectures, RAM and port', () => {
    expect(install).toMatch(/x86_64|amd64/i);
    expect(install).toMatch(/arm64|aarch64/i);
    expect(install).toMatch(/1 GB/i);
    expect(install).toContain('3000');
  });

  it('has a quick start per platform', () => {
    for (const heading of ['Linux', 'Windows', 'Synology', 'Raspberry Pi', 'macOS']) {
      expect(install).toContain(heading);
    }
  });

  it('covers the Raspberry Pi requirements from the spec', () => {
    expect(install).toMatch(/64-bit Raspberry Pi OS/i);
    expect(install).toMatch(/Pi 4/);
    expect(install).toMatch(/2 GB/);
    expect(install).toMatch(/4 GB/);
    expect(install).toContain('--load');
  });

  it('covers update, uninstall and restore', () => {
    expect(install).toContain('--update');
    expect(install).toContain('--uninstall');
    expect(install).toContain('--purge-data');
    expect(install).toMatch(/restore/i);
    expect(install).toContain('-wal');
    expect(install).toContain('-shm');
  });

  it('describes the build-from-source update flow as manual-only with rollback', () => {
    // MUST-16.9: re-scoped. INSTALL.md now covers BOTH paths, and the manual-only claim is
    // true of exactly one of them; asserting it against the whole document would make the
    // prebuilt-image section unwritable.
    const start = install.indexOf('## Updating a build-from-source install');
    expect(start).toBeGreaterThan(-1);
    const section = install.slice(start);
    expect(section).toMatch(/Updates are manual/i);
    expect(section).toMatch(/patch and minor/i);
    expect(section).toMatch(/rolls back automatically|auto-?rollback/i);
    expect(section).toContain('budget-tracker:previous');
    expect(section).toContain('--no-deps');
  });

  it('MUST-16.9: a short prebuilt-image section above it covers the opt-in in-app check', () => {
    const prebuilt = install.indexOf('## Updating a prebuilt-image install');
    expect(prebuilt).toBeGreaterThan(-1);
    expect(prebuilt).toBeLessThan(install.indexOf('## Updating a build-from-source install'));
    expect(install.slice(prebuilt)).toMatch(/Settings -> Advanced -> Updates/);
    expect(install.slice(prebuilt)).toMatch(/off until|opt-in/i);
  });

  it('has the four required FAQ entries', () => {
    expect(install).toMatch(/port .*(in use|already)/i);
    expect(install).toMatch(/permission/i);
    expect(install).toMatch(/forgot (your |the )?password/i);
    expect(install).toMatch(/forgot (your |the )?SECRET_KEY/i);
  });

  it('documents the rescue script invocation', () => {
    expect(install).toContain('reset-admin-password.ts');
    expect(install).toContain('docker compose exec');
  });

  it('explains that backups may live on a NAS mount but the database may not', () => {
    expect(install).toContain('Keeping backups on a separate NAS');
    // The rule has to be stated as a rule, not implied by an example.
    expect(install).toMatch(/must stay on local disk/i);
    expect(install).toMatch(/NFS/);
    expect(install).toMatch(/SMB/);
    expect(install).toContain('VACUUM INTO');
    // Both offered patterns: the compose second-volume mapping and the rsync job.
    expect(install).toContain('/mnt/nas/budget-backups:/data/backups');
    expect(install).toContain('./data:/data');
    expect(install).toMatch(/rsync/);
    // ...and the FAQ answers the same question where people will actually look.
    expect(install).toMatch(/### Can I keep the data on my other NAS/);
  });

  it('gives no-SSH Synology users a way to run the rescue script (m5)', () => {
    expect(install).toMatch(/Container Manager/);
    expect(install).toMatch(/Terminal/);
    expect(install).toMatch(/node --experimental-strip-types scripts\/reset-admin-password\.ts/);
  });

  it('describes the SECRET_KEY-loss recovery accurately: recovery codes survive, --clear-mfa is the escape hatch (C2)', () => {
    const section = install.slice(install.indexOf('### I forgot / lost my SECRET_KEY'));
    expect(section).toMatch(/recovery code/i);
    expect(section).toMatch(/SHA-256/);
    expect(section).toContain('--clear-mfa');
    // The old false claim: the password reset alone does NOT bypass two-factor.
    expect(install).not.toMatch(/bypasses two-factor/i);
    expect(install).toMatch(/does not touch two-factor authentication/i);
  });

  it('MUST-5.7: the SECRET_KEY consequence list names the new notification credentials', () => {
    for (const doc of ['README.md', 'INSTALL.md']) {
      const source = read(doc);
      expect(source).toMatch(/SMTP password/i);
      expect(source).toMatch(/bot token/i);
    }
  });

  it('MUST-9.5: the no-runtime-network-calls claim names notifications as a second opt-in exception', () => {
    for (const doc of ['README.md', 'INSTALL.md']) {
      const source = read(doc);
      expect(source).toMatch(/opt-in/i);
      expect(source).toMatch(/api\.telegram\.org/);
    }
  });

  it('v1.64.0: both docs count four opt-in exceptions and name the LAN-only local AI helper', () => {
    for (const doc of ['README.md', 'INSTALL.md']) {
      const source = read(doc).replace(/\s+/g, ' ');
      expect(source, doc).toMatch(/local AI/);
      expect(source, doc).toMatch(/your own network/);
      expect(source, doc).toMatch(/beyond four opt-in exceptions/);
      expect(source, doc).not.toMatch(/three opt-in exceptions/);
    }
  });

  it('has a cross-origin FAQ entry naming TRUST_PROXY and X-Forwarded-Host (m4)', () => {
    expect(install).toMatch(/Cross-origin request rejected/);
    expect(install).toContain('TRUST_PROXY');
    expect(install).toContain('X-Forwarded-Host');
    const readme = read('README.md');
    expect(readme).toMatch(/Cross-origin request rejected/);
    expect(readme).toContain('X-Forwarded-Host');
  });

  it('leads with the prebuilt GHCR image and still documents building from source', () => {
    expect(install).toContain('GHCR');
    expect(install).toContain('synology-compose-pull.yml');
    expect(install.indexOf('Quick start — prebuilt image')).toBeLessThan(
      install.indexOf('## Prerequisites'),
    );
    expect(install).toMatch(/build from source/i);
  });

  it('has a manual QA checklist', () => {
    expect(install).toMatch(/QA checklist/i);
  });
});

describe('docs/INSTALL-SYNOLOGY.md', () => {
  const synology = read('docs/INSTALL-SYNOLOGY.md');

  it('walks through Container Manager without requiring SSH', () => {
    expect(synology).toContain('Container Manager');
    expect(synology).toContain('Project');
    expect(synology).toContain('File Station');
    expect(synology).toMatch(/no ssh|without ssh/i);
  });

  it('is a numbered click-by-click walkthrough that ends at a URL', () => {
    expect(synology).toMatch(/^1\./m);
    expect(synology).toMatch(/^10\./m);
    expect(synology).toContain(':3000');
  });

  it('tells the reader SECRET_KEY is optional and where to set it if they want to', () => {
    expect(synology).toMatch(/optional/i);
    expect(synology).toContain('secret.key');
    expect(synology).toContain('synology-compose.yml');
  });

  it('makes the data folder writable before the first start, in File Station (I1)', () => {
    const permissionStep = synology.slice(synology.indexOf('2. '), synology.indexOf('3. '));
    expect(permissionStep).toMatch(/File Station/);
    expect(permissionStep).toMatch(/Propert/i);
    expect(permissionStep).toMatch(/Permission/);
    expect(permissionStep).toMatch(/Read\/Write/);
    expect(permissionStep).toMatch(/uid 1000/);
    // It has to come before the project is created and started. Scoped to AFTER
    // '## Option B' (the numbered walkthrough): the unscoped whole-document indexOf() pair
    // was a false pass -- 'Read/Write' and 'Create the Project' both also appear earlier, in
    // Option A's prose overview, in an order that happens to agree by coincidence. That
    // scoping proved nothing about the numbered steps this test is actually about.
    const walkthrough = synology.slice(synology.indexOf('## Option B'));
    expect(walkthrough.indexOf('Read/Write')).toBeLessThan(walkthrough.indexOf('Create the Project'));
  });

  it('names BOTH restart-loop causes and points at /api/health to tell them apart (I1)', () => {
    const troubleshooting = synology.slice(synology.indexOf('Check it started'), synology.indexOf('Open the app'));
    expect(troubleshooting).toMatch(/writable|permission/i);
    expect(troubleshooting).toMatch(/SECRET_KEY/);
    expect(troubleshooting).toContain('/api/health');
    expect(troubleshooting).toContain('dataDir');
    expect(troubleshooting).toContain('db');
  });
});

describe('README pointer', () => {
  it('points at INSTALL.md near the top', () => {
    const readme = readPlain('README.md');
    expect(readme).toContain('INSTALL.md');
    expect(readme.indexOf('INSTALL.md')).toBeLessThan(1500);
  });
});

describe('Dockerfile carries the rescue script', () => {
  it('copies scripts/ into the runtime stage', () => {
    const dockerfile = read('Dockerfile');
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('FROM node:22-bookworm-slim AS runner'));
    expect(runtime).toMatch(/COPY .*\/app\/scripts \.\/scripts/);
  });
});

/** Recursively collects every ".ts"/".tsx" file under dir — a Node walk so this is meaningful with or without ripgrep on PATH. */
function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strips block comments then line comments, so a prose mention of "fetch()"
 * inside a doc comment doesn't false-positive as a real call site (this is
 * not a full TS parser, just enough to tell code from commentary). The `//`
 * strip requires a non-colon before it so `https://` URLs inside a string
 * aren't truncated mid-line.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * True when 'use client' is the file's directive prologue (the actual Next.js
 * rule: it must be the first statement, before any import). A Server
 * Component .tsx (a page.tsx with no directive) still renders server-side —
 * a fetch() there is exactly what this invariant exists to catch, so it must
 * NOT be exempted just because the file is a .tsx.
 */
function isClientComponent(source: string): boolean {
  const withoutBom = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const prologue = withoutBom.trimStart().slice(0, 20);
  return /^['"]use client['"]/.test(prologue);
}

describe('the app makes no network call unless SimpleFIN is configured', () => {
  it('every real (non-comment) fetch() call site is either the SimpleFIN client or inside a client component', () => {
    // Client components (files whose directive prologue is 'use client') make
    // browser-initiated, same-origin fetch()es on user interaction — out of
    // scope for "the app calls out on its own". Everything else (Server
    // Components included — a page.tsx has no 'use client' and still renders
    // server-side) must route through the one allowed server-side call site.
    const srcRoot = path.join(root, 'src');
    const allowedFiles = [
      path.join(srcRoot, 'lib', 'simplefin', 'client.ts'),
      // v1.3.0: the second opt-in egress exception (notifications spec MUST-9.5).
      // Dormant until configured, two destinations, both chosen by the user.
      // email.ts and send/index.ts have no fetch() call site of their own, so only
      // telegram.ts needs listing. The tighter invariant — exactly two fetch sites,
      // both in send/telegram.ts, and one URL literal — will live in
      // tests/ops/notify-egress.test.ts (MUST-9.4), added by a later task.
      path.join(srcRoot, 'lib', 'notify', 'send', 'telegram.ts'),
      // v1.3.1: the third opt-in egress exception (update spec MUST-8.1). Dormant until an
      // admin presses Enable update checks; one host, two pinned endpoints, no auth.
      path.join(srcRoot, 'lib', 'update', 'github.ts'),
      // v1.3.1: NOT an internet destination (update spec MUST-8.2). A compose service name on
      // the project's private bridge network, with assertWatchtowerUrl refusing every public
      // host structurally -- the same category as the healthcheck's 127.0.0.1 call.
      path.join(srcRoot, 'lib', 'update', 'watchtower.ts'),
    ];
    const offenders: string[] = [];
    const clientComponentHits: string[] = [];
    for (const file of walkTsFiles(srcRoot)) {
      const raw = fs.readFileSync(file, 'utf8');
      const stripped = stripComments(raw);
      if (!/\bfetch\s*\(/.test(stripped)) continue;

      if (allowedFiles.includes(file)) continue;
      if (isClientComponent(raw)) {
        clientComponentHits.push(path.relative(root, file));
        continue;
      }
      offenders.push(path.relative(root, file));
    }

    expect(offenders).toEqual([]);
    // Proves rule (b) is doing real work, not just a name-list of the known
    // sites: every fetch()-calling file that isn't the allowed one must have
    // been exempted BECAUSE it declared 'use client', not by coincidence.
    expect(clientComponentHits.length).toBeGreaterThan(0);
  });

  it('the scheduler only ever syncs through the explicit, opt-in auto-sync gate (Task 8, design ruling 7)', () => {
    // Superseded assertion (pre-v1.7.0): this used to assert scheduler.ts never mentioned
    // SimpleFIN at all -- sync was 100% manual, full stop. The reported v1.7.0 design ruling 7
    // deliberately adds a user-selectable auto-sync cadence (off by default: absence of the
    // simplefin_auto_sync setting means off, the same discipline as every other gate in this
    // file). The invariant this describe block actually cares about -- "no network call
    // unless SimpleFIN is configured" -- still holds: runSimplefinTick calls runSync(), which
    // reaches the network ONLY through simplefin/client.ts, the one allowed fetch() call site
    // proven by the sibling test above, and only after the settings-table opt-in gate passes.
    // The full behavioral proof (off by default, an invalid stored value also means off,
    // budget/connection checks, single-flight) lives in tests/lib/scheduler-simplefin.test.ts;
    // this stays a structural guard that the sync call site cannot quietly become unconditional.
    const scheduler = read('src/lib/scheduler.ts');
    const runSyncCallSites = scheduler.match(/\brunSync\(/g) ?? [];
    expect(runSyncCallSites).toHaveLength(1);
    expect(scheduler).toMatch(/async function runAutoSimplefinSync[\s\S]*?\brunSync\(/);
    expect(scheduler).toContain('getSetting(SETTING_AUTO_SYNC)');
    expect(scheduler).toMatch(/if \(stored === null \|\| !isAutoSyncInterval\(stored\)\) return;/);
  });
});

describe('v1.12.1: INSTALL.md says what a backup archive really contains (item BE / SEC-8)', () => {
  const install = read('INSTALL.md');

  it('names the password hashes and the encryption advice', () => {
    const section = install.slice(install.indexOf('## Restoring from a backup'), install.indexOf('### If the app will not start'));
    expect(section).toMatch(/password hash/i);
    expect(section).toMatch(/encrypted/i);
  });

  it('names secret.key and what does not come back without it', () => {
    const section = install.slice(install.indexOf('## Restoring from a backup'), install.indexOf('### If the app will not start'));
    expect(section).toContain('secret.key');
    expect(section).toMatch(/will not bring those settings back/i);
  });
});

// v1.58.1: compose passes only the variables it names, so SETUP_TOKEN set in `.env` reaches the
// app only where the environment block lists it. Unset, it arrives empty and the app ignores it.
describe('v1.58.1: SETUP_TOKEN reaches the container from .env', () => {
  it('is listed, empty when unset, in every compose file that reads .env', () => {
    expect(read('docker-compose.yml')).toMatch(/^ {6}SETUP_TOKEN: \$\{SETUP_TOKEN:-\}\r?$/m);
    expect(read('install/synology-compose-pull.yml')).toMatch(/^ {6}SETUP_TOKEN: "\$\{SETUP_TOKEN:-\}"\r?$/m);
    const quickstart = read('install/windows-quickstart.ps1');
    const start = quickstart.indexOf('$yaml = @"');
    const yaml = quickstart.slice(start, quickstart.indexOf('"@', start + 10));
    // The backtick keeps PowerShell from expanding it, so the written file holds the compose variable.
    expect(yaml).toMatch(/^ {6}SETUP_TOKEN: "`\$\{SETUP_TOKEN:-\}"\r?$/m);
  });
});
