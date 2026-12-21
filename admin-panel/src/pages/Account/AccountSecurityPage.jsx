import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, Eye, EyeOff, CheckCircle2, Circle, AlertCircle, Loader2 } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { adminPasswordChecks, validateAdminPasswordChange } from '../../utils/adminPasswordRules';

const EMPTY_FORM = { currentPassword: '', newPassword: '', confirmPassword: '' };
const SIGN_IN_AGAIN_DELAY_MS = 2500;

function PasswordField({ id, label, value, onChange, error, autoComplete, disabled }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs font-bold text-slate-700">{label}</label>
      <div className="relative">
        <input
          id={id}
          name={id}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={onChange}
          autoComplete={autoComplete}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error` : undefined}
          className={`w-full rounded-xl border px-3 py-2 pr-10 text-sm text-slate-800 bg-white focus:outline-none focus:ring-2 disabled:bg-slate-50 ${
            error ? 'border-red-300 focus:ring-red-200' : 'border-slate-300 focus:ring-emerald-200'
          }`}
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          className="absolute inset-y-0 right-0 px-3 text-slate-400 hover:text-slate-600 cursor-pointer"
          aria-label={visible ? `Hide ${label}` : `Show ${label}`}
          tabIndex={-1}
        >
          {visible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
      {error && (
        <p id={`${id}-error`} className="text-xs font-medium text-red-600">{error}</p>
      )}
    </div>
  );
}

export default function AccountSecurityPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState(EMPTY_FORM);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const redirectTimer = useRef(null);

  useEffect(() => () => clearTimeout(redirectTimer.current), []);

  const handleChange = (event) => {
    const { name, value } = event.target;
    setForm((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => ({ ...prev, [name]: undefined }));
    setServerError('');
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (isSubmitting || successMessage) return;
    const found = validateAdminPasswordChange(form);
    setErrors(found);
    setServerError('');
    if (Object.keys(found).length) return;

    setIsSubmitting(true);
    try {
      const result = await adminApiService.changeAdminPassword(form);
      setForm(EMPTY_FORM);
      setSuccessMessage(result?.message || 'Password changed. Please sign in again with your new password.');
      redirectTimer.current = setTimeout(() => navigate('/admin/login', { replace: true }), SIGN_IN_AGAIN_DELAY_MS);
    } catch (err) {
      const message = err?.response?.data?.message;
      if (err?.response?.status === 400 && /current password/i.test(message || '') && !/different/i.test(message || '')) {
        setErrors({ currentPassword: message });
      } else {
        setServerError(message || 'The password could not be changed. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const checks = adminPasswordChecks(form.newPassword);
  const locked = isSubmitting || Boolean(successMessage);

  return (
    <div className="space-y-6 max-w-2xl font-sans antialiased text-slate-800">
      <div>
        <h1 className="text-xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-slate-600" />
          <span>Account Security</span>
        </h1>
        <p className="text-xs text-slate-500 font-medium mt-1">
          Change the password you use to sign in to the Admin Panel.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        noValidate
        className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5 shadow-xs"
        aria-label="Change password"
      >
        <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-3">Change Password</h2>

        {successMessage && (
          <div role="status" className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{successMessage} Redirecting to the sign-in page…</span>
          </div>
        )}
        {serverError && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{serverError}</span>
          </div>
        )}

        <PasswordField
          id="currentPassword"
          label="Current Password"
          value={form.currentPassword}
          onChange={handleChange}
          error={errors.currentPassword}
          autoComplete="current-password"
          disabled={locked}
        />
        <PasswordField
          id="newPassword"
          label="New Password"
          value={form.newPassword}
          onChange={handleChange}
          error={errors.newPassword}
          autoComplete="new-password"
          disabled={locked}
        />
        <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1" aria-label="Password requirements">
          {checks.map((check) => (
            <li key={check.id} className={`flex items-center gap-1.5 text-xs ${check.ok ? 'text-emerald-700' : 'text-slate-500'}`}>
              {check.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Circle className="w-3.5 h-3.5" />}
              <span>{check.label}</span>
            </li>
          ))}
        </ul>
        <PasswordField
          id="confirmPassword"
          label="Confirm New Password"
          value={form.confirmPassword}
          onChange={handleChange}
          error={errors.confirmPassword}
          autoComplete="new-password"
          disabled={locked}
        />

        <p className="text-xs text-slate-500">
          After the change you are signed out everywhere, including this browser, and sign in again with the new password.
        </p>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={locked}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
          >
            {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
            <span>{isSubmitting ? 'Changing…' : 'Change Password'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
