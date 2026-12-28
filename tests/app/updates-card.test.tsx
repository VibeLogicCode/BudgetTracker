// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UpdatesClient, type UpdatesViewProps } from '@/app/(app)/settings/updates-client';
import { RESTART_NOTICE_KEY } from '@/lib/update/restart-notice';
import { GITHUB_INTERACTIVE_TIMEOUT_MS, timeoutSeconds } from '@/lib/update/timeouts';
import {
  applyUpdateAction,
  checkForUpdateNowAction,
  dismissPackUpdateAction,
  dismissUpdateAction,
  enableUpdateChecksAction,
  reviewUpdateAction,
  setAutoApplyAction,
} from '@/app/(app)/settings/actions';

vi.mock('@/app/(app)/settings/actions', () => ({
  enableUpdateChecksAction: vi.fn(async () => ({})),
  disableUpdateChecksAction: vi.fn(async () => ({})),
  setAutoApplyAction: vi.fn(async () => ({})),
  checkForUpdateNowAction: vi.fn(async () => ({})),
  reviewUpdateAction: vi.fn(async () => ({})),
  applyUpdateAction: vi.fn(async () => ({})),
  dismissUpdateAction: vi.fn(async () => ({})),
  dismissPackUpdateAction: vi.fn(async () => ({})),
}));

afterEach(cleanup);

/**
 * Clicking (not just submitting the form directly) matters for "Review and update": its
 * onClick opens the review panel at urgent priority, separate from the form's own action.
 */
function submit(label: string): void {
  fireEvent.click(screen.getByText(label));
}

const base: UpdatesViewProps = {
  currentVersion: '1.3.1',
  enabled: true,
  autoApply: true,
  lastCheckedAt: '2026-08-18T09:30:00.000Z',
  lastSuccessAt: '2026-08-18T09:30:00.000Z',
  lastCheckError: null,
  latestVersion: null,
  latestPublishedAt: null,
  dismissedVersion: null,
  lastAppliedAt: null,
  lastApplyError: null,
  applyRequestedVersion: null,
  applyRequestedAt: null,
  severity: 'none',
  canApplyInApp: true,
  legacyToken: false,
  watchtowerError: null,
  canadianPackUpdate: null,
};

describe('MUST-9.3: the off state', () => {
  it('renders the verbatim copy and exactly one button', () => {
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} />);
    expect(screen.getByRole('heading', { name: 'Update checks are off' })).toBeTruthy();
    expect(screen.getByText('This is version 1.3.1.')).toBeTruthy();
    expect(
      screen.getByText(/It sends the version you run and nothing else/),
    ).toBeTruthy();
    expect(screen.getByText(/For a major version you are shown what changed and asked first/)).toBeTruthy();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button').textContent).toContain('Turn on update checks');
  });
});

describe('MUST-9.4: the on state', () => {
  it('shows Up to date, the timestamp in iso.slice(0,16) form, and the three controls', () => {
    render(<UpdatesClient {...base} />);
    expect(screen.getByText('Up to date (v1.3.1)')).toBeTruthy();
    expect(screen.getByText(/Last checked 2026-08-18 09:30/)).toBeTruthy();
    for (const label of ['Check now', 'Install small updates automatically', 'Turn off update checks']) {
      expect(screen.getByText(new RegExp(label))).toBeTruthy();
    }
    expect(screen.queryByText('Update now')).toBeNull();
  });

  it('renders Never when nothing has been checked yet', () => {
    render(<UpdatesClient {...base} lastCheckedAt={null} />);
    expect(screen.getByText(/Last checked Never/)).toBeTruthy();
  });

  it.each([
    ['patch', 'Patch update', 'Update now'],
    ['minor', 'Minor update', 'Update now'],
    ['major', 'Major update', 'Review and update'],
  ] as const)('%s offers the right badge and primary control', (severity, badge, control) => {
    render(<UpdatesClient {...base} severity={severity} latestVersion="1.4.0" />);
    expect(screen.getByText('Version 1.4.0 is available')).toBeTruthy();
    expect(screen.getByText(badge)).toBeTruthy();
    expect(screen.getByText(control)).toBeTruthy();
    expect(screen.getByText('Not now')).toBeTruthy();
  });

  it('adds one line on what to check when GitHub could not be reached', () => {
    const help = 'Check that the server can look up api.github.com and make outbound HTTPS connections.';
    render(<UpdatesClient {...base} lastCheckError="Couldn't reach GitHub: DNS lookup failed (ENOTFOUND)." />);
    expect(screen.getByText(help)).toBeTruthy();
    cleanup();
    render(<UpdatesClient {...base} lastCheckError="GitHub returned 500." />);
    expect(screen.queryByText(help)).toBeNull();
  });

  it('surfaces a check error and an apply error in error notices', () => {
    render(<UpdatesClient {...base} lastCheckError="GitHub returned 500." lastApplyError="Watchtower said no." />);
    expect(screen.getByText('GitHub returned 500.')).toBeTruthy();
    expect(screen.getByText('Watchtower said no.')).toBeTruthy();
  });

  it('MUST-5.9: a dismissed version collapses to the status line and a Show again control', () => {
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" dismissedVersion="1.4.0" />);
    expect(screen.getByText('Version 1.4.0 is available — you chose to skip it for now.')).toBeTruthy();
    expect(screen.getByText('Show again')).toBeTruthy();
    expect(screen.queryByText('Update now')).toBeNull();
  });

  // Review fix (MED): pins the carried property — a major severity must NEVER render a bare
  // apply control, panel open or closed. Only the it.each's own control assertion was
  // checked before; this rules out "Update now" or a stray "Install ..." slipping in.
  it('MUST-9.5: a major severity never renders a bare apply control while the panel is closed', () => {
    render(<UpdatesClient {...base} severity="major" latestVersion="1.4.0" />);
    expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Install /i })).toBeNull();
  });
});

