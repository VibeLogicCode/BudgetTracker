/**
 * The small line under a row's name: "Off, Maple Bank, used by 2 accounts". Give each fact in lower
 * case unless it starts with a name; only the first one is capitalised here.
 */
export function factLine(facts: readonly (string | null)[]): string {
  const line = facts.filter((fact) => fact !== null && fact !== '').join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}
