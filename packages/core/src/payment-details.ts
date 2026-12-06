/**
 * How students pay the coach by hand: a PayID, an Australian bank account, or both. Shown on
 * every invoice next to its reference, so transfers are easy to match.
 */
export interface PaymentDetails {
  payId: string | null;
  bankAccount: { accountName: string; bsb: string; accountNumber: string } | null;
}

export const noPaymentDetails: PaymentDetails = { payId: null, bankAccount: null };

export type PaymentDetailsResult =
  | { kind: 'valid'; value: PaymentDetails }
  | { kind: 'invalid'; fields: string[] };

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const digits = (v: string) => v.replace(/[\s-]/g, '');

/**
 * A PayID as banks accept it: an email address, an Australian mobile number, or an ABN.
 * Mobiles and ABNs are kept without spaces, so they paste cleanly into a banking app.
 */
function parsePayId(raw: string): string | null {
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254) return raw;
  const d = raw.replace(/[\s()-]/g, '');
  if (/^(\+614|04)\d{8}$/.test(d)) return d;
  if (/^\d{11}$/.test(d)) return d;
  return null;
}

/**
 * The coach's form: blank fields mean "not offered". A bank account needs all three parts;
 * the BSB is stored as `062-000` and the account number as 5 to 9 digits.
 */
export function parsePaymentDetails(input: unknown): PaymentDetailsResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const bank = (i.bankAccount ?? {}) as Record<string, unknown>;
  const fields: string[] = [];

  const payIdText = text(i.payId);
  const payId = payIdText ? parsePayId(payIdText) : null;
  if (payIdText && !payId) fields.push('payId');

  const accountName = text(bank.accountName);
  const bsb = digits(text(bank.bsb));
  const accountNumber = digits(text(bank.accountNumber));
  const anyBank = accountName || bsb || accountNumber;
  if (anyBank) {
    if (!accountName || accountName.length > 60) fields.push('bankAccount.accountName');
    if (!/^\d{6}$/.test(bsb)) fields.push('bankAccount.bsb');
    if (!/^\d{5,9}$/.test(accountNumber)) fields.push('bankAccount.accountNumber');
  }

  if (fields.length) return { kind: 'invalid', fields };
  return {
    kind: 'valid',
    value: {
      payId,
      bankAccount: anyBank
        ? { accountName, bsb: `${bsb.slice(0, 3)}-${bsb.slice(3)}`, accountNumber }
        : null,
    },
  };
}
