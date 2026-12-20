/** The shop's address on one line, from its settings, without repeating parts already in the address. */
export function buildFullShopAddress(shopSettings = {}) {
  const parts = [];
  const rawAddr = shopSettings.address || shopSettings.shopAddress || shopSettings.addressLine || '';
  const village = shopSettings.village || shopSettings.area || '';
  const mandal = shopSettings.mandal || '';
  const district = shopSettings.district || '';
  const state = shopSettings.state || '';
  const pincode = shopSettings.pincode || shopSettings.pinCode || '';

  if (rawAddr) parts.push(rawAddr.trim());
  if (village && (!rawAddr || !rawAddr.toLowerCase().includes(village.toLowerCase()))) parts.push(village.trim());
  if (mandal && (!rawAddr || !rawAddr.toLowerCase().includes(mandal.toLowerCase()))) parts.push(mandal.trim());
  if (district && (!rawAddr || !rawAddr.toLowerCase().includes(district.toLowerCase()))) parts.push(district.trim());
  if (state && (!rawAddr || !rawAddr.toLowerCase().includes(state.toLowerCase()))) parts.push(state.trim());
  if (pincode && (!rawAddr || !rawAddr.includes(String(pincode)))) parts.push(String(pincode).trim());

  return parts.filter(Boolean).join(', ') || '-';
}
