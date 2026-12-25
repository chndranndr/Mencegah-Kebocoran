import { formatMinor, parseDecimalToMinor } from './decimal.mjs';

export const ANDROID_ALLOWLIST = [
  'com.bca.mybca.omni.android',
  'com.bca',
  'com.shopeepay.id',
  'com.shopee.id',
];

/**
 * Canonical unquoted Indonesian KlikBCA CSV matching fixtures/anonymized/bca/sample-statement.csv.
 * Starting balance: 5000000.00 -> Final balance: 17349000.00.
 */
export const SAMPLE_BCA_CSV = [
  'Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo',
  '01/12/2026,"TRSF E-BANKING DB 0112/FTSCY/WS95011 101000.00 SHOPEEPAY VA 122081200000000",0000,101.000,00,DB,4.899.000,00',
  '02/12/2026,"QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA",0000,35.000,00,DB,4.864.000,00',
  '05/12/2026,"BI-FAST CR TRANSFER DARI PT CONTOH MAKMUR GAJI",0000,12.500.000,00,CR,17.364.000,00',
  '31/12/2026,"BIAYA ADM",0000,15.000,00,DB,17.349.000,00',
  '',
].join('\n');

function formatIndonesianFromMinor(minor) {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const intPart = (abs / 100n).toString();
  const fracPart = (abs % 100n).toString().padStart(2, '0');
  const withDots = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${neg ? '-' : ''}${withDots},${fracPart}`;
}

function formatInternationalFromMinor(minor) {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const intPart = (abs / 100n).toString();
  const fracPart = (abs % 100n).toString().padStart(2, '0');
  const withCommas = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${withCommas}.${fracPart}`;
}

function quoteCsv(val) {
  return `"${String(val).replace(/"/g, '""')}"`;
}

/**
 * Builds an unquoted Indonesian comma-decimal KlikBCA CSV (8-token rows).
 * Each row: { date, description, branch = '0000', amount, direction: 'DB'|'CR', balance }
 */
