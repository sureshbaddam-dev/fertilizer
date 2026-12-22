import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ExternalLink, Tag, Building2, Package, Info } from 'lucide-react';
import { getImageUrl } from '../../utils/imageUtils';
import { closeGate, POPUP_CLOSE_DELAY_MS, safeAdvertiserLink } from '../../utils/promotionPopup';
import { promotionService } from '../../services/promotionService';

const clockNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * One advertisement.
 * - mode "popup" (Dashboard, opened by the system): for the first 5 seconds there is no Close button and
 *   Escape and clicks outside do nothing; then it can be closed. Closing records a dismissal.
 * - mode "details" (opened by the shop from the Promotions section): can be closed at once.
 * A view is recorded once, when it is actually on screen. Videos never play by themselves or with sound.
 */
export default function PromotionModal({ ad, mode = 'popup', onClosed }) {
  const isPopup = mode === 'popup';
  // The opening moment is read once (monotonic clock); re-rendering never restarts the wait
  const [openedAt] = useState(clockNow);
  const [gate, setGate] = useState(() => (isPopup ? closeGate(openedAt, clockNow()) : { canClose: true, secondsLeft: 0 }));
  const [showDetails, setShowDetails] = useState(false);
  const viewSent = useRef(false);
  const clickSent = useRef(false);
  const closing = useRef(false);
  const dialogRef = useRef(null);
  const via = isPopup ? 'POPUP' : 'PROMOTIONS';

  useEffect(() => {
    if (!isPopup || gate.canClose) return undefined;
    const tick = setInterval(() => {
      const next = closeGate(openedAt, clockNow());
      setGate((g) => (g.canClose === next.canClose && g.secondsLeft === next.secondsLeft ? g : next));
      if (next.canClose) clearInterval(tick);
    }, 200);
    return () => clearInterval(tick);
  }, [isPopup, gate.canClose, openedAt]);

  // Counted as seen only once it is actually displayed on a visible page
  useEffect(() => {
    const send = () => {
      if (viewSent.current || document.visibilityState !== 'visible') return;
      viewSent.current = true;
      promotionService.view(ad.id, via).catch(() => {});
    };
    send();
    document.addEventListener('visibilitychange', send);
    return () => document.removeEventListener('visibilitychange', send);
  }, [ad.id, via]);

  const close = () => {
    if (!gate.canClose || closing.current) return;
    closing.current = true;
    if (isPopup) promotionService.dismiss(ad.id).catch(() => {});
    onClosed?.();
  };

  // Escape: nothing during the first 5 seconds (and no other shortcut reaches the page behind)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (gate.canClose) close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  useEffect(() => { dialogRef.current?.focus(); }, []);

  const openDetails = () => {
    setShowDetails(true);
    if (!clickSent.current) {
      clickSent.current = true;
      promotionService.click(ad.id, via).catch(() => {});
    }
  };

  const link = safeAdvertiserLink(ad.detailsUrl);
  const hasMore = Boolean(ad.description || ad.offerDetails || ad.productName || link);

  // Rendered on <body> so no header or layout container can clip or restyle it
  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/70 p-4"
      role="presentation"
      data-testid="promotion-backdrop"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="promotion-title"
        tabIndex={-1}
        className="relative flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-2.5">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-amber-800 ring-1 ring-amber-200">
            <Tag className="h-3 w-3" /> Sponsored
          </span>
          {gate.canClose ? (
            <button
              type="button"
              onClick={close}
              aria-label="Close advertisement"
              data-testid="promotion-close"
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-5 w-5" />
            </button>
          ) : (
            <span className="text-[11px] font-semibold text-slate-400" aria-live="polite" data-testid="promotion-wait">
              You can close this in {gate.secondsLeft}s
            </span>
          )}
        </div>

        <div className="overflow-y-auto">
          {ad.imageUrl && (
            <img src={getImageUrl(ad.imageUrl)} alt={ad.title} className="max-h-[50vh] w-full bg-slate-50 object-contain" />
          )}
          {ad.videoUrl && (
            <video
              src={getImageUrl(ad.videoUrl)}
              controls
              muted
              playsInline
              preload="metadata"
              className="max-h-[45vh] w-full bg-slate-900"
            />
          )}
          <div className="space-y-2 px-4 py-3">
            <h2 id="promotion-title" className="text-base font-extrabold text-slate-900">{ad.title}</h2>
            <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
              <Building2 className="h-3.5 w-3.5" /> {ad.companyName}
            </p>
            {ad.offerDetails && !showDetails && <p className="text-sm font-bold text-emerald-700">{ad.offerDetails}</p>}
            {showDetails && (
              <div className="space-y-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-700" data-testid="promotion-details">
                {ad.productName && <p className="flex items-center gap-1.5 font-semibold"><Package className="h-3.5 w-3.5" /> {ad.productName}</p>}
                {ad.offerDetails && <p className="text-sm font-bold text-emerald-700">{ad.offerDetails}</p>}
                {ad.description && <p className="whitespace-pre-line leading-relaxed">{ad.description}</p>}
                <p className="text-[10px] text-slate-400">
                  Offer valid till {new Date(ad.endAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}. Offered by {ad.companyName}, not by VEDIXA.
                </p>
                {link && (
                  <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-lg bg-[#047857] px-3 py-2 text-xs font-bold text-white hover:bg-[#065f46]">
                    Open advertiser page <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>
            )}
          </div>
        </div>

        {hasMore && !showDetails && (
          <div className="border-t border-slate-100 px-4 py-3">
            <button
              type="button"
              onClick={openDetails}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#047857] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#065f46]"
            >
              <Info className="h-4 w-4" /> View Details
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export { POPUP_CLOSE_DELAY_MS };
