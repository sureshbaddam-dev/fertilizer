import { AppError } from './appError.js';
import { HTTP_STATUS } from '../common/httpStatuses.js';

/**
 * Escapes all regular expression metacharacters in a string.
 * Ensures the string can be safely used in RegExp or MongoDB $regex as a literal match.
 *
 * @param {string} str - Raw string to escape
 * @returns {string} - Escaped string safe for regex literal matching
 */
export const escapeRegex = (str) => {
  if (!str) return '';
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * Validates and sanitizes a search or filter input string.
 * - Rejects non-string types (objects, arrays, functions, numbers) with 400 Bad Request
 * - Trims leading and trailing whitespace
 * - Enforces maximum length to prevent ReDoS and memory exhaustion attacks
 *
 * @param {unknown} input - Input to sanitize
 * @param {number} [maxLength=100] - Maximum allowed length
 * @param {string} [fieldName='Search query'] - Field name for error reporting
 * @returns {string} - Cleaned and trimmed string
 */
export const sanitizeSearchInput = (input, maxLength = 100, fieldName = 'Search query') => {
  if (input === undefined || input === null) {
    return '';
  }
  if (typeof input !== 'string') {
    throw new AppError(`${fieldName} must be a string`, HTTP_STATUS.BAD_REQUEST);
  }
  const trimmed = input.trim();
  if (trimmed.length > maxLength) {
    throw new AppError(`${fieldName} exceeds maximum length of ${maxLength} characters`, HTTP_STATUS.BAD_REQUEST);
  }
  return trimmed;
};

/**
 * Creates a safe RegExp object for literal partial (substring) search.
 * Enforces strict sanitization, length boundaries, regex escaping, and fixed safe options ('i').
 *
 * @param {unknown} input - User-provided search string
 * @param {string} [options='i'] - Regex options (only 'i' or '' allowed)
 * @param {number} [maxLength=100] - Max length boundary
 * @param {string} [fieldName='Search query'] - Field name for error reporting
 * @returns {RegExp|null} - Safe RegExp instance or null if input is empty
 */
export const createSafeSearchRegex = (input, options = 'i', maxLength = 100, fieldName = 'Search query') => {
  const sanitized = sanitizeSearchInput(input, maxLength, fieldName);
  if (!sanitized) return null;

  const safeOptions = options === 'i' ? 'i' : '';
  const escaped = escapeRegex(sanitized);
  return new RegExp(escaped, safeOptions);
};

/**
 * Creates a safe RegExp object for literal exact matching: ^escaped$
 * Enforces strict sanitization, length boundaries, regex escaping, and fixed safe options ('i').
 *
 * @param {unknown} input - User-provided search string
 * @param {string} [options='i'] - Regex options (only 'i' or '' allowed)
 * @param {number} [maxLength=100] - Max length boundary
 * @param {string} [fieldName='Filter parameter'] - Field name for error reporting
 * @returns {RegExp|null} - Safe RegExp instance or null if input is empty
 */
export const createSafeExactRegex = (input, options = 'i', maxLength = 100, fieldName = 'Filter parameter') => {
  const sanitized = sanitizeSearchInput(input, maxLength, fieldName);
  if (!sanitized) return null;

  const safeOptions = options === 'i' ? 'i' : '';
  const escaped = escapeRegex(sanitized);
  return new RegExp(`^${escaped}$`, safeOptions);
};

/**
 * Creates a safe RegExp object for literal prefix matching: ^escaped
 *
 * @param {unknown} input - User-provided search string
 * @param {string} [options='i'] - Regex options (only 'i' or '' allowed)
 * @param {number} [maxLength=100] - Max length boundary
 * @param {string} [fieldName='Prefix parameter'] - Field name for error reporting
 * @returns {RegExp|null} - Safe RegExp instance or null if input is empty
 */
export const createSafePrefixRegex = (input, options = 'i', maxLength = 100, fieldName = 'Prefix parameter') => {
  const sanitized = sanitizeSearchInput(input, maxLength, fieldName);
  if (!sanitized) return null;

  const safeOptions = options === 'i' ? 'i' : '';
  const escaped = escapeRegex(sanitized);
  return new RegExp(`^${escaped}`, safeOptions);
};

/**
 * Builds a safe MongoDB $regex filter object for literal partial matching.
 *
 * @param {unknown} input - User-provided search string
 * @param {string} [options='i'] - Regex options
 * @param {number} [maxLength=100] - Max length boundary
 * @param {string} [fieldName='Search query'] - Field name for error reporting
 * @returns {{ $regex: string, $options: string } | null}
 */
export const createSafeRegexFilter = (input, options = 'i', maxLength = 100, fieldName = 'Search query') => {
  const sanitized = sanitizeSearchInput(input, maxLength, fieldName);
  if (!sanitized) return null;

  const safeOptions = options === 'i' ? 'i' : '';
  return {
    $regex: escapeRegex(sanitized),
    $options: safeOptions,
  };
};

