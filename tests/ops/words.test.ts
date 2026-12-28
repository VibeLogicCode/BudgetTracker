import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';

/** The "Stop using" column of the review's "one word per idea" table. "Review" is the settled name. */
const STOPPED: readonly RegExp[] = [
  /needs review/i,
  /\bconfirm(s|ed|ing)?\b/i,
  /\bguess(es|ed|ing)?\b/i,
  /\bmargin\b/i,
  /\buncategori[sz]ed\b/i,
  /not categori[sz]ed/i,
  /nothing yet/i,
  /\bhousehold\b/i,
  /\bunattributed\b/i,
  /\bjoint\b/i,
  /\battribut(e|ed|ion)\b/i,
  /\bowners?\b/i,
  /create rules?/i,
  /\blearn(s|ed|t)?\b/i,
  /\bteach(es|ing)?\b/i,
  /merchant rules?/i,
  /this transaction only/i,
  /always ask for rows/i,
  /apply to all matching/i,
  /\baccepted\b/i,
  /\bcategori[sz]ed \d/i,
  /\brecurring\b/i,
  /recorded billing/i,
  /\bcontracts?\b/i,
  /\bitems?\b/i,
  /\bprofiles?\b/i,
  /\bmappings?\b/i,
  /\bmanagers\b/i,
  /\b(un)?assign(s|ed|ing)?\b/i,
  /\breconcil/i,
  /\blimits?\b/i,
  /not a transfer/i,
  /\bremov(e|es|ed|ing|al)\b/i,
  /\bdeactivat/i,
  /\bdismiss/i,
  /(?<!not )\bclear(s|ed|ing)?\b/i,
  /\bdiscard/i,
];

/** Where one of those words is right: the file, the text, and why. */
const ALLOWED: readonly { file: string; text: string; why: string }[] = [
  { file: 'src/app/layout.tsx', text: "Self-hosted household budget tracker", why: 'says what kind of app it is' },
  { file: 'src/app/manifest.ts', text: "Self-hosted household budget tracker", why: 'says what kind of app it is' },
  { file: 'src/app/(app)/budgets/spending-tab.tsx', text: "Household", why: 'the approved design names the budget this way' },
  { file: 'src/app/(app)/settings/page.tsx', text: "Household", why: 'the approved design heads the group this way' },
  { file: 'src/app/(app)/settings/users/people-client.tsx', text: "A member sees everything. An admin can also change the household and system settings.", why: 'the group of settings of that name' },
  { file: 'src/app/(app)/settings/advanced/page.tsx', text: "Send rules and formats to another household, or bring theirs in", why: 'another family, not a person' },
  { file: 'src/app/(app)/settings/sharing/page.tsx', text: "Save a file for another household that uses this app, or bring theirs in. No transactions, amounts or accounts go into a file.", why: 'another family, not a person' },
  { file: 'src/app/(app)/settings/notifications/guides.tsx', text: "Gmail can send these messages from your own address. It is the fiddliest of the three to set up, and Google limits how much it will send: in practice", why: 'a sending cap, not a budget' },
  { file: 'src/app/(app)/dashboard/kid-home.tsx', text: "Nothing yet this month", why: 'no purchases, not a category' },
  { file: 'src/app/(app)/settings/sharing/share-rules.tsx', text: "nothing yet", why: 'no rules, not a category' },
  { file: 'src/app/(app)/reports/year.tsx', text: "Uncategorized", why: 'matches the value the report data carries; never shown' },
  { file: 'src/app/(app)/bills/new/warranty-form.tsx', text: "Item", why: 'the thing a warranty covers' },
  { file: 'src/lib/notify/events.ts', text: "The balance on a loan reached zero. Sent the moment the payment that cleared it is recorded.", why: 'a loan paid off' },
  { file: 'src/app/(app)/transactions/all-tab.tsx', text: ", remove this filter", why: 'taking a filter off deletes nothing' },
  { file: 'src/app/(app)/transactions/all-tab.tsx', text: "Clear all", why: 'filters, nothing is deleted' },
  { file: 'src/app/(app)/transactions/all-tab.tsx', text: "Clear filters", why: 'filters, nothing is deleted' },
  { file: 'src/app/(app)/transactions/all-tab.tsx', text: "Try clearing a filter.", why: 'filters, nothing is deleted' },
  { file: 'src/app/(app)/transactions/filter-sheet.tsx', text: "Clear", why: 'filters, nothing is deleted' },
  { file: 'src/app/(app)/bills/warranties-tab.tsx', text: "Clear", why: 'the search field' },
  { file: 'src/app/(app)/bills/new/form-parts.tsx', text: "Clear", why: 'empties a form field' },
  { file: 'src/app/(app)/transactions/review/ask-block.tsx', text: "Clear", why: 'unticks rows' },
  { file: 'src/app/(app)/transactions/review/decide-rows.tsx', text: "Clear", why: 'closes a note' },
  { file: 'src/app/(app)/transactions/review/filed-note.tsx', text: "Clear", why: 'closes a note' },
  { file: 'src/app/(auth)/setup/accounts/accounts-step.tsx', text: "Remove", why: 'takes a row off a form, nothing is saved yet' },
  { file: 'src/app/(app)/settings/users/people-client.tsx', text: "Deactivate", why: 'the approved design: a person is turned off, not deleted' },
  { file: 'src/app/(app)/settings/users/people-client.tsx', text: "Deactivated", why: 'the approved design' },
  { file: 'src/app/(app)/settings/users/actions.ts', text: "is deactivated and signed out.", why: 'the answer to Deactivate' },
  { file: 'src/app/(app)/settings/backups/restore-words.tsx', text: "People, passwords, two-step sign-in and deactivations return to the backup as well, and everyone signs in again. If the backup was made on another machine, it needs that machine’s secret.key file for two-step sign-in and saved connections to work.", why: 'what Deactivate did' },
];

