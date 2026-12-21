import { apiClient } from './apiClient';

export const reportsService = {
  getBIAnalytics: async (params = {}) => {
    return await apiClient.get('/reports/bi-analytics', { params });
  },
  /** GST report of the signed-in shop. params: { period: THIS_MONTH | LAST_MONTH | THIS_FINANCIAL_YEAR | CUSTOM, startDate, endDate } */
  getGstReport: async (params = {}) => {
    return await apiClient.get('/reports/gst', { params });
  },
};
