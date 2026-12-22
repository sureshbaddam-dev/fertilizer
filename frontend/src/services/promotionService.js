import { apiClient } from './apiClient';

// Advertisements for this shop. The server decides what the shop may see from its own saved shop details.
// occurrenceKey: which scheduled time a popup was for (empty for a once-per-shop advertisement).
const withOccurrence = (body, occurrenceKey) => (occurrenceKey ? { ...body, occurrenceKey } : body);

export const promotionService = {
  /** Every advertisement running for this shop (Promotions section of the bell). */
  async list() {
    return await apiClient.get('/promotions');
  },
  /**
   * The popup due for this visit now, or none. canShow=false tells the server the shop is busy (billing open,
   * unsaved work, a payment page or another dialog): nothing is given and the shop keeps its turn.
   */
  async popup(visitId, canShow = true) {
    return await apiClient.post('/promotions/popup', { visitId, canShow: canShow !== false });
  },
  async view(id, via = 'POPUP', occurrenceKey = '') {
    return await apiClient.post(`/promotions/${encodeURIComponent(id)}/view`, withOccurrence({ via }, occurrenceKey));
  },
  async dismiss(id, occurrenceKey = '') {
    return await apiClient.post(`/promotions/${encodeURIComponent(id)}/dismiss`, withOccurrence({}, occurrenceKey));
  },
  async click(id, via = 'POPUP', occurrenceKey = '') {
    return await apiClient.post(`/promotions/${encodeURIComponent(id)}/click`, withOccurrence({ via }, occurrenceKey));
  },
};
