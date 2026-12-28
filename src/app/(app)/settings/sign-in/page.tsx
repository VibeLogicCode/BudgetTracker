import { ThemeToggle } from '@/components/theme/theme-toggle';
import { buttonClass } from '@/components/ui/Button';
import { getCurrentSessionId, listSessionsForUser, requireUser } from '@/lib/auth/session';
import { countUnusedRecoveryCodes } from '@/lib/auth/totp';
import { findUserByUsername } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { localTimeLabel } from '@/lib/dates';
import { readEnv } from '@/lib/env';
import { PLACES } from '@/lib/places';
import { factLine } from '../fact-line';
import { Section, SettingsFrame } from '../parts';
import { deviceName } from './device-name';
import { Devices, type DeviceView } from './devices';
import { NameField, PasswordForm } from './name-and-password';
import { TwoStep } from './two-step';

export const dynamic = 'force-dynamic';

/** The one page of Settings a self-only member may open, so it reads only the person's own records. */
export default async function SignInPage() {
  const user = await requireUser();
  const selfOnly = isSelfScoped(user);
  const now = new Date();
  // Without a trusted proxy the stored address is not the person's own, so it is left out.
  const { trustProxy } = readEnv();
  const currentId = await getCurrentSessionId();
  const devices: DeviceView[] = listSessionsForUser(user.id).map((session) => ({
    id: session.id,
    name: deviceName(session.userAgent),
    detail: factLine([`last used ${localTimeLabel(session.lastSeenAt, now)}`, trustProxy ? session.ip : null]),
    isCurrent: session.id === currentId,
  }));

  return (
    <SettingsFrame title={PLACES.signIn.label} back={selfOnly ? null : PLACES.settings}>
      <NameField name={user.name} username={user.username} editable={!selfOnly} />

      <Section title="Password" id="password">
        <PasswordForm />
      </Section>

      <Section title="Two-step sign-in" id="two-step">
        <TwoStep
          enabled={findUserByUsername(user.username)?.totpEnabled ?? false}
          codesLeft={countUnusedRecoveryCodes(user.id)}
        />
      </Section>

      <Section title="Light or dark" id="look">
        <ThemeToggle />
      </Section>

      <Section title="Signed-in devices" id="devices">
        <Devices devices={devices} />
        <form action="/api/auth/logout" method="post">
          <input type="hidden" name="scope" value="all" />
          <button type="submit" className={buttonClass('secondary', 'md', 'min-h-11 sm:min-h-0')}>
            Sign out everywhere
          </button>
        </form>
      </Section>
    </SettingsFrame>
  );
}
