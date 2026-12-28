import { renderEmphasis } from '@/components/render-emphasis';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { EmptyState } from '@/components/ui/EmptyState';
import { Notice } from '@/components/ui/Notice';
import { loadChangelog, type ChangelogRelease } from '@/lib/changelog';
import { APP_VERSION } from '@/lib/version';
import type { OcrEngineKind, OcrEngineState } from '@/lib/warranty/ocr/onnx/probe';
import { Section } from './parts';

/** The rest wait behind one line: the page is about the version somebody runs now. */
const SHOWN = 3;

/** ISO to "YYYY-MM-DD HH:MM", which is all a household needs from a timestamp. */
function whenChecked(probedAt: string | null): string {
  return probedAt === null ? 'an unknown date' : probedAt.slice(0, 16).replace('T', ' ');
}

/**
 * The version, how receipts are read, and what changed. The changelog is read from disk on every
 * render, so a corrected word in it shows without a rebuild.
 *
 * `liveEngine` is the reader in use now, which the OCR_ENGINE setting can override; `ocr` is what the
 * check found, and the only thing the "cannot run" notice may speak from. `systemic` means every
 * recent receipt failed, whatever the reason.
 */
export function AboutPanel({
  ocr,
  liveEngine = ocr.engine,
  systemic = false,
}: {
  ocr: OcrEngineState;
  liveEngine?: OcrEngineKind | null;
  systemic?: boolean;
}) {
  const releases = loadChangelog();
  // Only when the check fell back AND recorded a reason. No reason means it never ran.
  const fellBack = ocr.engine === 'tesseract' && ocr.detail !== null;
  const older = releases.slice(SHOWN);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <p className="text-ink">
          Budget Tracker{' '}
          <strong className="font-semibold" data-testid="app-version">
            v{APP_VERSION}
          </strong>
        </p>
        <p className="text-sm text-muted" data-testid="ocr-live-engine">
          {liveEngine === 'onnx'
            ? 'Receipts are read by the new receipt reader.'
            : liveEngine === 'tesseract'
              ? 'Receipts are read by the older reader.'
              : 'No receipt has been read here yet, so the reader has not been checked.'}
        </p>
        {systemic ? (
          <Notice tone="error" title="Receipts are not being read right now.">
            <p>
              The last few receipts all failed, so the reader itself is the problem and not one photo. Receipts still
              upload safely.
            </p>
          </Notice>
        ) : null}
        {fellBack ? (
          <Notice tone="warning" title="This machine cannot run the new receipt reader.">
            <p>
              The older reader is used instead. Receipts still upload and are still read, a little less accurately.
              There is nothing to fix; the check runs again by itself after the next update.
            </p>
            <p>
              Recorded reason: {ocr.detail}, checked on {whenChecked(ocr.probedAt)}.
            </p>
          </Notice>
        ) : null}
      </div>

      <Section title="What changed">
        {releases.length === 0 ? (
          <EmptyState
            size="compact"
            title="No changelog is available in this install (CHANGELOG.md was not found)."
            noAction="CHANGELOG.md ships inside the built image; a missing file is a packaging defect in this install, not something fixable from a running session."
          />
        ) : (
          <>
            <Releases releases={releases.slice(0, SHOWN)} />
            {older.length > 0 ? (
              <details className="group/disclosure flex flex-col gap-4">
                <DisclosureSummary className="min-h-11 sm:min-h-0">Older versions ({older.length})</DisclosureSummary>
                <div className="pt-4">
                  <Releases releases={older} />
                </div>
              </details>
            ) : null}
          </>
        )}
      </Section>
    </div>
  );
}

function Releases({ releases }: { releases: ChangelogRelease[] }) {
  return (
    <ol className="flex flex-col gap-7">
      {releases.map((release) => (
        <li key={release.heading} className="flex flex-col gap-2">
          <h3 className="font-semibold text-ink">{release.heading}</h3>
          {release.notes.map((note, index) => (
            <p key={index} className="text-sm text-muted">
              {renderEmphasis(note)}
            </p>
          ))}
          {release.groups.map((group, index) => (
            // The title alone is not unique: a release can have two groups called "Added".
            <div key={`${index}-${group.title}`} className="flex flex-col gap-1.5">
              <h4 className="text-sm font-semibold text-muted">{group.title}</h4>
              <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted marker:text-line-strong">
                {group.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderEmphasis(item)}</li>
                ))}
              </ul>
            </div>
          ))}
        </li>
      ))}
    </ol>
  );
}
