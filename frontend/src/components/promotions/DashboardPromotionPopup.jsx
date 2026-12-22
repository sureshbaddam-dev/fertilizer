import { useEffect, useRef, useState } from 'react';
import PromotionModal from './PromotionModal';
import { promotionService } from '../../services/promotionService';
import { getVisitId } from '../../utils/promotionPopup';
import { preloadPoster } from '../../utils/promotionPoster';

/**
 * Asks the server for this visit's popup when the shop first opens the Dashboard (`active`: on the Dashboard,
 * billing not open). The server gives at most one advertisement per visit, none within 30 minutes of the last one,
 * and never one this shop already saw or closed; a refresh in the same visit gets the same answer.
 *
 * The poster is loaded before the popup opens (up to 10 seconds; after that the popup opens and the poster keeps
 * loading inside it), so the popup never opens half-empty or changes size. It opens only while the shop is on the
 * Dashboard. Once open it stays until it is closed: it lives in the main layout, so opening billing or changing
 * page underneath (for example with the browser's Back button) cannot remove it during the 5-second wait.
 * Nothing is shown when there is no advertisement or the request fails.
 */
export default function DashboardPromotionPopup({ active }) {
  const [pending, setPending] = useState(null); // { ad, poster } ready to show
  const [shown, setShown] = useState(null);
  const asked = useRef(false);

  useEffect(() => {
    if (!active || asked.current) return;
    asked.current = true;
    promotionService.popup(getVisitId())
      .then(async (res) => {
        const ad = res?.data?.advertisement || res?.advertisement || null;
        if (!ad) return;
        const poster = ad.imageUrl ? await preloadPoster(ad.imageUrl) : null;
        setPending({ ad, poster });
      })
      .catch(() => {
        asked.current = false; // try again the next time the Dashboard opens
      });
  }, [active]);

  // Opens the first time the shop is on the Dashboard with it ready; from then on it is open until closed
  if (pending && active && !shown) setShown(pending);

  if (!shown) return null;
  return (
    <PromotionModal
      key={shown.ad.id}
      ad={shown.ad}
      poster={shown.poster}
      mode="popup"
      onClosed={() => {
        setShown(null);
        setPending(null);
      }}
    />
  );
}
