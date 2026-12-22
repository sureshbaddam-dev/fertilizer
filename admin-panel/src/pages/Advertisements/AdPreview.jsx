import React, { useEffect, useState } from 'react';
import { Building2, ExternalLink, Info, Package, Tag, X } from 'lucide-react';

const WAIT_SECONDS = 5;

/**
 * How the advertisement looks to a shop on its Dashboard. Nothing is recorded: this is only for the admin.
 * The 5-second wait is shown as shops see it; the admin can always leave the preview.
 */
export default function AdPreview({ ad, mediaUrl, onClose }) {
  const [left, setLeft] = useState(WAIT_SECONDS);
  const [details, setDetails] = useState(false);

  useEffect(() => {
    if (left <= 0) return undefined;
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const hasMore = Boolean(ad.description || ad.offerDetails || ad.productName || ad.detailsUrl);

  return (
    <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 bg-slate-900/70 p-4" role="dialog" aria-modal="true" aria-label="Advertisement preview">
      <div className="flex w-full max-w-lg items-center justify-between text-xs text-white">
        <span className="font-semibold">Preview: what a shop sees on its Dashboard</span>
        <button type="button" onClick={onClose} className="inline-flex items-center gap-1 rounded-md bg-white/15 px-2 py-1 font-semibold hover:bg-white/25">
          <X className="h-3.5 w-3.5" /> Close preview
        </button>
      </div>
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" data-testid="ad-preview">
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-2.5">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-amber-800 ring-1 ring-amber-200">
            <Tag className="h-3 w-3" /> Sponsored
          </span>
          {left > 0
            ? <span className="text-[11px] font-semibold text-slate-400">You can close this in {left}s</span>
            : <span className="rounded-lg p-1.5 text-slate-500" title="Shops can close it now"><X className="h-5 w-5" /></span>}
        </div>
        <div className="overflow-y-auto">
          {ad.imageUrl && <img src={mediaUrl(ad.imageUrl)} alt={ad.title} className="max-h-[45vh] w-full bg-slate-50 object-contain" />}
          {ad.videoUrl && <video src={mediaUrl(ad.videoUrl)} controls muted playsInline preload="metadata" className="max-h-[40vh] w-full bg-slate-900" />}
          {!ad.imageUrl && !ad.videoUrl && (
            <div className="flex h-32 items-center justify-center bg-slate-50 text-xs text-slate-400">No poster or video yet: one is needed before activating.</div>
          )}
          <div className="space-y-2 px-4 py-3">
            <h2 className="text-base font-extrabold text-slate-900">{ad.title}</h2>
            <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-600"><Building2 className="h-3.5 w-3.5" /> {ad.companyName}</p>
            {ad.offerDetails && !details && <p className="text-sm font-bold text-emerald-700">{ad.offerDetails}</p>}
            {details && (
              <div className="space-y-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-700">
                {ad.productName && <p className="flex items-center gap-1.5 font-semibold"><Package className="h-3.5 w-3.5" /> {ad.productName}</p>}
                {ad.offerDetails && <p className="text-sm font-bold text-emerald-700">{ad.offerDetails}</p>}
                {ad.description && <p className="whitespace-pre-line leading-relaxed">{ad.description}</p>}
                {ad.endAt && (
                  <p className="text-[10px] text-slate-400">
                    Offer valid till {new Date(ad.endAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}. Offered by {ad.companyName}, not by VEDIXA.
                  </p>
                )}
                {ad.detailsUrl && (
                  <span className="inline-flex items-center gap-1.5 rounded-lg bg-[#047857] px-3 py-2 text-xs font-bold text-white">
                    Open advertiser page <ExternalLink className="h-3.5 w-3.5" />
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
        {hasMore && !details && (
          <div className="border-t border-slate-100 px-4 py-3">
            <button type="button" onClick={() => setDetails(true)} className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#047857] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#065f46]">
              <Info className="h-4 w-4" /> View Details
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
