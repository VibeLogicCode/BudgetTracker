import { localAiStatus, readLocalAiConfig } from '@/lib/ai/config';
import { requireAdmin } from '@/lib/auth/session';
import { localTimeLabel } from '@/lib/dates';
import { PLACES } from '@/lib/places';
import { getSetting } from '@/lib/settings';
import { SettingsFrame } from '../parts';
import { LocalAiCard } from './local-ai-card';

export const dynamic = 'force-dynamic';

export default async function LocalAiPage() {
  await requireAdmin();
  const now = new Date();
  // Settings only: nothing here waits on the model server.
  const status = localAiStatus(now);
  const config = readLocalAiConfig();
  return (
    <SettingsFrame
      title="Local AI"
      description="Suggests a category for a new store, from a model you run on your own network with Ollama or llama.cpp. It only ever suggests, and nothing is sent anywhere else."
      back={PLACES.advanced}
    >
      <LocalAiCard
        status={status}
        lastOkLabel={status.lastOkAt ? localTimeLabel(status.lastOkAt, now) : null}
        nextTryLabel={status.nextTryAt ? localTimeLabel(status.nextTryAt, now) : null}
        baseUrl={config?.baseUrl ?? getSetting('local_ai_base_url') ?? ''}
        model={config?.model ?? getSetting('local_ai_model') ?? ''}
      />
    </SettingsFrame>
  );
}
