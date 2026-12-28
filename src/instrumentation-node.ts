/**
 * Node-only half of the boot hook, split out of instrumentation.ts so that
 * Next's Edge-runtime compiler pass never has to resolve better-sqlite3/node-cron
 * (both are native/CJS-only and have no Edge-compatible build). instrumentation.ts
 * only ever `import()`s this file behind a NEXT_RUNTIME === 'nodejs' check, so the
 * Edge compilation of that file stays trivially side-effect free.
 */
import { closeDb, getDb } from '@/db/client';
import { RESTART_EXIT_CODE, applyStagedRestoreOnBoot } from '@/lib/backup/restore';
import { raiseRestoreOutcome } from '@/lib/notify/raise';
import { issueSetupTokenOnBoot } from '@/lib/auth/setup-token';
import { startScheduler } from '@/lib/scheduler';
import { reconcileApplyOnBoot } from '@/lib/update/state';
import { runUpgradeSteps } from '@/lib/upgrade';
import { clearOcrInFlightMarkerOnShutdown } from '@/lib/warranty/ocr/onnx/probe';
import { assertOcrAssets, resolveOcrAssets } from '@/lib/warranty/ocr/assets';
import { reconcileOcrCrashOnBoot } from '@/lib/warranty/ocr/queue';

// MUST-20.26: FIRST, before anything can open the database. This ordering is load-bearing
// and tests/ops/restore-seams.test.ts pins it: src/db/client.ts builds its singleton lazily
// inside ensureInstance(), so the import above is inert, and Next awaits register() before
// the server accepts a request, so no route module can beat this to the database either.
const restoreOutcome = applyStagedRestoreOnBoot();

// MUST-20.23 (T1 review, CRITICAL): a 'restart' outcome means a commit was interrupted
// mid-step and has NOT exhausted its retry cap. commit.json still exists and the live
// budget.db may currently be missing or mid-transition. getDb() would CREATE a fresh, empty,
// migrated database at exactly the path the interrupted commit still needs to finish writing
// to, and the app would serve (and could accept writes into) that empty database until the
// next restart silently overwrote it. Exiting here instead (the same RESTART_EXIT_CODE and
// restart-policy path already used after a GUI-staged restore, MUST-20.28) lets the next
// boot resume the same commit.json under the same attempt cap, and getDb() below is never
// reached while a commit might still be in flight.
if (restoreOutcome === 'restart') {
  console.error('[restore] a commit is mid-flight; exiting to retry on the next boot');
  process.exit(RESTART_EXIT_CODE);
}

// Opening the database here also applies the pragmas and runs migrations on boot. This is
// how a restored older backup migrates forward (MUST-20.24).
//
// v1.12.1 (item AZ / UX-12). Wrapped, because this is the one call at boot that can fail for a
// reason a person has to act on -- a migration that will not apply, an orphaned row after an
// upgrade -- and an unwrapped throw here fails register(), which restarts the container, which
// fails the healthcheck, which restarts the container. The only record of why used to be a stack
// trace in `docker logs` that the report had to know to go and read. A frame and a named rescue
// command make it findable in a wall of restart noise.
try {
  getDb();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error('');
  console.error('==============================================================================');
  console.error(' BUDGET TRACKER CANNOT START: the database did not open.');
  console.error('');
  console.error(` Reason: ${message}`);
  console.error('');
  console.error(' This is almost always a migration that will not apply to the database in');
  console.error(' /data. The app will keep restarting until it is fixed. Restore the most recent');
  console.error(' backup with the bundled script, from inside the container:');
  console.error('');
  console.error('   node --experimental-strip-types scripts/restore-backup.ts \\');
  console.error('     /data/backups/budget-YYYY-MM-DD.tar.gz');
  console.error('');
  console.error(' Nothing in /data has been modified by this failed boot.');
  console.error('==============================================================================');
  console.error('');
  process.exit(1);
}

// v1.58.1: right after the database opens. While no user exists this prints a one-time setup
// token for /setup; with users it only removes any stored hash. It must never stop the boot.
try {
  issueSetupTokenOnBoot();
} catch (error) {
  console.error('[setup] could not issue the setup token', error);
}

// MUST-7.6: one line, either way. Missing assets DO NOT crash the app. Receipts still
// upload and OCR jobs simply record 'failed' with "OCR engine unavailable on this
// install." A warranty tracker without OCR is still a warranty tracker; a container that
// refuses to boot is not.
const ocr = assertOcrAssets();
if (ocr.ok) {
  console.log(`[ocr] assets ok (${resolveOcrAssets().langPath})`);
} else {
  console.error(`[ocr] MISSING: ${ocr.missing.join(', ')}`);
}

// MUST-14.2: AFTER the database is open above (the outcome has to be written into the
// restored database) and BEFORE the scheduler starts below (whose immediate boot tick then
// drains the row). The guard is mandatory: a notification failure must never stop the app
// from booting.
try {
  raiseRestoreOutcome();
} catch (error) {
  console.error('[notify] restore outcome raise failed', error);
}

// update spec MUST-7.6: AFTER getDb() above (the outcome is written into the restored
// database) and BEFORE the scheduler starts below. reconcileApplyOnBoot is internally
// guarded (update spec MUST-7.7) and never throws today; this catch is the same
// belt-and-braces the raise above carries, so a future change to that guarantee cannot
// take the boot down with it.
try {
  reconcileApplyOnBoot();
} catch (error) {
  console.error('[update] boot reconciliation failed', error);
}

