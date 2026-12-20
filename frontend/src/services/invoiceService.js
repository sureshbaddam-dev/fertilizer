import { apiClient } from './apiClient';

export const invoiceService = {
  async getInvoices(params = {}) {
    return await apiClient.get('/invoices', { params });
  },

  async getInvoiceById(id) {
    return await apiClient.get(`/invoices/${id}`);
  },

  async createInvoice(data) {
    return await apiClient.post('/invoices', data);
  },

  /** Read only: whether the bill sent with this submission key was saved. */
  async getSaveAttempt(key) {
    return await apiClient.get(`/invoices/attempts/${encodeURIComponent(key)}`);
  },

  async previewInvoice(data) {
    return await apiClient.post('/invoices/preview', data);
  },

  async deleteInvoice(id, reason) {
    return await apiClient.delete(`/invoices/${id}`, { data: { reason } });
  },

  async cancelInvoice(id, reason) {
    return await apiClient.post(`/invoices/${id}/cancel`, { reason });
  },

  async getGstDocumentSummary(params = {}) {
    return await apiClient.get('/invoices/reports/gst-summary', { params });
  },

  async getInvoiceReturns(id) {
    return await apiClient.get(`/invoices/${id}/returns`);
  },

  async createReturn(id, data) {
    return await apiClient.post(`/invoices/${id}/returns`, data);
  },

  async updateInvoice(id, data) {
    return await apiClient.put(`/invoices/${id}`, data);
  },
};
