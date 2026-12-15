const CONFIRMATION_ROOT = "/operator-device/confirmations";

export function isBusinessActionConfirmationRef(value: string) {
  return /^[A-Za-z0-9_-]{3,191}$/.test(value);
}

export function businessActionConfirmationPath(ref: string) {
  return `${CONFIRMATION_ROOT}/${encodeURIComponent(ref)}`;
}

export function businessActionConfirmationApiPath(ref: string) {
  return `/api/settings${businessActionConfirmationPath(ref)}`;
}
