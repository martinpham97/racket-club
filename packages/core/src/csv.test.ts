import { describe, expect, it } from 'vitest';
import { centsToDecimal, invoicesCsv, toCsv } from './csv';

describe('CSV export', () => {
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [2350, '23.50'],
    [-500, '-5.00'],
    [1234567, '12345.67'],
  ])('writes %i cents as %s dollars', (cents, dollars) => {
    expect(centsToDecimal(cents)).toBe(dollars);
  });

  it('refuses fractions of a cent', () => {
    expect(() => centsToDecimal(1.5)).toThrow('Not whole cents');
  });

  it('opens in Excel: BOM, CRLF, quoting, and no formulas from text', () => {
    const csv = toCsv([
      ['Reference', 'Student', 'Owing'],
      ['RC-0001', 'Nguyễn, Linh "Lin"', { decimal: centsToDecimal(-500) }],
      ['RC-0002', '=HYPERLINK("x")', 3],
    ]);
    expect(csv).toBe(
      '\uFEFFReference,Student,Owing\r\n' +
        'RC-0001,"Nguyễn, Linh ""Lin""",-5.00\r\n' +
        `RC-0002,"'=HYPERLINK(""x"")",3\r\n`,
    );
  });

  it('lists invoices with local times, dollars and what is owed', () => {
    const row = {
      reference: 'RC-0001',
      studentName: 'Linh',
      studentEmail: 'linh@example.com',
      createdAt: '2026-12-01T00:00:00.000Z',
      dueAt: '2026-12-07T07:00:00.000Z',
      status: 'part_paid',
      totalCents: 12500,
      paidCents: 4050,
      currency: 'AUD',
    };
    expect(
      invoicesCsv([row, { ...row, reference: 'RC-0002', status: 'void' }], 'Australia/Sydney')
        .split('\r\n')
        .slice(0, 3),
    ).toEqual([
      '\uFEFFReference,Student,Email,Issued,Due,Status,Total,Paid,Owing,Currency',
      'RC-0001,Linh,linh@example.com,2026-12-01 11:00,2026-12-07 18:00,part_paid,125.00,40.50,84.50,AUD',
      'RC-0002,Linh,linh@example.com,2026-12-01 11:00,2026-12-07 18:00,void,125.00,40.50,0.00,AUD',
    ]);
  });
});
