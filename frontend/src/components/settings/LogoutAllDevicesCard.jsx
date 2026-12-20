import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { authService } from '../../services/authService';
import { toast } from '../../contexts/ToastContext';
import { getSafeErrorMessage } from '../../utils/apiError';

/**
 * Signs the shop out on every computer, browser and phone, this one included. Use it after a lost phone,
 * or when a shared computer was left signed in. Each device otherwise keeps its own session.
 */
export default function LogoutAllDevicesCard() {
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const logoutEverywhere = async () => {
    setBusy(true);
    setError('');
    try {
      await authService.logoutAllDevices();
      toast.success('Logged out on all devices.');
      navigate('/login', { replace: true, state: { successMessage: 'You were logged out on all devices. Please log in again.' } });
    } catch (err) {
      setError(getSafeErrorMessage(err, 'Could not log out the other devices. Please try again.'));
      setBusy(false);
    }
  };

  return (
    <div className="p-4 bg-gray-50 rounded-xl border border-gray-200/80 space-y-3">
      <h3 className="font-extrabold text-gray-900 text-xs">Devices</h3>
      <p className="text-gray-500">
        You can stay logged in on several computers and phones at the same time. If a phone is lost or a shared
        computer was left logged in, log out everywhere. You will need to log in again on each device.
      </p>
      {error && <p className="text-red-600 font-semibold" role="alert">{error}</p>}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Confirm log out of all devices">
          <span className="font-semibold text-gray-800">Log out on every device, including this one?</span>
          <button type="button" onClick={logoutEverywhere} disabled={busy} className="px-3 py-1.5 bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white rounded-lg font-bold cursor-pointer">
            {busy ? 'Logging out…' : 'Yes, log out everywhere'}
          </button>
          <button type="button" onClick={() => { setConfirming(false); setError(''); }} disabled={busy} className="px-3 py-1.5 bg-white border border-gray-300 hover:bg-gray-100 text-gray-700 rounded-lg font-bold cursor-pointer">
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => setConfirming(true)} className="px-4 py-2 bg-white border border-red-200 hover:bg-red-50 text-red-700 rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs cursor-pointer">
          <LogOut className="w-4 h-4" />
          <span>Log out of all devices</span>
        </button>
      )}
    </div>
  );
}