describe('MUST-7.8 / MUST-7.9: no apply path', () => {
  it('renders the fallback copy and NO apply button anywhere — absent, not disabled', () => {
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" canApplyInApp={false} />);
    expect(screen.getByText('This install updates by hand.')).toBeTruthy();
    expect(screen.getByText(/Both scripts tag a rollback point first/)).toBeTruthy();
    expect(screen.getByText('install/synology-compose-pull.yml')).toBeTruthy();
    expect(screen.queryByText('Update now')).toBeNull();
    expect(screen.queryByText('Review and update')).toBeNull();
    // MUST-11.6's rule, applied here too: no address on the page is clickable.
    expect(document.querySelectorAll('a[href]')).toHaveLength(0);
  });

  it('MUST-8.7: a malformed WATCHTOWER_URL is reported, not swallowed', () => {
    render(
      <UpdatesClient
        {...base}
        canApplyInApp={false}
        watchtowerError="The WATCHTOWER_URL in your compose file is not a valid internal address."
      />,
    );
    expect(screen.getByText('The WATCHTOWER_URL in your compose file is not a valid internal address.')).toBeTruthy();
  });
});

describe('MUST-9.6 / review fix (MED): the review fetch has an honest pending state', () => {
  it('shows a pending line, not the failure sentence, while the request is in flight; the failure sentence only once it settles without a release', async () => {
    let resolveReview!: (value: { version: string }) => void;
    vi.mocked(reviewUpdateAction).mockImplementationOnce(
      () => new Promise((resolve) => { resolveReview = resolve; }),
    );

    render(<UpdatesClient {...base} severity="major" latestVersion="1.4.0" />);
    submit('Review and update');

    await waitFor(() => expect(screen.getByText('Fetching release notes…')).toBeTruthy());
    expect(screen.queryByText(/could not be fetched/)).toBeNull();

    resolveReview({ version: '1.4.0' });

    await waitFor(() => expect(screen.getByText(/could not be fetched/)).toBeTruthy());
    expect(screen.queryByText('Fetching release notes…')).toBeNull();
    // MUST-9.6: the confirm button is still offered even though the notes never arrived.
    expect(screen.getByText('Install 1.4.0')).toBeTruthy();
  });
});

describe('MUST-4.8 / MUST-9.5: remote changelog markup renders as literal text', () => {
  it('a bullet containing raw HTML is shown as characters, never interpreted', async () => {
    vi.mocked(reviewUpdateAction).mockResolvedValueOnce({
      version: '1.4.0',
      release: {
        heading: '[1.4.0] - 2026-08-18',
        notes: [],
        groups: [{ title: 'Added', items: ['<b>bold via HTML</b> should stay literal, only **this** renders bold'] }],
      },
    });

    const { container } = render(<UpdatesClient {...base} severity="major" latestVersion="1.4.0" />);
    submit('Review and update');

    await waitFor(() => expect(container.textContent).toContain('should stay literal'));
    // The full literal string, angle brackets and all — no HTML was parsed out of it.
    expect(container.textContent).toContain('<b>bold via HTML</b> should stay literal, only this renders bold');
    // No <b> tag was ever created from the raw markup — React escaped it as text.
    expect(container.querySelector('b')).toBeNull();
    // The renderer's own inline form (**...**) still works on the same string.
    const bold = Array.from(container.querySelectorAll('strong')).find((el) => el.textContent === 'this');
    expect(bold).toBeTruthy();
  });
});

