import { useQuery } from '@tanstack/react-query';
import { Tag, Film } from 'lucide-react';
import { promotionService } from '../../services/promotionService';
import { posterUrl } from '../../utils/promotionPoster';

/** The Promotions section of the notification bell: every advertisement running for this shop. */
export default function PromotionsList({ onOpen }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['promotions'],
    queryFn: () => promotionService.list(),
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const items = data?.data?.items || data?.items || [];

  if (isLoading) return <div className="p-6 text-center text-xs text-slate-400 font-medium">Loading promotions…</div>;
  if (isError) return <div className="p-6 text-center text-xs text-slate-400 font-medium">Promotions are not available right now</div>;
  if (!items.length) return <div className="p-6 text-center text-xs text-slate-400 font-medium">No promotions for your shop right now</div>;

  return items.map((ad) => (
    <button
      key={ad.id}
      type="button"
      onClick={() => onOpen(ad)}
      className={`w-full p-3 text-left transition-colors cursor-pointer flex items-start gap-2.5 ${ad.viewed ? 'bg-white' : 'bg-amber-50/40 hover:bg-amber-50/80'}`}
      data-testid="promotion-item"
    >
      {ad.imageUrl ? (
        <img src={posterUrl(ad.imageUrl, 48, 2)} alt="" loading="lazy" className="h-12 w-12 shrink-0 rounded-lg object-cover border border-slate-100" />
      ) : (
        <span className="h-12 w-12 shrink-0 rounded-lg bg-slate-900 text-white inline-flex items-center justify-center">
          {ad.videoUrl ? <Film className="h-5 w-5" /> : <Tag className="h-5 w-5" />}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="text-[11px] font-bold text-slate-900 truncate">{ad.title}</span>
          <span className="shrink-0 rounded bg-amber-100 px-1 text-[8px] font-extrabold uppercase text-amber-800">Sponsored</span>
        </span>
        <span className="block text-[10px] font-semibold text-slate-500">{ad.companyName}</span>
        {ad.offerDetails && <span className="block text-[10px] font-bold text-emerald-700 truncate">{ad.offerDetails}</span>}
        {ad.viewed && <span className="block text-[9px] font-semibold text-slate-400">Seen</span>}
      </span>
    </button>
  ));
}