// Defect fix (v1.5.0): AFTER getDb() (the condemned row/sidecar is written into the restored
// database) and BEFORE startScheduler() below, whose immediate boot sweep must see the
// outcome — a receipt this reconciler condemns has to already be 'failed', not 'pending',
// before that sweep decides what to re-enqueue. reconcileOcrCrashOnBoot is internally guarded
// (it never throws today); this catch is the same belt-and-braces the two reconcilers above
// already carry.
try {
  reconcileOcrCrashOnBoot();
} catch (error) {
  console.error('[ocr] crash reconciliation failed', error);
}

// The one-time steps of an upgrade: AFTER the database is open and BEFORE the scheduler, whose
// first tick would otherwise send a summary for every month nobody ever closed. Each step is
// guarded inside; this catch is for the reads around them.
try {
  runUpgradeSteps(new Date());
} catch (error) {
  console.error('[upgrade] the one-time steps failed; they are tried again at the next start', error);
}

startScheduler();

// Defect fix (v1.5.0, F2): `docker compose restart`/`stop` sends SIGTERM, and a foregrounded
// `docker compose up` stopped with Ctrl-C sends SIGINT — neither is a crash, but Node's
// default action for both is an immediate, silent exit with no chance to run this line, and
// once ANY handler is registered for a signal that default is replaced, so this handler is
// also on the hook for actually terminating the process afterwards. Without this, an admin
// restarting the container mid-job (exactly what setting OCR_ENGINE, see src/lib/env.ts,
// requires) leaves the same ocr.inflight_job marker a real crash leaves, and
// reconcileOcrCrashOnBoot() (queue.ts) cannot tell a clean restart from a crash.
/**
 * O-11 (2026-09-02 review, P1). `reason` is what brought us here and `code` is what we tell the
 * supervisor, and they are separate arguments because the two crash entry points below need the
 * SAME teardown with a DIFFERENT verdict.
 *
 * Exit 0 for a signal, 1 for a crash, and the difference is load-bearing rather than cosmetic: a
 * container that exits 0 has stopped on purpose as far as Docker is concerned, so a restart policy
 * of `on-failure` would leave a crashed app down. Reporting a crash as a clean stop is how an
 * install stays dead overnight.
 *
 * One body, three callers. A hand-copied crash path is precisely how the OCR marker ends up
 * cleared on SIGTERM and forgotten on a crash -- the drift this file already pays to avoid
 * elsewhere, and tests/ops/shutdown.test.ts now counts the call sites to keep it that way.
 */
function shutdown(reason: string, code: 0 | 1): void {
  try {
    clearOcrInFlightMarkerOnShutdown();
  } catch (error) {
    console.error('[shutdown] failed to clear the OCR in-flight marker', error);
  }
  // v1.12.1 (item AZ / UX-12). This used to exit the instant the signal arrived, so whoever was
  // mid-save when the container stopped lost the request and the WAL was never checkpointed --
  // closeDb() has existed at src/db/client.ts since the beginning and was never called from here.
  // better-sqlite3's close() is synchronous and finishes any statement already running, which is
  // exactly the grace period an in-flight write needs.
  //
  // Fix round 1: a synchronous NATIVE call cannot be preempted by a JS timer -- close() runs on
  // the one JS thread, so if it genuinely wedged inside better-sqlite3, this process could not
  // run *any* JS, including the timer's own callback, until it returned. That case is not, and
  // cannot be, what hardStop guards against, and in practice close() does not block: it only
  // finishes whatever statement is already running (already fast) and touches no network or other
  // external I/O. What hardStop actually backstops is this function's OWN exit path: it is armed
  // and unref'd before closeDb() runs so that if a future change to this handler ever inserts an
  // await between here and the terminal process.exit(0) below -- or some other code path in the
  // process is quietly keeping the event loop alive -- the container still goes down within 10s
  // instead of hanging on a shutdown that never reaches its own exit call. .unref() means the
  // timer itself never keeps the process alive if the close (and the rest of the handler) finish
  // first, which is what happens today.
  const hardStop = setTimeout(() => {
    console.error('[shutdown] the database did not close within 10s; exiting anyway');
    process.exit(code);
  }, 10_000);
  hardStop.unref();
  try {
    closeDb();
  } catch (error) {
    console.error('[shutdown] failed to close the database', error);
  }
  clearTimeout(hardStop);
  console.log(`[shutdown] ${reason}, database closed, exiting`);
  process.exit(code);
}

process.on('SIGTERM', () => shutdown('received SIGTERM', 0));
process.on('SIGINT', () => shutdown('received SIGINT', 0));

/**
 * O-11. The backstop for the rejection nobody predicted. Every floating promise in this codebase
 * is correctly `.catch`ed today (scheduler.ts, outbox.ts), so this is not covering a known leak --
 * it is covering the one a later change introduces, at the moment it is introduced, which is the
 * only time the WAL matters.
 *
 * Logged under `[crash]` rather than `[shutdown]`, because after the fact the container log is the
 * only record of which of the two happened, and "the app stopped" and "the app fell over" call for
 * different responses from whoever reads it.
 *
 * The listener itself must not throw: an exception raised while handling `uncaughtException` gets
 * no second handler and takes the process down the hard way, skipping the very teardown this
 * exists to run. `shutdown()` already wraps both of its steps in their own try/catch, so the only
 * risk left is the logging line, and String() on an arbitrary thrown value cannot throw the way
 * template-interpolating a hostile object's toString can.
 */
process.on('unhandledRejection', (reason) => {
  console.error('[crash] unhandled promise rejection', reason);
  shutdown('unhandled promise rejection', 1);
});

process.on('uncaughtException', (error) => {
  console.error('[crash] uncaught exception', error);
  shutdown('uncaught exception', 1);
});