describe('M-7 (2026-09-02 review): duplicate group titles in one release do not collide on key', () => {
  it('renders both same-titled groups without a React duplicate-key warning', async () => {
    vi.mocked(reviewUpdateAction).mockResolvedValueOnce({
      version: '1.4.0',
      release: {
        heading: '[1.4.0] - 2026-08-18',
        notes: [],
        groups: [
          { title: 'Added', items: ['first Added bullet'] },
          { title: 'Added', items: ['second Added bullet'] },
        ],
      },
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<UpdatesClient {...base} severity="major" latestVersion="1.4.0" />);
    submit('Review and update');

    await waitFor(() => expect(container.textContent).toContain('second Added bullet'));
    expect(container.textContent).toContain('first Added bullet');
    for (const call of errorSpy.mock.calls) {
      expect(String(call[0])).not.toMatch(/same key/);
    }
    errorSpy.mockRestore();
  });
});

describe("MUST-9.8: the two apply outcomes render their exact sentences", () => {
  it('the accepted sentence is shown verbatim', async () => {
    vi.mocked(applyUpdateAction).mockResolvedValueOnce({
      message: 'Update requested. Watchtower is pulling 1.4.0 and will restart this app in a moment. Reload this page in a minute or two.',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    submit('Update now');
    await waitFor(() =>
      expect(
        screen.getByText(
          'Update requested. Watchtower is pulling 1.4.0 and will restart this app in a moment. Reload this page in a minute or two.',
        ),
      ).toBeTruthy(),
    );
  });

  it('the accepted-unconfirmed sentence is shown verbatim', async () => {
    vi.mocked(applyUpdateAction).mockResolvedValueOnce({
      message:
        'Update requested. This app is being replaced right now, so it could not wait for a reply. Reload this page in a minute or two — the version at the bottom of this card will tell you whether it worked.',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    submit('Update now');
    await waitFor(() =>
      expect(
        screen.getByText(
          'Update requested. This app is being replaced right now, so it could not wait for a reply. Reload this page in a minute or two — the version at the bottom of this card will tell you whether it worked.',
        ),
      ).toBeTruthy(),
    );
  });
});

describe('MUST-7.3: the card never receives a token', () => {
  it('the props type carries canApplyInApp and no credential field', () => {
    const keys = Object.keys(base);
    expect(keys).toContain('canApplyInApp');
    // v1.59.1: legacyToken is the one key that names a token, and it is a boolean -- whether the
    // shared default is in use, never any part of a value.
    expect(keys.filter((key) => key.toLowerCase().includes('token'))).toEqual(['legacyToken']);
    expect(typeof base.legacyToken).toBe('boolean');
    expect(JSON.stringify(base).toLowerCase()).not.toContain('bearer');
  });
});

describe('backlog item 17 / Part 4: the preset-pack update notice', () => {
  it('is absent when no pack update is pending', () => {
    render(<UpdatesClient {...base} />);
    expect(screen.queryByText('Preset rules: an update is available')).toBeNull();
  });

  it('shows both versions and a link to the merchant-rules page when one is pending', () => {
    const { container } = render(<UpdatesClient {...base} canadianPackUpdate={{ installedVersion: 1, bundledVersion: 2 }} />);
    expect(screen.getByText('Preset rules: an update is available')).toBeTruthy();
    expect(container.textContent).toContain('You have version 1 of the Canadian store rules; version 2 is ready');
    const link = screen.getByRole('link', { name: /See the change under Remembered rules/ });
    expect(link.getAttribute('href')).toBe('/settings/merchant-rules');
  });

  it('still shows the pack notice even when app update checks are off', () => {
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} canadianPackUpdate={{ installedVersion: 1, bundledVersion: 2 }} />);
    expect(screen.getByText('Preset rules: an update is available')).toBeTruthy();
  });

  /**
   * UP-3. The notice is correct and the link is the only honest place to act (applying a pack
   * needs the diff-and-confirm screen), but a notice with no way to put it down turns every
   * app update into homework. "Not now" dismisses THIS bundled version only -- the server half
   * (dismissCanadianPackUpdate, src/lib/canadian-pack.ts) stores the version, so a later pack
   * asks again.
   */
  it('UP-3: offers Not now, and posts the bundled version to dismissPackUpdateAction', async () => {
    render(<UpdatesClient {...base} canadianPackUpdate={{ installedVersion: 1, bundledVersion: 2 }} />);
    submit('Not now');
    await waitFor(() => expect(dismissPackUpdateAction).toHaveBeenCalled());
    const formData = vi.mocked(dismissPackUpdateAction).mock.calls[0]?.[1] as FormData;
    expect(formData.get('version')).toBe('2');
  });

  it('UP-3: hides the notice once the action reports it dismissed, without waiting for new props', async () => {
    vi.mocked(dismissPackUpdateAction).mockResolvedValueOnce({ dismissedPackVersion: 2 });
    render(<UpdatesClient {...base} canadianPackUpdate={{ installedVersion: 1, bundledVersion: 2 }} />);
    submit('Not now');
    await waitFor(() => expect(screen.queryByText('Preset rules: an update is available')).toBeNull());
  });
});

describe('UP-3: the server half of the pack notice', () => {
  /**
   * A source assertion, in the idiom of "item H" below, because updates-card.tsx is an async
   * server component that reads the database: what is being pinned is that the card consults
   * noticeDismissed at all. Whether noticeDismissed is itself correct is proved against a real
   * database in tests/lib/canadian-pack.test.ts.
   */
  it('renders the notice only while the bundled version has not been dismissed', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/app/(app)/settings/updates-card.tsx'), 'utf8');
    expect(source).toContain('pack.updateAvailable && !pack.noticeDismissed');
  });
});

describe('item H: updates-client.tsx passes server actions to useActionState directly', () => {
  it('passes every server action to useActionState directly (item H)', () => {
    // The cause, asserted as source shape, because the symptom (stale props after Check now) is
    // not observable in jsdom: a closure defined in a 'use client' module is a CLIENT function,
    // so React never processes a server-action response for it and the router never refreshes.
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/app/(app)/settings/updates-client.tsx'),
      'utf8',
    );
    const wrapped = [...source.matchAll(/useActionState\(\s*async\s*\(/g)];
    // reviewUpdateAction is the one deliberate exception: it revalidates nothing and returns a
    // different state type (settings/actions.ts:280-284).
    expect(wrapped).toHaveLength(1);
  });

  it('shows the action\'s own message when nothing changed', async () => {
    vi.mocked(checkForUpdateNowAction).mockResolvedValueOnce({
      message: 'You are on the newest published version.',
    });
    render(<UpdatesClient {...base} />);
    submit('Check now');
    await waitFor(() => expect(screen.getByText('You are on the newest published version.')).toBeTruthy());
  });
});

describe('item 19: one error notice, cleared on success, never up to date after a failure', () => {
  it('shows a failed check once', async () => {
    vi.mocked(checkForUpdateNowAction).mockResolvedValueOnce({
      error: 'GitHub returned 500.',
      lastCheckError: 'GitHub returned 500.',
      lastCheckedAt: '2026-08-18T10:00:00.000Z',
    });
    render(<UpdatesClient {...base} lastCheckError="GitHub returned 500." />);
    submit('Check now');
    await waitFor(() => expect(vi.mocked(checkForUpdateNowAction)).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy());
    expect(screen.getAllByText('GitHub returned 500.')).toHaveLength(1);
  });

  it('clears the old error after a successful check', async () => {
    vi.mocked(checkForUpdateNowAction).mockResolvedValueOnce({
      message: 'You are on the newest published version.',
      lastCheckError: null,
      lastSuccessAt: '2026-08-18T10:00:00.000Z',
      lastCheckedAt: '2026-08-18T10:00:00.000Z',
    });
    render(<UpdatesClient {...base} lastCheckError="GitHub returned 500." />);
    expect(screen.getByText('GitHub returned 500.')).toBeTruthy();
    submit('Check now');
    await waitFor(() => expect(screen.getByText('You are on the newest published version.')).toBeTruthy());
    expect(screen.queryByText('GitHub returned 500.')).toBeNull();
    expect(screen.getByText('Up to date (v1.3.1)')).toBeTruthy();
  });

  it('says it could not check, never up to date, after a failure', () => {
    render(
      <UpdatesClient
        {...base}
        lastCheckError="GitHub returned 500."
        lastSuccessAt="2026-08-17T09:30:00.000Z"
      />,
    );
    expect(screen.getByText(/Could not check for updates/)).toBeTruthy();
    expect(screen.queryByText(/^Up to date/)).toBeNull();
    expect(screen.getByText(/Last successful check 2026-08-17 09:30/)).toBeTruthy();
    cleanup();
    render(<UpdatesClient {...base} lastCheckError="GitHub returned 500." lastSuccessAt={null} />);
    expect(screen.getByText(/No successful check yet/)).toBeTruthy();
    expect(screen.queryByText(/^Up to date/)).toBeNull();
  });
});

describe('Task 3d, symptom A: the client prefers the freshest action result over stale props', () => {
  it('Check now resolving a new version updates the header and offers Update now with NO prop change', async () => {
    // base is rendered as-is below -- props never change. Only checkForUpdateNowAction's OWN
    // resolved value (what actions.ts's checkForUpdateNowAction now returns after its write)
    // moves the UI. This is the bug: before the fix, offered/severity/dismissed were derived
    // from props alone, so this exact scenario left the header reading "Up to date" and no
    // Update now button until the page was reloaded by hand.
    vi.mocked(checkForUpdateNowAction).mockResolvedValueOnce({
      message: 'Version 9.9.9 is available.',
      latestVersion: '9.9.9',
      severity: 'minor',
      lastCheckedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} />);
    expect(screen.getByText('Up to date (v1.3.1)')).toBeTruthy();

    submit('Check now');

    await waitFor(() => expect(screen.getByText('Version 9.9.9 is available')).toBeTruthy());
    expect(screen.queryByText('Up to date (v1.3.1)')).toBeNull();
    expect(screen.getByText('Minor update')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Update now' })).toBeTruthy();
  });
});

describe('Task 3d, symptom B: the pending block replaces the apply buttons', () => {
  const NOW = new Date('2026-08-18T09:30:00.000Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('an apply requested 5 minutes ago hides Update now and the pending notice names the version', () => {
    const fiveMinutesAgo = new Date(NOW.getTime() - 5 * 60_000).toISOString();
    render(
      <UpdatesClient
        {...base}
        severity="minor"
        latestVersion="1.4.0"
        applyRequestedVersion="1.4.0"
        applyRequestedAt={fiveMinutesAgo}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    expect(screen.getByText(/Watchtower is pulling 1\.4\.0/)).toBeTruthy();
  });

  it('an apply requested 31 minutes ago no longer counts as pending — Update now is back', () => {
    const thirtyOneMinutesAgo = new Date(NOW.getTime() - 31 * 60_000).toISOString();
    render(
      <UpdatesClient
        {...base}
        severity="minor"
        latestVersion="1.4.0"
        applyRequestedVersion="1.4.0"
        applyRequestedAt={thirtyOneMinutesAgo}
      />,
    );
    expect(screen.getByRole('button', { name: 'Update now' })).toBeTruthy();
    expect(screen.queryByText(/Watchtower is pulling 1\.4\.0/)).toBeNull();
  });

  it('a pending request for a DIFFERENT version does not suppress the button for this one', () => {
    render(
      <UpdatesClient
        {...base}
        severity="minor"
        latestVersion="1.4.0"
        applyRequestedVersion="1.3.9"
        applyRequestedAt={new Date(NOW.getTime() - 5 * 60_000).toISOString()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Update now' })).toBeTruthy();
  });

  it('MUST-7.3: the pending notice never carries a token, only the version and a timestamp', () => {
    render(
      <UpdatesClient
        {...base}
        severity="minor"
        latestVersion="1.4.0"
        applyRequestedVersion="1.4.0"
        applyRequestedAt={new Date(NOW.getTime() - 5 * 60_000).toISOString()}
      />,
    );
    expect(document.body.textContent?.toLowerCase()).not.toContain('bearer');
    expect(document.body.textContent?.toLowerCase()).not.toContain('token');
  });
});

/**
 * v1.31.0 item M-3. Task 3d fixed the stale-props symptom for Check now and Update now only; the
 * other four update actions returned { message } alone and were still read from props on the next
 * render, so on an install where the props do not arrive they appeared to do nothing until a
 * manual reload. "Not now" was the visible one: `dismissed` came from props.dismissedVersion.
 *
 * Each test renders with props that NEVER change and moves the UI through the action's own
 * resolved value alone -- the same construction Task 3d's own symptom-A test uses.
 */
describe('item M-3: the other four update actions also hand back what they just wrote', () => {
  it('Not now hides the offer with NO prop change', async () => {
    vi.mocked(dismissUpdateAction).mockResolvedValueOnce({
      message: 'Skipping 1.4.0 for now. You will still be told when a newer version is published.',
      latestVersion: '1.4.0',
      severity: 'minor',
      dismissedVersion: '1.4.0',
      resolvedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    expect(screen.getByRole('button', { name: 'Not now' })).toBeTruthy();

    submit('Not now');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Show again' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
  });

  it('Enable update checks leaves the off state with NO prop change', async () => {
    vi.mocked(enableUpdateChecksAction).mockResolvedValueOnce({
      message: 'Update checks are on. This app will ask GitHub once a day whether a newer version is published.',
      enabled: true,
      severity: 'none',
      latestVersion: null,
      resolvedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} />);
    expect(screen.getByRole('button', { name: 'Turn on update checks' })).toBeTruthy();

    submit('Turn on update checks');

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Turn on update checks' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy();
  });

  it('ranks two action results by resolvedAt, not by the order resolveView lists them', async () => {
    // Enable wipes every `update.` key (MUST-3.4), so its payload's `latestVersion: null` is a
    // DEFINED value. Check runs afterwards and finds 9.9.9. Under the old fixed ordering the
    // enable result sat wherever it was listed and could beat the later, truer answer; the
    // resolvedAt stamps make the later write win regardless of listing order.
    vi.mocked(enableUpdateChecksAction).mockResolvedValueOnce({
      message: 'Update checks are on. This app will ask GitHub once a day whether a newer version is published.',
      enabled: true,
      latestVersion: null,
      severity: 'none',
      resolvedAt: '2026-08-18T09:35:00.000Z',
    });
    vi.mocked(checkForUpdateNowAction).mockResolvedValueOnce({
      message: 'Version 9.9.9 is available.',
      enabled: true,
      latestVersion: '9.9.9',
      severity: 'minor',
      resolvedAt: '2026-08-18T09:36:00.000Z',
    });
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} />);

    submit('Turn on update checks');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy());

    submit('Check now');
    await waitFor(() => expect(screen.getByText('Version 9.9.9 is available')).toBeTruthy());
    expect(screen.queryByText('Up to date (v1.3.1)')).toBeNull();
  });
});

/**
 * v1.31.0 item M-6. `pending` compares a wall-clock reading against a server-written timestamp,
 * and UpdatesClient is rendered on the SERVER for the initial HTML and again on hydration. While
 * it read Date.now() during render, a request landing within a few hundred milliseconds of
 * MUST-7.6's 30-minute boundary produced different markup on the two sides -- pending notice vs.
 * `Update now` -- which is a hydration mismatch. The window is narrow; the determinism is not
 * optional.
 *
 * The contract these two tests pin together: the SERVER render never depends on the clock, and the
 * pending state arrives from an effect afterwards. Before the fix the first test would have found
 * the pending sentence in the server HTML (the clock says pending) while a hydrating client a few
 * hundred ms later could compute the opposite.
 */
describe('item M-6: pending is not derived from the clock during the first render', () => {
  const NOW = new Date('2026-08-18T09:30:00.000Z');
  const fiveMinutesAgo = new Date(NOW.getTime() - 5 * 60_000).toISOString();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('the server render does not read the clock, at either side of the 30-minute boundary', () => {
    const props = {
      ...base,
      severity: 'minor' as const,
      latestVersion: '1.4.0',
      applyRequestedVersion: '1.4.0',
      applyRequestedAt: fiveMinutesAgo,
    };
    // Inside the 30-minute window by the clock, and 31 minutes outside it. Both server renders
    // must agree, because neither may read the clock at all.
    const inside = renderToStaticMarkup(<UpdatesClient {...props} />);
    vi.setSystemTime(new Date(NOW.getTime() + 31 * 60_000));
    const outside = renderToStaticMarkup(<UpdatesClient {...props} />);
    // Asserted on the two branch markers rather than on the whole markup: a whole-string compare
    // fails with two 2KB blobs a reader has to diff by eye, and these two strings are exactly what
    // the branch decides between.
    for (const html of [inside, outside]) {
      expect(html, 'the server render derived `pending` from the clock').not.toContain('Watchtower is pulling');
      expect(html, 'the server render derived `pending` from the clock').toContain('Update now');
    }
  });

  it('the pending notice arrives after the effect, on the client', () => {
    render(
      <UpdatesClient
        {...base}
        severity="minor"
        latestVersion="1.4.0"
        applyRequestedVersion="1.4.0"
        applyRequestedAt={fiveMinutesAgo}
      />,
    );
    // render() flushes effects, so by here the clock HAS been read -- on the client only.
    expect(screen.getByText(/Watchtower is pulling 1\.4\.0/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
  });
});
/**
 * v1.32.0 (UP-1). From the reported 58-second recording of a real v1.30.0 -> v1.31.0 update: the
 * button said "Working...", the line above it still said "Last checked" with a stamp from hours
 * earlier, and neither changed for long enough that they reloaded the page at about 22 seconds.
 * The update itself worked; what the app SAID while it worked did not.
 */
describe('UP-1: Check now says what it is doing, and the old stamp stops claiming to be current', () => {
  /** Resolves when the test says so, which is the only way to observe the in-flight render. */
  function heldCheck(): (state: Record<string, unknown>) => void {
    let release!: (state: Record<string, unknown>) => void;
    vi.mocked(checkForUpdateNowAction).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve as typeof release;
        }),
    );
    return (state) => release(state);
  }

  it('names GitHub and the budget while the request is in flight', async () => {
    const finish = heldCheck();
    render(<UpdatesClient {...base} />);
    expect(screen.getByText(/Last checked 2026-08-18 09:30/)).toBeTruthy();

    submit('Check now');

    await waitFor(() => expect(screen.getByText(/Asking GitHub for the newest published release/)).toBeTruthy());
    // The duration comes from the SAME constant AbortSignal.timeout() is handed, so the promise
    // on screen cannot outlive the budget behind it.
    expect(document.body.textContent).toContain(
      `it gives up after ${timeoutSeconds(GITHUB_INTERACTIVE_TIMEOUT_MS)} seconds`,
    );

    finish({ message: 'You are on the newest published version.' });
    await waitFor(() => expect(screen.getByText(/Last checked 2026-08-18 09:30/)).toBeTruthy());
  });

  it('the stale stamp is relabelled "Previously checked", never dropped and never left as "Last checked"', async () => {
    const finish = heldCheck();
    render(<UpdatesClient {...base} />);
    submit('Check now');

    await waitFor(() => expect(document.body.textContent).toContain('Previously checked 2026-08-18 09:30'));
    // The house rule -- show nothing rather than something false -- settled here by making the
    // sentence true. "Last checked" beside an in-flight check is the false half of it.
    expect(screen.queryByText(/Last checked/)).toBeNull();

    finish({ message: 'You are on the newest published version.' });
    await waitFor(() => expect(screen.getByText(/Last checked 2026-08-18 09:30/)).toBeTruthy());
    expect(document.body.textContent).not.toContain('Previously checked');
  });

  it('the button names the operation instead of the app-wide "Working...", and cannot be fired twice', async () => {
    const finish = heldCheck();
    render(<UpdatesClient {...base} />);
    expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy();

    submit('Check now');

    const button = await screen.findByRole('button', { name: 'Asking GitHub…' });
    expect(screen.queryByText('Working…')).toBeNull();
    // SubmitButton's double-submit protection is the disabled attribute; this button keeps it.
    expect((button as HTMLButtonElement).disabled).toBe(true);

    finish({ message: 'You are on the newest published version.' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy());
  });

  it('the line is a live region, so the change is announced and not only seen', () => {
    render(<UpdatesClient {...base} />);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toContain('Last checked');
  });

  it('only the CHECK pends this line -- saving a setting leaves the stamp alone', async () => {
    let release!: () => void;
    vi.mocked(setAutoApplyAction).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ message: 'Saved.' });
        }),
    );
    render(<UpdatesClient {...base} />);
    submit('Install small updates automatically');

    await waitFor(() => expect(screen.getByText(/Last checked 2026-08-18 09:30/)).toBeTruthy());
    expect(document.body.textContent).not.toContain('Asking GitHub');

    release();
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy());
  });

  it('Install small updates saves when it is ticked, and keeps what was chosen', async () => {
    vi.mocked(setAutoApplyAction).mockImplementationOnce(async (_prev, formData) => ({
      message: 'Saved.',
      autoApply: formData.get('autoApply') !== null,
      resolvedAt: '2026-08-18T10:00:00.000Z',
    }));
    render(<UpdatesClient {...base} />);
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Install small updates automatically' });
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy());
    expect(vi.mocked(setAutoApplyAction).mock.calls[0][1].get('autoApply')).toBeNull();
    expect(box.isConnected).toBe(true);
    expect(box.checked).toBe(false);
  });
});