/** Attributes and keys whose value is wiring, never read by a person. */
const WIRING = new Set([
  'className', 'class', 'href', 'src', 'id', 'key', 'name', 'type', 'htmlFor', 'rel', 'method', 'action', 'variant', 'kind', 'tone', 'role', 'autoComplete', 'data-testid', 'd', 'viewBox',
]);

function isWiring(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isLiteralTypeNode(parent)) return true;
  for (let up: ts.Node = parent; up && !ts.isStatement(up); up = up.parent) {
    if (ts.isJsxAttribute(up)) return WIRING.has(up.name.getText());
    if (ts.isPropertyAssignment(up) && WIRING.has(up.name.getText())) return true;
  }
  return false;
}

/** A list of utility classes, whatever it is assigned to. */
const CLASSES = /^(?=.*(\b(flex|grid)\b|\bitems-|hover:))[^A-Z]*$/;

const SQL = /\b(SELECT|INSERT INTO|UPDATE \w+ SET|DELETE FROM|CREATE (TABLE|INDEX)|WHERE|ORDER BY)\b/;

/**
 * What a person can read in a source file: JSX text, and every string that is more than one word.
 * A single bare word is nearly always a code value, unless JSX prints it.
 */
function visibleStrings(file: string, source: string): string[] {
  const found: string[] = [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) found.push(node.text);
    else if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) &&
      !isWiring(node) &&
      (/\S\s+\S|\s\w|\w\s/.test(node.text) || /^[A-Z][a-z]+$/.test(node.text)) &&
      !SQL.test(node.text) &&
      !CLASSES.test(node.text) &&
      !node.text.startsWith('[')
    ) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found.map((text) => text.replace(/\s+/g, ' ').trim()).filter((text) => text !== '');
}

const FILES = ['src/app', 'src/components', 'src/lib/notify'].flatMap((root) =>
  fs
    .readdirSync(path.join(process.cwd(), root), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => `${root}/${file.replaceAll('\\', '/')}`),
);

const hits = FILES.flatMap((file) =>
  visibleStrings(file, fs.readFileSync(path.join(process.cwd(), file), 'utf8'))
    .filter((text) => STOPPED.some((word) => word.test(text)))
    .map((text) => ({ file, text })),
);

describe('one word per idea', () => {
  it('uses no word the app has stopped using', () => {
    const wrong = hits.filter((hit) => !ALLOWED.some((ok) => ok.file === hit.file && ok.text === hit.text));
    expect(wrong.map((hit) => `${hit.file}: ${hit.text}`)).toEqual([]);
  });

  it('allows nothing that is no longer there', () => {
    const stale = ALLOWED.filter((ok) => !hits.some((hit) => hit.file === ok.file && hit.text === ok.text));
    expect(stale).toEqual([]);
  });

  it('reads JSX text and sentences, and passes over wiring', () => {
    const seen = visibleStrings('a.tsx', `import x from './import profile'; export const A = () => <p className="clear limit" title="Clear all">Dismiss</p>;`);
    expect(seen).toEqual(['Clear all', 'Dismiss']);
  });
});
