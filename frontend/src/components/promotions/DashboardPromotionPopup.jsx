import { useEffect, useState } from 'react';
import PromotionModal from './PromotionModal';
import { promotionService } from '../../services/promotionService';
import { getVisitId } from '../../utils/promotionPopup';

/**
 * Asks the server for this visit's popup when the Dashboard opens. The server gives at most one advertisement per
 * visit, none within 30 minutes of the last one, and never one this shop already saw or closed; a refresh in the
 * same visit gets nothing new. Nothing is shown when there is no advertisement or the request fails.
 */
export default function DashboardPromotionPopup() {
  const [ad, setAd] = useState(null);

  useEffect(() => {
    let live = true;
    promotionService.popup(getVisitId())
      .then((res) => {
        const next = res?.data?.advertisement || res?.advertisement || null;
        if (live && next) setAd(next);
      })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  if (!ad) return null;
  return <PromotionModal ad={ad} mode="popup" onClosed={() => setAd(null)} />;
}