export function buildIndonesianBcaCsv(rows) {
  const lines = ['Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo'];
  for (const r of rows) {
    const amtId = formatIndonesianFromMinor(parseDecimalToMinor(r.amount, 2));
    const balId = formatIndonesianFromMinor(parseDecimalToMinor(r.balance, 2));
    lines.push(
      `${r.date},${quoteCsv(r.description)},${r.branch ?? '0000'},${amtId},${r.direction},${balId}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Builds an RFC-4180 quoted international KlikBCA CSV with optional metadata headers and footers.
 */
export function buildInternationalBcaCsv({
  includeMetadata = true,
  includeFooter = true,
  rows = [
    {
      date: '03/12/2026',
      description: 'QRIS 0312 KOPITIAM MENTENG JAKARTA',
      branch: '0000',
      amount: '45000.00',
      direction: 'DB',
      balance: '4955000.00',
    },
    {
      date: '04/12/2026',
      description: 'BI-FAST CR BONUS PROYEK PT NUSANTARA',
      branch: '0000',
      amount: '1250000.00',
      direction: 'CR',
      balance: '6205000.00',
    },
  ],
} = {}) {
  const lines = [];
  if (includeMetadata) {
    lines.push('No. Rekening,0123456789');
    lines.push('Nama,PENGGUNA CONTOH');
    lines.push('Periode,01/12/2026 - 31/12/2026');
    lines.push('Mata Uang,IDR');
    lines.push('');
  }
  lines.push('Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo');
  for (const r of rows) {
    const amtIntl = formatInternationalFromMinor(parseDecimalToMinor(r.amount, 2));
    const balIntl = formatInternationalFromMinor(parseDecimalToMinor(r.balance, 2));
    lines.push(
      `${r.date},${quoteCsv(r.description)},${r.branch ?? '0000'},"${amtIntl}",${r.direction},"${balIntl}"`,
    );
  }
  if (includeFooter) {
    lines.push('');
    lines.push('Saldo Awal,"5,000,000.00"');
    lines.push('Mutasi Kredit,"1,250,000.00"');
    lines.push('Mutasi Debet,"45,000.00"');
    lines.push('Saldo Akhir,"6,205,000.00"');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Builds a 5-column KlikBCA CSV where Jumlah merges amount + DB/CR (e.g. "250,000.00 DB").
 */
export function buildFiveColBcaCsv(
  rows = [
    {
      date: '10/12/2026',
      description: 'DEBIT CARD SUPERINDO KEMANG',
      branch: '0000',
      amount: '250000.00',
      direction: 'DB',
      balance: '4750000.00',
    },
    {
      date: '12/12/2026',
      description: 'TRSF E-BANKING CR REIMBURSE KANTOR',
      branch: '0000',
      amount: '1500000.00',
      direction: 'CR',
      balance: '6250000.00',
    },
  ],
) {
  const lines = ['Tanggal,Keterangan,Cabang,Jumlah,Saldo'];
  for (const r of rows) {
    const amtIntl = formatInternationalFromMinor(parseDecimalToMinor(r.amount, 2));
    const balIntl = formatInternationalFromMinor(parseDecimalToMinor(r.balance, 2));
    lines.push(
      `${r.date},${quoteCsv(r.description)},${r.branch ?? '0000'},"${amtIntl} ${r.direction}","${balIntl}"`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Builds a KlikBCA CSV containing RFC-4180 multi-line quoted descriptions and a PEND row.
 */
export function buildMultiLineAndPendBcaCsv() {
  return [
    'Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo',
    '14/12/2026,"TRSF E-BANKING DB\n1412/FTSCY/WS95011\nTOKOPEDIA BELANJA BULANAN",0000,"320,500.00",DB,"4,679,500.00"',
    'PEND,"QRIS PENDING WARUNG BAKSO SOLO",0000,"28,000.00",DB,"4,651,500.00"',
    '15/12/2026,"BI-FAST CR\nTRANSFER KLIEN FREELANCE",0000,"2,000,000.00",CR,"6,651,500.00"',
    '',
  ].join('\n');
}

/**
 * Builds a CSV with 2 valid rows and 3 malformed rows (bad date, non-numeric amount, bad DB/CR).
 */
export function buildMalformedBcaCsv() {
  return [
    'Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo',
    '02/12/2026,"QRIS VALID WARUNG SATE",0000,"50,000.00",DB,"4,950,000.00"',
    '99/99/2026,"BARIS TANGGAL TIDAK VALID",0000,"10,000.00",DB,"4,940,000.00"',
    '03/12/2026,"BARIS NOMINAL RUSAK",0000,"BUKAN_ANGKA",DB,"4,940,000.00"',
    '04/12/2026,"BARIS TIPE TIDAK DIKENAL",0000,"25,000.00",XX,"4,915,000.00"',
    '05/12/2026,"BI-FAST CR VALID BONUS",0000,"200,000.00",CR,"5,150,000.00"',
    '',
  ].join('\n');
}

/**
 * Deterministically generates a 500-row KlikBCA CSV with exact BigInt running balance,
 * including cent precision (.25/.50/.75) and same-day identical-amount transactions.
 */
export function buildSynthetic500RowBcaCsv(openingBalance = '50000000.00') {
  const rowCount = 500;
  let runningMinor = parseDecimalToMinor(openingBalance, 2);
  let totalIncomeMinor = 0n;
  let totalExpenseMinor = 0n;

  const lines = ['Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo'];
  const centsPattern = [0n, 25n, 50n, 75n];
  const merchants = [
    'WARUNG KOPI NUSANTARA',
    'ALFAMART SUDIRMAN',
    'INDOMARET KUNINGAN',
    'GOFOOD AYAM GEPREK',
    'PLN PASCABAYAR',
    'SUPERINDO SENAYAN',
    'APOTEK KIMIA FARMA',
    'TRANSJAKARTA QRIS',
  ];

  for (let i = 0; i < rowCount; i += 1) {
    // Spread across Dec 2026 (days 1..28), intentionally producing same-day duplicates on pairs
    const day = (Math.floor(i / 18) % 28) + 1;
    const dateStr = `${String(day).padStart(2, '0')}/12/2026`;
    const isCredit = i % 10 === 0;

    let amountMinor;
    let desc;
    if (isCredit) {
      // Income row
      amountMinor = 15000000n + BigInt((i % 5) * 250000) + centsPattern[i % 4];
      desc = `BI-FAST CR PEMASUKAN KLIEN BATCH ${String(i + 1).padStart(3, '0')}`;
      runningMinor += amountMinor;
      totalIncomeMinor += amountMinor;
    } else if (i === 21 || i === 22) {
      // Intentional same-day identical-amount & identical-description rows (both on 02/12/2026,
      // non-multiples of 10 so never shadowed by isCredit) to verify occurrence index
      amountMinor = 3500000n;
      desc = 'QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA';
      runningMinor -= amountMinor;
      totalExpenseMinor += amountMinor;
    } else {
      amountMinor = BigInt(1500 + ((i * 37) % 9000)) * 100n + centsPattern[i % 4];
      const merchant = merchants[i % merchants.length];
      desc = `QRIS ${String(day).padStart(2, '0')}12 ${merchant} REF${String(i + 1).padStart(4, '0')}`;
      runningMinor -= amountMinor;
      totalExpenseMinor += amountMinor;
    }

    const dir = isCredit ? 'CR' : 'DB';
    const amtIntl = formatInternationalFromMinor(amountMinor);
    const balIntl = formatInternationalFromMinor(runningMinor);
    lines.push(`${dateStr},${quoteCsv(desc)},0000,"${amtIntl}",${dir},"${balIntl}"`);
  }

  return {
    csv: `${lines.join('\n')}\n`,
    openingBalance: formatMinor(parseDecimalToMinor(openingBalance, 2), 2),
    expectedFinalBalance: formatMinor(runningMinor, 2),
    expectedTotalIncome: formatMinor(totalIncomeMinor, 2),
    expectedTotalExpense: formatMinor(totalExpenseMinor, 2),
    rowCount,
  };
}
