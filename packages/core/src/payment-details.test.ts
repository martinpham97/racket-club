import { describe, expect, it } from 'vitest';
import { parsePaymentDetails } from './payment-details';

const bank = { accountName: 'Linh Nguyen', bsb: '062 000', accountNumber: '1234 5678' };

describe('parsePaymentDetails', () => {
  it('accepts an email, mobile or ABN PayID, kept ready to paste', () => {
    const payIds = ['coach@example.com', '0412 345 678', '+61412345678', '51 824 753 556'].map(
      (payId) => parsePaymentDetails({ payId }),
    );
    expect(payIds.map((r) => r.kind === 'valid' && r.value.payId)).toEqual([
      'coach@example.com',
      '0412345678',
      '+61412345678',
      '51824753556',
    ]);
  });

  it('stores a bank account with the BSB as 062-000', () => {
    expect(parsePaymentDetails({ payId: '', bankAccount: bank })).toEqual({
      kind: 'valid',
      value: {
        payId: null,
        bankAccount: { accountName: 'Linh Nguyen', bsb: '062-000', accountNumber: '12345678' },
      },
    });
  });

  it('treats a blank form as nothing offered', () => {
    expect(parsePaymentDetails({ payId: ' ', bankAccount: { bsb: '' } })).toEqual({
      kind: 'valid',
      value: { payId: null, bankAccount: null },
    });
    expect(parsePaymentDetails(null)).toMatchObject({ kind: 'valid' });
  });

  it('names each field that is wrong, including a half-filled bank account', () => {
    expect(
      parsePaymentDetails({
        payId: '0312345678',
        bankAccount: { bsb: '06200', accountNumber: '12' },
      }),
    ).toEqual({
      kind: 'invalid',
      fields: ['payId', 'bankAccount.accountName', 'bankAccount.bsb', 'bankAccount.accountNumber'],
    });
    expect(
      parsePaymentDetails({ bankAccount: { ...bank, accountName: 'x'.repeat(61) } }),
    ).toMatchObject({ fields: ['bankAccount.accountName'] });
  });
});
