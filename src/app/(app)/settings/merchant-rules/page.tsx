import { requireAdmin } from '@/lib/auth/session';
import { listUsers } from '@/lib/auth/users';
import { canadianPackState, canadianPackUpdateDiff, previewCanadianPackInstall, previewCanadianPackRemoval } from '@/lib/canadian-pack';
import { listCategories } from '@/lib/categories';
import { switchedStores } from '@/lib/categorize/next-time';
import { rememberedRules } from './lines';
import type { PresetPack } from './preset-pack';
import { RulesClient } from './rules-client';

export const dynamic = 'force-dynamic';

/** Each preview reads the rules again, so only the one the page can show is worked out. */
function presetPack(): PresetPack {
  const state = canadianPackState();
  return {
    state,
    install: state.installed ? null : previewCanadianPackInstall(),
    removal: state.installed ? previewCanadianPackRemoval() : null,
    update: state.updateAvailable ? canadianPackUpdateDiff() : null,
  };
}

/** `?q=` fills the search box: a transaction links here to the rule that named or filed it. */
export default async function RememberedRulesPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const admin = await requireAdmin();
  const { q } = await searchParams;
  const search = (Array.isArray(q) ? q[0] : q) ?? '';

  const categories = listCategories({ includeArchived: true });
  // Everyone, not only the active: a rule can name a person who has since been deactivated.
  const people = listUsers().map(({ id, name, isActive }) => ({ id, name, isActive }));

  return (
    // A link with another search opens the page afresh, folded groups included.
    <RulesClient
      key={search}
      rules={rememberedRules({ categories, people })}
      switched={switchedStores(admin).map((store) => store.key)}
      categories={categories}
      people={people}
      pack={presetPack()}
      search={search}
    />
  );
}
