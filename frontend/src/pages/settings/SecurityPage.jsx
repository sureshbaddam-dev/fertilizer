import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Lock, Save } from 'lucide-react';
import { authService } from '../../services/authService';
import { toast } from '../../contexts/ToastContext';
import { getSafeErrorMessage } from '../../utils/apiError';
import LogoutAllDevicesCard from '../../components/settings/LogoutAllDevicesCard';

const STRONG_PASSWORD = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

export default function SecurityPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const change = (field) => (e) => {
    setForm((prev) => ({ ...prev, [field]: e.target.value }));
    setError('');
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!form.currentPassword) return setError('Please enter your current password.');
    if (!STRONG_PASSWORD.test(form.newPassword)) {
      return setError('New password needs at least 8 characters, with uppercase, lowercase, a number and a special character.');
    }
    if (form.newPassword !== form.confirmPassword) return setError('The new passwords do not match.');

    setSaving(true);
    try {
      await authService.changePassword(form);
      toast.success('Password changed. Please log in again.');
      navigate('/login', { replace: true, state: { successMessage: 'Password changed. Please log in with your new password.' } });
    } catch (err) {
      setError(getSafeErrorMessage(err, 'Could not change the password. Please try again.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-2xs space-y-5 font-sans text-xs">
      <div className="flex items-center justify-between pb-3 border-b border-gray-100">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-100">
            <Lock className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-extrabold text-gray-900">Security &amp; Passwords</h2>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <form onSubmit={submit} className="p-4 bg-gray-50 rounded-xl border border-gray-200/80 space-y-3" noValidate>
          <h3 className="font-extrabold text-gray-900 text-xs">Change Master Password</h3>
          <div className="space-y-2">
            <div>
              <label htmlFor="currentPassword" className="font-semibold text-gray-700 block">Current Password</label>
              <input id="currentPassword" type="password" autoComplete="current-password" value={form.currentPassword} onChange={change('currentPassword')} placeholder="••••••••" className="w-full px-3 py-1.5 bg-white border border-gray-300 rounded-lg" />
            </div>
            <div>
              <label htmlFor="newPassword" className="font-semibold text-gray-700 block">New Password</label>
              <input id="newPassword" type="password" autoComplete="new-password" value={form.newPassword} onChange={change('newPassword')} placeholder="••••••••" className="w-full px-3 py-1.5 bg-white border border-gray-300 rounded-lg" />
            </div>
            <div>
              <label htmlFor="confirmPassword" className="font-semibold text-gray-700 block">Confirm New Password</label>
              <input id="confirmPassword" type="password" autoComplete="new-password" value={form.confirmPassword} onChange={change('confirmPassword')} placeholder="••••••••" className="w-full px-3 py-1.5 bg-white border border-gray-300 rounded-lg" />
            </div>
          </div>
          {error && <p className="text-red-600 font-semibold" role="alert">{error}</p>}
          <p className="text-gray-500">You will be logged out on all devices after changing the password.</p>
          <button type="submit" disabled={saving} className="px-4 py-2 bg-[#047857] hover:bg-[#036448] disabled:opacity-60 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs cursor-pointer">
            <Save className="w-4 h-4" />
            <span>{saving ? 'Changing…' : 'Change Password'}</span>
          </button>
        </form>

        <div className="p-4 bg-gray-50 rounded-xl border border-gray-200/80 space-y-3">
          <h3 className="font-extrabold text-gray-900 text-xs">Session &amp; Quick Security</h3>
          <div className="space-y-2">
            <div>
              <label htmlFor="session-logout-timeout" className="font-semibold text-gray-700 block">Auto Session Logout Timeout</label>
              <select id="session-logout-timeout" disabled className="w-full px-3 py-1.5 bg-gray-100 border border-gray-300 rounded-lg text-gray-500 font-bold">
                <option>30 Minutes</option>
                <option>1 Hour</option>
                <option>8 Hours (End of Shift)</option>
                <option>Never (Stay Logged In)</option>
              </select>
              <p className="mt-1 text-[11px] text-amber-700 font-semibold">
                Not active yet: automatic logout is not built. To return to the Customer Selection screen when idle,
                use Settings &gt; Preferences &gt; Idle Screen Timeout.
              </p>
            </div>
          </div>
        </div>

        <LogoutAllDevicesCard />
      </div>
    </div>
  );
}
