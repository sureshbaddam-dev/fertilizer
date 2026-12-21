import { createContext, useContext, useMemo, useCallback, useRef, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { settingService } from '../services/settingService';
import { useAuth } from './AuthContext';
import {
  DEFAULT_PREFERENCES,
  normalizePreferences,
  readCachedPreferences,
  writeCachedPreferences,
  applyPreferencesToDocument,
} from '../utils/preferences';

const SettingsContext = createContext(null);

export function SettingsProvider({ children }) {
  const queryClient = useQueryClient();
  const { user, isAuthenticated } = useAuth();
  const currentUserId = user?.id || user?._id;

  const { data: settingsApi, isLoading, refetch } = useQuery({
    queryKey: ['shop-settings-global', currentUserId],
    queryFn: () => settingService.getSettings(),
    staleTime: 10 * 60 * 1000, // 10 mins caching
    refetchOnWindowFocus: false,
    enabled: Boolean(isAuthenticated && currentUserId),
  });

  const settings = useMemo(() => {
    return settingsApi?.data || settingsApi || {};
  }, [settingsApi]);

  const updateMutation = useMutation({
    mutationFn: (newSettings) => settingService.updateSettings(newSettings),
    onSuccess: (updatedRes) => {
      if (updatedRes) {
        queryClient.setQueryData(['shop-settings-global', currentUserId], updatedRes);
      }
      queryClient.invalidateQueries({ queryKey: ['shop-settings-global'] });
      queryClient.invalidateQueries({ queryKey: ['user-profile'] });
    },
  });

  const patchMutation = useMutation({
    mutationFn: (patchData) => settingService.patchSettings(patchData),
    onSuccess: (updatedRes) => {
      if (updatedRes) {
        queryClient.setQueryData(['shop-settings-global', currentUserId], updatedRes);
      }
      queryClient.invalidateQueries({ queryKey: ['shop-settings-global'] });
      queryClient.invalidateQueries({ queryKey: ['user-profile'] });
    },
  });

  const resetMutation = useMutation({
    mutationFn: () => settingService.resetSettings(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['shop-settings-global'] });
      queryClient.invalidateQueries({ queryKey: ['user-profile'] });
    },
  });

  const updateRef = useRef(updateMutation.mutateAsync);
  const patchRef = useRef(patchMutation.mutateAsync);
  const resetRef = useRef(resetMutation.mutateAsync);

  useEffect(() => {
    updateRef.current = updateMutation.mutateAsync;
    patchRef.current = patchMutation.mutateAsync;
    resetRef.current = resetMutation.mutateAsync;
  }, [updateMutation.mutateAsync, patchMutation.mutateAsync, resetMutation.mutateAsync]);

  const updateSettings = useCallback((newSettings) => updateRef.current(newSettings), []);
  const patchSettings = useCallback((patchData) => patchRef.current(patchData), []);
  const resetSettings = useCallback(() => resetRef.current(), []);
  const isUpdating = updateMutation.isPending || patchMutation.isPending || resetMutation.isPending;

  const isInitialLoading = isLoading && !settingsApi && isAuthenticated && !!currentUserId;

  // Theme, language and inactivity timeout: the saved settings once loaded, before that this user's
  // last known copy, and the defaults when signed out (so one shop's choices never show for another).
  const hasLoadedSettings = Boolean(settingsApi);
  const preferences = useMemo(() => {
    if (!isAuthenticated || !currentUserId) return DEFAULT_PREFERENCES;
    if (hasLoadedSettings) return normalizePreferences(settings);
    return readCachedPreferences(currentUserId) || DEFAULT_PREFERENCES;
  }, [isAuthenticated, currentUserId, hasLoadedSettings, settings]);

  useEffect(() => {
    applyPreferencesToDocument(preferences);
    if (isAuthenticated && currentUserId && hasLoadedSettings) writeCachedPreferences(currentUserId, preferences);
  }, [preferences, isAuthenticated, currentUserId, hasLoadedSettings]);

  const value = useMemo(
    () => ({
      settings,
      preferences,
      isLoading: isInitialLoading,
      refetchSettings: refetch,
      updateSettings,
      patchSettings,
      resetSettings,
      isUpdating,
    }),
    [settings, preferences, isInitialLoading, refetch, updateSettings, patchSettings, resetSettings, isUpdating]
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  const context = useContext(SettingsContext);
  if (!context) {
    throw new Error('useSettings must be used within a SettingsProvider');
  }
  return context;
}