/**
 * v1.32.0 (UP-2). The write half of the restart hint src/app/(app)/error.tsx reads -- see
 * tests/app/error-boundaries.test.tsx for the read half, and
 * tests/lib/update/restart-notice.test.ts for the rules in between.
 *
 * What matters here is WHICH outcomes arm it. An accepted apply is a restart the household
 * authorised; a refused one is a button press that did nothing, and arming on that would let a
 * rate-limited click suppress a genuine crash message for the next five minutes.
 */
describe('UP-2: an accepted apply arms the restart notice, a refused one does not', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => window.localStorage.clear());

  function stored(): { version: string; at: number } | null {
    const raw = window.localStorage.getItem(RESTART_NOTICE_KEY);
    return raw === null ? null : (JSON.parse(raw) as { version: string; at: number });
  }

  it('Update now, accepted: the version being installed is recorded with a stamp', async () => {
    vi.mocked(applyUpdateAction).mockResolvedValueOnce({
      message:
        'Update requested. Watchtower is pulling 1.4.0 and will restart this app in a moment. Reload this page in a minute or two.',
      applyRequestedVersion: '1.4.0',
      applyRequestedAt: '2026-08-18T09:35:00.000Z',
      resolvedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    submit('Update now');

    await waitFor(() => expect(stored()).not.toBeNull());
    expect(stored()!.version).toBe('1.4.0');
    expect(Number.isFinite(stored()!.at)).toBe(true);
  });

  it('accepted-unconfirmed arms it too -- the container died before it could answer, which is the case this exists for', async () => {
    vi.mocked(applyUpdateAction).mockResolvedValueOnce({
      message:
        'Update requested. This app is being replaced right now, so it could not wait for a reply. Reload this page in a minute or two.',
      applyRequestedVersion: '1.4.0',
      applyRequestedAt: '2026-08-18T09:35:00.000Z',
      resolvedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    submit('Update now');

    await waitFor(() => expect(stored()?.version).toBe('1.4.0'));
  });

  it('a rate-limited apply arms NOTHING -- a refused click is not a restart', async () => {
    vi.mocked(applyUpdateAction).mockResolvedValueOnce({
      error: 'Too many attempts. Try again in 12 minutes.',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    submit('Update now');

    await waitFor(() => expect(screen.getByText('Too many attempts. Try again in 12 minutes.')).toBeTruthy());
    expect(stored()).toBeNull();
  });

  it('a stale-version refusal arms nothing either, even though it reports a pending version', async () => {
    vi.mocked(applyUpdateAction).mockResolvedValueOnce({
      error: 'That version is no longer the one on offer. Check again.',
      applyRequestedVersion: '1.4.0',
      applyRequestedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} severity="minor" latestVersion="1.4.0" />);
    submit('Update now');

    await waitFor(() => expect(screen.getByText(/no longer the one on offer/)).toBeTruthy());
    expect(stored()).toBeNull();
  });

  it('merely rendering the card arms nothing, however the update state looks', () => {
    render(
      <UpdatesClient
        {...base}
        severity="minor"
        latestVersion="1.4.0"
        applyRequestedVersion="1.4.0"
        applyRequestedAt={new Date().toISOString()}
      />,
    );
    // `pending` is true here (the database says an apply is in flight) and the notice is on
    // screen -- but MUST-7.6's window is 30 minutes, so re-arming a five-minute restart hint on
    // every visit to Settings would let a long-dead apply speak for a fresh crash.
    expect(screen.getByText(/Watchtower is pulling 1\.4\.0/)).toBeTruthy();
    expect(stored()).toBeNull();
  });
});

/**
 * v1.59.1: the update token helper. One quiet line under the stamps while the app still sees the
 * shared default, and a Sheet with a value made in the browser and the steps to put it in place.
 */
describe('v1.59.1: the update token helper', () => {
  // Bytes 0x00..0x1f, so the token is a known 64-character string.
  const TOKEN = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
  const APP_LINE = `WATCHTOWER_TOKEN: "${TOKEN}"`;
  const WATCHTOWER_LINE = `WATCHTOWER_HTTP_API_TOKEN: "${TOKEN}"`;
  const ENV = `WATCHTOWER_TOKEN=${TOKEN}`;
  const LINE = 'Update token: shared default';
  const TITLE = 'Change the update token';
  let getRandomValues: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getRandomValues = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((array: Uint8Array) => {
      for (let i = 0; i < array.length; i++) array[i] = i;
      return array;
    }) as typeof crypto.getRandomValues);
  });

  afterEach(() => {
    getRandomValues.mockRestore();
    Reflect.deleteProperty(navigator, 'clipboard');
    vi.useRealTimers();
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  }

  function openHelper(): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }));
    return screen.getByRole('dialog', { name: TITLE });
  }

  it('shows one line under the stamps, a warning icon and a Fix that opens a dialog', () => {
    render(<UpdatesClient {...base} legacyToken />);
    const line = screen.getByText(LINE).parentElement as HTMLElement;
    expect(screen.getByText(/Last checked 2026-08-18 09:30/).nextElementSibling).toBe(line);
    const icon = line.querySelector('svg') as SVGElement;
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(icon.getAttribute('class')).toContain('text-warning');
    const fix = within(line).getByRole('button', { name: 'Fix' });
    expect(fix.getAttribute('aria-haspopup')).toBe('dialog');
    expect(fix.className).toContain('text-accent-text');
    expect(fix.className).toContain('min-h-11 sm:min-h-0');
    expect(fix.className).not.toContain('w-full');
  });

  it('shows the line with update checks off too, since Watchtower answers the default either way', () => {
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} legacyToken />);
    expect(screen.getByText(LINE)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Fix' })).toBeTruthy();
  });

  it('renders nothing when the token is not the shared default', () => {
    render(<UpdatesClient {...base} />);
    expect(screen.queryByText(LINE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fix' })).toBeNull();
    cleanup();
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} />);
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('Fix opens the Sheet with its title; Escape and Close shut it', () => {
    render(<UpdatesClient {...base} legacyToken />);
    expect(screen.queryByRole('dialog')).toBeNull();
    const dialog = openHelper();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    openHelper();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('makes a 64-character hex token in the browser and puts the same value in every line', () => {
    render(<UpdatesClient {...base} legacyToken />);
    expect(getRandomValues).not.toHaveBeenCalled();
    openHelper();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    const bytes = getRandomValues.mock.calls[0][0] as Uint8Array;
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBe(32);

    const token = screen.getByTestId('update-token-value').textContent;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).toBe(TOKEN);
    expect(screen.getByTestId('update-token-app-line').textContent).toBe(APP_LINE);
    expect(screen.getByTestId('update-token-watchtower-line').textContent).toBe(WATCHTOWER_LINE);
    const env = screen.getByTestId('update-token-env');
    expect(env.textContent).toBe(ENV);
    // The computer route is a secondary disclosure, collapsed until asked for.
    expect((env.closest('details') as HTMLDetailsElement).open).toBe(false);
  });

  it('keeps the same token when the Sheet is closed and opened again', () => {
    render(<UpdatesClient {...base} legacyToken />);
    openHelper();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    openHelper();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('update-token-value').textContent).toBe(TOKEN);
  });

  it('keeps the same token when update checks are turned on, which moves the line to the other branch', async () => {
    vi.mocked(enableUpdateChecksAction).mockResolvedValueOnce({
      message: 'Update checks are on.',
      enabled: true,
      severity: 'none',
      latestVersion: null,
      resolvedAt: '2026-08-18T09:35:00.000Z',
    });
    render(<UpdatesClient {...base} enabled={false} autoApply={false} lastCheckedAt={null} legacyToken />);
    openHelper();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    submit('Turn on update checks');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy());
    openHelper();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('update-token-value').textContent).toBe(TOKEN);
  });

  it('shows each compose line under its service name, with its own Copy, and says both must match', () => {
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const app = screen.getByTestId('update-token-app-line');
    const watchtower = screen.getByTestId('update-token-watchtower-line');
    expect(app.previousElementSibling?.textContent).toBe('Under budget-tracker');
    expect(watchtower.previousElementSibling?.textContent).toBe('Under watchtower');
    expect(app.nextElementSibling).toBe(within(dialog).getByRole('button', { name: 'Copy budget-tracker line' }));
    expect(watchtower.nextElementSibling).toBe(within(dialog).getByRole('button', { name: 'Copy watchtower line' }));
    expect(within(dialog).queryByRole('button', { name: 'Copy both lines' })).toBeNull();
    expect(within(dialog).getByText('Both lines must carry the same value, or updates stop working.')).toBeTruthy();
  });

  it('Synology steps: copy first, then Stop, then Edit, then Save, Build and start again', () => {
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const section = within(dialog).getByRole('region', { name: 'Synology Container Manager' });
    const steps = Array.from(section.querySelectorAll(':scope > ol > li'), (li) => li.textContent ?? '');
    expect(steps).toHaveLength(4);
    expect(steps[0]).toMatch(/^Copy the new token first, or each line below\./);
    expect(steps[1]).toBe('Open Project, select the project, then Stop.');
    expect(steps[2]).toBe('Action, Edit. Replace the value of both lines with the new token.');
    expect(steps[3]).toMatch(/^Save, then Build, then start the project again\./);
    expect(steps[3]).toContain('the update token line goes away once the app sees the new token');
  });

  it('the computer route edits the same two lines and runs docker compose up -d; .env only for ${WATCHTOWER_TOKEN…}', () => {
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const details = dialog.querySelector('details') as HTMLDetailsElement;
    expect(details.querySelector('summary')?.textContent).toBe('Docker compose on a computer');
    const steps = Array.from(details.querySelectorAll(':scope > ol > li'), (li) => li.textContent ?? '');
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatch(/^Open the compose file and replace the value of the same two lines with the new token\./);
    expect(steps[0]).toContain('If those two lines read ${WATCHTOWER_TOKEN…}');
    expect(steps[0]).toContain('in the .env file next to the compose file instead');
    expect(steps[1]).toBe('Run docker compose up -d in that folder, then come back here.');
    expect(within(details).getByRole('button', { name: 'Copy the .env line' })).toBeTruthy();
    // The old route that put the .env line first, for every install, is gone.
    expect(within(dialog).queryByText(/Docker compose with a \.env file/)).toBeNull();
  });

  it('Tab reaches the collapsed disclosure: Shift+Tab from the panel lands on its summary, Tab wraps back', () => {
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const summary = dialog.querySelector('summary') as HTMLElement;
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(summary);
    fireEvent.keyDown(summary, { key: 'Tab' });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close' }));
  });

  it.each([
    ['Copy new token', TOKEN, 'New token copied'],
    ['Copy budget-tracker line', APP_LINE, 'budget-tracker line copied'],
    ['Copy watchtower line', WATCHTOWER_LINE, 'watchtower line copied'],
    ['Copy the .env line', ENV, '.env line copied'],
  ])('%s writes the right text, announces its target, and its label returns', async (name, text, said) => {
    vi.useFakeTimers();
    const writeText = vi.fn(async (_text: string) => {});
    stubClipboard(writeText);
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const button = within(dialog).getByRole('button', { name });
    expect(button.textContent).toBe('Copy');

    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledWith(text);
    expect(button.textContent).toBe('Copied');
    // The accessible name does not change with the label.
    expect(within(dialog).getByRole('button', { name })).toBe(button);
    const live = within(dialog).getByRole('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.textContent).toBe(said);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(button.textContent).toBe('Copy');
    expect(live.textContent).toBe('');
  });

  it('a second copy within the outcome window is announced too: its own target, and a fresh node on a repeat', async () => {
    vi.useFakeTimers();
    stubClipboard(async () => {});
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const live = within(dialog).getByRole('status');

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy budget-tracker line' }));
    });
    expect(live.textContent).toBe('budget-tracker line copied');
    act(() => {
      vi.advanceTimersByTime(500);
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy watchtower line' }));
    });
    expect(live.textContent).toBe('watchtower line copied');
    expect(within(dialog).getByRole('button', { name: 'Copy budget-tracker line' }).textContent).toBe('Copy');

    // The same copy again: the same words, in a new node, so a screen reader reads them again.
    const before = live.firstElementChild;
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy watchtower line' }));
    });
    expect(live.textContent).toBe('watchtower line copied');
    expect(live.firstElementChild).not.toBe(before);
    expect(live.firstElementChild?.isConnected).toBe(true);
  });

  it('without a working clipboard, Copy selects the text and says how to finish', async () => {
    stubClipboard(async () => {
      throw new Error('not allowed');
    });
    render(<UpdatesClient {...base} legacyToken />);
    const dialog = openHelper();
    const button = within(dialog).getByRole('button', { name: 'Copy new token' });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(window.getSelection()?.toString()).toBe(TOKEN);
    expect(button.textContent).toBe('Selected');
    expect(within(dialog).getByRole('status').textContent).toBe('New token selected. Use your device’s Copy to finish.');
  });

  it('MUST-7.3: the server-rendered card carries the line and no token', () => {
    const html = renderToStaticMarkup(<UpdatesClient {...base} legacyToken />);
    expect(html).toContain(LINE);
    expect(html).not.toMatch(/[0-9a-f]{64}/);
    expect(html).not.toContain(TITLE);
    expect(getRandomValues).not.toHaveBeenCalled();
  });
});
