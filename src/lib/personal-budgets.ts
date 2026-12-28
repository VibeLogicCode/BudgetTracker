import { getSetting, setSetting } from '@/lib/settings';

/** `on` or `off`. Absent is off: a household has one budget until somebody asks for more. */
export const SETTING_PERSONAL_BUDGETS = 'personal_budgets';

/** Does this household keep a budget per person beside the household's own? */
export function personalBudgetsOn(): boolean {
  return getSetting(SETTING_PERSONAL_BUDGETS) === 'on';
}

export function setPersonalBudgets(on: boolean): void {
  setSetting(SETTING_PERSONAL_BUDGETS, on ? 'on' : 'off');
}
