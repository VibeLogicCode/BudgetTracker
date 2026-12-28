/** What a restore does. The list and the file upload both show it, so they cannot say two things. */
export function RestoreWarnings({ name }: { name: string }) {
  return (
    <div data-testid="restore-warnings" className="flex flex-col gap-3 wrap-anywhere">
      <p>
        Restore <strong className="font-semibold">{name}</strong>? This replaces all data currently in the app with what is in that
        backup. What is here now is kept beside it, in a file named budget.pre-restore- and the time.
      </p>
      <p>
        People, passwords, two-step sign-in and deactivations return to the backup as well, and everyone signs in again. If the
        backup was made on another machine, it needs that machine’s secret.key file for two-step sign-in and saved connections to
        work.
      </p>
      <p className="text-sm text-muted">
        The app restarts to apply this. If it does not come back by itself, start its container, and the restore finishes then.
      </p>
    </div>
  );
}

/** The tick that a restore waits for. */
export function RestoreConsent({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 items-center gap-2.5">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} disabled={disabled} />
      I understand this replaces what is in the app now.
    </label>
  );
}
