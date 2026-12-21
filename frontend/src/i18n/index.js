import { useCallback } from 'react';
import { useSettings } from '../contexts/SettingsContext';
import { translate } from './translate';

export { translate };

/** Returns t(key, vars) for the signed-in shop's chosen language. */
export function useT() {
  const { preferences } = useSettings();
  const language = preferences?.language || 'en';
  return useCallback((key, vars) => translate(language, key, vars), [language]);
}
