import { apiClient } from './apiClient';

export const dashboardService = {
  async getDashboardSummary() {
    return await apiClient.get('/dashboard/summary');
  },
  async getDashboardOverview() {
    return await apiClient.get('/dashboard/overview');
  },
  async getNotifications() {
    return await apiClient.get('/dashboard/notifications');
  },
  // Saves that admin announcements were read, so the Admin Panel can show read counts
  async markAdminNotificationsRead(ids) {
    return await apiClient.post('/notifications/admin-read', { ids });
  },
};
