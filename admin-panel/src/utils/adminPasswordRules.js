// Same rules as the server (backend adminAuth.service.js): at least 12 characters with an uppercase letter,
// a lowercase letter, a number and a special character; at most 72 bytes (bcrypt ignores anything longer).
export const ADMIN_PASSWORD_MIN_LENGTH = 12;
export const ADMIN_PASSWORD_MAX_BYTES = 72;

export const adminPasswordChecks = (password = '') => [
  { id: 'length', label: `At least ${ADMIN_PASSWORD_MIN_LENGTH} characters`, ok: password.length >= ADMIN_PASSWORD_MIN_LENGTH },
  { id: 'upper', label: 'An uppercase letter', ok: /[A-Z]/.test(password) },
  { id: 'lower', label: 'A lowercase letter', ok: /[a-z]/.test(password) },
  { id: 'number', label: 'A number', ok: /\d/.test(password) },
  { id: 'special', label: 'A special character', ok: /[^A-Za-z0-9]/.test(password) },
];

const byteLength = (text) => new TextEncoder().encode(text).length;

/** Returns an object of field -> message; empty when the form can be sent. */
export const validateAdminPasswordChange = ({ currentPassword = '', newPassword = '', confirmPassword = '' } = {}) => {
  const errors = {};
  if (!currentPassword) errors.currentPassword = 'Please enter your current password.';
  if (!newPassword) {
    errors.newPassword = 'Please enter a new password.';
  } else if (adminPasswordChecks(newPassword).some((check) => !check.ok)) {
    errors.newPassword =
      'New password must have at least 12 characters, including an uppercase letter, a lowercase letter, a number and a special character.';
  } else if (byteLength(newPassword) > ADMIN_PASSWORD_MAX_BYTES) {
    errors.newPassword = 'New password is too long (at most 72 characters).';
  } else if (currentPassword && newPassword === currentPassword) {
    errors.newPassword = 'New password must be different from the current password.';
  }
  if (!confirmPassword) errors.confirmPassword = 'Please confirm the new password.';
  else if (confirmPassword !== newPassword) errors.confirmPassword = 'New password and confirmation do not match.';
  return errors;
};
