import { redirect } from 'next/navigation';
import { listAccounts } from '@/lib/accounts';
import { requireUser } from '@/lib/auth/session';
import { findUserByUsername, listUsers } from '@/lib/auth/users';
import { isSelfScoped } from '@/lib/auth/viewer';
import { backupHealth, type BackupHealth } from '@/lib/backup';
import { categoryTree } from '@/lib/categories';
import { localTimeLabel } from '@/lib/dates';
import { getSmtp, getTarget, hasAnyEnabledTarget } from '@/lib/notify/config';
import { personalBudgetsOn } from '@/lib/personal-budgets';
import { PLACES } from '@/lib/places';
import { setPersonalBudgetsAction } from './household-actions';
import { LinkRow, Rows, Section, SettingsFrame } from './parts';
import { SwitchRow } from './switch-row';

export const dynamic = 'force-dynamic';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function backupLine(health: BackupHealth, now: Date): string {
  if (health.state === 'failed') return 'The last one failed';
  return health.lastBackupAt === null ? 'None yet' : `Last one ${localTimeLabel(health.lastBackupAt, now)}`;
}

function channelsLine(userId: number): string {
  const byEmail = getTarget(userId, 'email')?.enabled === true && getSmtp()?.enabled === true;
  const byTelegram = getTarget(userId, 'telegram')?.enabled === true;
  if (byEmail && byTelegram) return 'By email and Telegram';
  if (byEmail) return 'By email';
  return byTelegram ? 'By Telegram' : 'Nothing is sent yet';
}

export default async function SettingsPage() {
  const user = await requireUser();
  if (isSelfScoped(user)) redirect(PLACES.home.href);
  const admin = user.role === 'admin';
  const now = new Date();

  return (
    <SettingsFrame title={PLACES.settings.label} back={null}>
      <Section title="You">
        <Rows>
          <LinkRow {...PLACES.signIn} detail={user.name} />
          <LinkRow
            href={`${PLACES.signIn.href}#two-step`}
            label="Two-step sign-in"
            detail={findUserByUsername(user.username)?.totpEnabled ? 'On' : 'Off'}
          />
          <LinkRow {...PLACES.notifications} detail={channelsLine(user.id)} />
          <LinkRow href={`${PLACES.signIn.href}#look`} label="Light or dark" />
        </Rows>
      </Section>

      {admin ? (
        <Section title="Household">
          <Rows>
            <LinkRow {...PLACES.people} detail={count(listUsers().filter((person) => person.isActive).length, 'person', 'people')} />
            <LinkRow {...PLACES.accounts} detail={count(listAccounts({}, user).length, 'account', 'accounts')} />
            <LinkRow {...PLACES.categories} detail={count(categoryTree().length, 'group', 'groups')} />
            <LinkRow {...PLACES.rules} detail="What the app does with each store" />
            <SwitchRow
              name="personalBudgets"
              label="Personal budgets"
              detail="Each person can have a budget beside the shared one"
              on={personalBudgetsOn()}
              action={setPersonalBudgetsAction}
            />
          </Rows>
        </Section>
      ) : null}

      <Section title="System">
        <Rows>
          {admin ? (
            <>
              <LinkRow {...PLACES.backups} detail={backupLine(backupHealth(now), now)} />
              <LinkRow
                href={`${PLACES.notifications.href}?tab=email`}
                label="Email and Telegram"
                detail={getSmtp()?.enabled === true || hasAnyEnabledTarget() ? 'Set up' : 'Not set up'}
              />
              <LinkRow
                {...PLACES.advanced}
                detail="Bank sync, local AI, bank file formats, sharing, updates, audit log, about"
              />
            </>
          ) : (
            <LinkRow href="/settings/about" label="About" detail="The version, and what changed in it" />
          )}
        </Rows>
      </Section>
    </SettingsFrame>
  );
}
