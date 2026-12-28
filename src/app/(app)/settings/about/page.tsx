import { redirect } from 'next/navigation';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped } from '@/lib/auth/viewer';
import { PLACES } from '@/lib/places';
import { isOcrFailingSystemically } from '@/lib/warranty/ocr/health';
import { readEffectiveOcrEngine, readOcrEngineState } from '@/lib/warranty/ocr/onnx/probe';
import { AboutPanel } from '../about-panel';
import { SettingsFrame } from '../parts';

export const dynamic = 'force-dynamic';

export default async function AboutPage() {
  const user = await requireUser();
  if (isSelfScoped(user)) redirect(PLACES.home.href);
  return (
    <SettingsFrame title="About" back={user.role === 'admin' ? PLACES.advanced : PLACES.settings}>
      <AboutPanel ocr={readOcrEngineState()} liveEngine={readEffectiveOcrEngine()} systemic={isOcrFailingSystemically()} />
    </SettingsFrame>
  );
}
