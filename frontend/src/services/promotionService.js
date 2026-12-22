import { apiClient } from './apiClient';

// Advertisements for this shop. The server decides what the shop may see from its own saved shop details.
export const promotionService = {
  /** Every advertisement running for this shop (Promotions section of the bell). */
  async list() {
    return await apiClient.get('/promotions');
  },
  /** This visit's single popup, or none. */
  async popup(visitId) {
    return await apiClient.post('/promotions/popup', { visitId });
  },
  async view(id, via = 'POPUP') {
    return await apiClient.post(`/promotions/${encodeURIComponent(id)}/view`, { via });
  },
  async dismiss(id) {
    return await apiClient.post(`/promotions/${encodeURIComponent(id)}/dismiss`, {});
  },
  async click(id, via = 'POPUP') {
    return await apiClient.post(`/promotions/${encodeURIComponent(id)}/click`, { via });
  },
};
