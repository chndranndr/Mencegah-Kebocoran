import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

// ISO 32000-1 §7.6.3.3 Standard Security Handler 32-byte padding string
const PDF_PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
  0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

export const DEFAULT_BCA_PDF_LINES = [
  'PT BANK CENTRAL ASIA TBK',
  'REKENING TAHAPAN BCA - E-STATEMENT',
  'PERIODE : DESEMBER 2026',
  'SALDO AWAL : 5.000.000,00',
  'TANGGAL  KETERANGAN  CBG  MUTASI  SALDO',
  '01/12/2026 TRSF E-BANKING DB 0112/FTSCY/WS95011 101000.00 SHOPEEPAY VA 122081200000000 0000 101.000,00 DB 4.899.000,00',
  '02/12/2026 QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA 0000 35.000,00 DB 4.864.000,00',
  '05/12/2026 BI-FAST CR TRANSFER DARI PT CONTOH MAKMUR GAJI 0000 12.500.000,00 CR 17.364.000,00',
  '31/12/2026 BIAYA ADM 0000 15.000,00 DB 17.349.000,00',
  'SALDO AKHIR : 17.349.000,00',
];

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

/**
 * Pure-JS RC4 (KSA + PRGA) so we never depend on OpenSSL 3 legacy provider.
 */
export function rc4(keyBytes, dataBytes) {
  const key = Buffer.isBuffer(keyBytes) ? keyBytes : Buffer.from(keyBytes);
  const data = Buffer.isBuffer(dataBytes) ? dataBytes : Buffer.from(dataBytes);
  if (key.length === 0) {
    throw new Error('RC4 key must be non-empty');
  }

  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    s[i] = i;
  }

  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }

  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function padPassword(password) {
  const raw = Buffer.from(String(password ?? ''), 'latin1');
  if (raw.length >= 32) {
    return raw.subarray(0, 32);
  }
  return Buffer.concat([raw, PDF_PADDING.subarray(0, 32 - raw.length)]);
}

function xorKey(key, byteVal) {
  const out = Buffer.allocUnsafe(key.length);
  for (let i = 0; i < key.length; i += 1) {
    out[i] = key[i] ^ byteVal;
  }
  return out;
}

/**
 * ISO 32000-1 Algorithm 3 (Compute O value, R=3, 128-bit).
 */
function computeOValue(ownerPassword, userPassword) {
  const ownerSrc = ownerPassword && ownerPassword.length > 0 ? ownerPassword : userPassword;
  let hash = md5(padPassword(ownerSrc));
  for (let i = 0; i < 50; i += 1) {
    hash = md5(hash);
  }
  const rc4Key = hash.subarray(0, 16);
  let val = rc4(rc4Key, padPassword(userPassword));
  for (let i = 1; i <= 19; i += 1) {
    val = rc4(xorKey(rc4Key, i), val);
  }
  return val;
}

/**
 * ISO 32000-1 Algorithm 2 (Compute file encryption key, R=3, 128-bit, P=-4).
 */
function computeFileKey(userPassword, oValue, permissionsInt, fileIdBuf) {
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(permissionsInt, 0);
  let hash = md5(Buffer.concat([padPassword(userPassword), oValue, pBuf, fileIdBuf]));
  for (let i = 0; i < 50; i += 1) {
    hash = md5(hash.subarray(0, 16));
  }
  return hash.subarray(0, 16);
}

/**
 * ISO 32000-1 Algorithm 5 (Compute U value, R=3).
 */
function computeUValue(fileKey, fileIdBuf) {
  const hash = md5(Buffer.concat([PDF_PADDING, fileIdBuf]));
  let val = rc4(fileKey, hash);
  for (let i = 1; i <= 19; i += 1) {
    val = rc4(xorKey(fileKey, i), val);
  }
  return Buffer.concat([val, Buffer.alloc(16, 0x00)]);
}

/**
 * ISO 32000-1 Algorithm 1 (Per-object encryption key).
 */
function computeObjectKey(fileKey, objNum, genNum = 0) {
  const suffix = Buffer.from([
    objNum & 0xff,
    (objNum >> 8) & 0xff,
    (objNum >> 16) & 0xff,
    genNum & 0xff,
    (genNum >> 8) & 0xff,
  ]);
  const hash = md5(Buffer.concat([fileKey, suffix]));
  const keyLen = Math.min(fileKey.length + 5, 16);
  return hash.subarray(0, keyLen);
}

function escapePdfLiteral(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function unescapePdfLiteral(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
      i += 1;
    } else {
      out += str[i];
    }
  }
  return out;
}

function buildContentStream(lines) {
  const parts = ['BT', '/F1 10 Tf', '36 756 Td', '14 TL'];
  for (const line of lines) {
    parts.push(`(${escapePdfLiteral(line)}) Tj T*`);
  }
  parts.push('ET\n');
  return Buffer.from(parts.join('\n'), 'latin1');
}

function extractLinesFromContentStream(streamText) {
  const lines = [];
  const re = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m;
  while ((m = re.exec(streamText)) !== null) {
    lines.push(unescapePdfLiteral(m[1]));
  }
  return lines;
}

/**
 * Generates a valid ISO 32000-1 PDF 1.4 document containing BCA e-Statement text lines.
 * When `password` is non-null, encrypts the document with Standard Security Handler R=3 (RC4-128).
 */
export function generateBcaPdf({
  lines = DEFAULT_BCA_PDF_LINES,
  password = null,
  ownerPassword = null,
  fileIdHex = '0123456789abcdef0123456789abcdef',
} = {}) {
  if (!/^[0-9a-fA-F]{32}$/.test(fileIdHex)) {
    throw new Error('fileIdHex must be 32 hex characters (16 bytes)');
  }
  const fileIdBuf = Buffer.from(fileIdHex, 'hex');
  const fileIdUpper = fileIdHex.toUpperCase();
  const permissions = -4; // standard allow-print/copy bitmask (-4 = 0xFFFFFFFC)

  const plaintextStream = buildContentStream(lines);
  let streamBytes = plaintextStream;
  let encryptObj = null;

  if (password !== null && password !== undefined) {
    const oValue = computeOValue(ownerPassword, password);
    const fileKey = computeFileKey(password, oValue, permissions, fileIdBuf);
    const uValue = computeUValue(fileKey, fileIdBuf);
    const obj4Key = computeObjectKey(fileKey, 4, 0);
    streamBytes = rc4(obj4Key, plaintextStream);
    encryptObj = Buffer.from(
      `6 0 obj\n<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${permissions} /O <${oValue.toString('hex').toUpperCase()}> /U <${uValue.toString('hex').toUpperCase()}> >>\nendobj\n`,
      'latin1',
    );
  }

  const chunks = [];
  let offset = 0;
  const push = (buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'latin1');
    chunks.push(b);
    offset += b.length;
  };

  // Binary comment header per ISO 32000-1 §7.5.2
  push(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const offsets = [0]; // index 0 = free head

  const objects = [
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'),
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
      'latin1',
    ),
    Buffer.concat([
      Buffer.from(`4 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`, 'latin1'),
      streamBytes,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]),
    Buffer.from(
      '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
      'latin1',
    ),
  ];

  if (encryptObj) {
    objects.push(encryptObj);
  }

  for (const objBuf of objects) {
    offsets.push(offset);
    push(objBuf);
  }

  const xrefOffset = offset;
  const totalObjects = offsets.length;
  const xrefLines = [`xref`, `0 ${totalObjects}`, `0000000000 65535 f `];
  for (let i = 1; i < totalObjects; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  push(`${xrefLines.join('\n')}\n`);

  const encryptRef = encryptObj ? ' /Encrypt 6 0 R' : '';
  const trailer =
    `trailer\n<< /Size ${totalObjects} /Root 1 0 R${encryptRef} /ID [<${fileIdUpper}> <${fileIdUpper}>] >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;
  push(trailer);

  return Buffer.concat(chunks);
}

/**
 * Pure-JS verifier/decryptor for PDFs produced by `generateBcaPdf`.
 * Validates `/Encrypt` dictionary & U value against `password` (throwing on wrong password),
 * then decrypts Obj 4 stream back to plaintext lines.
 */
export function decryptGeneratedBcaPdf(pdfBuffer, password = null) {
  const buf = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
  const latin = buf.toString('latin1');

  const obj4Match = /4 0 obj\s*<<\s*\/Length\s+(\d+)\s*>>\s*stream\r?\n/.exec(latin);
  if (!obj4Match) {
    throw new Error('Could not locate Obj 4 content stream in PDF');
  }
  const streamLen = Number.parseInt(obj4Match[1], 10);
  const streamStart = obj4Match.index + obj4Match[0].length;
  const rawStream = buf.subarray(streamStart, streamStart + streamLen);

  const hasEncrypt = /\/Encrypt\s+6\s+0\s+R/.test(latin);
  if (!hasEncrypt) {
    const decryptedStream = rawStream.toString('latin1');
    return {
      encrypted: false,
      decryptedStream,
      lines: extractLinesFromContentStream(decryptedStream),
    };
  }

  if (password === null || password === undefined) {
    throw new Error('PDF is encrypted and requires a password');
  }

  const oMatch = /\/O\s*<([0-9A-Fa-f]{64})>/.exec(latin);
  const uMatch = /\/U\s*<([0-9A-Fa-f]{64})>/.exec(latin);
  const pMatch = /\/P\s*(-?\d+)/.exec(latin);
  const idMatch = /\/ID\s*\[\s*<([0-9A-Fa-f]{32})>/.exec(latin);
  if (!oMatch || !uMatch || !pMatch || !idMatch) {
    throw new Error('Malformed /Encrypt or /ID dictionary in PDF');
  }

  const oValue = Buffer.from(oMatch[1], 'hex');
  const storedU = Buffer.from(uMatch[1], 'hex');
  const permissions = Number.parseInt(pMatch[1], 10);
  const fileIdBuf = Buffer.from(idMatch[1], 'hex');

  const fileKey = computeFileKey(password, oValue, permissions, fileIdBuf);
  const expectedU = computeUValue(fileKey, fileIdBuf);

  if (!crypto.timingSafeEqual(storedU.subarray(0, 16), expectedU.subarray(0, 16))) {
    throw new Error('Invalid PDF password: U value mismatch');
  }

  const obj4Key = computeObjectKey(fileKey, 4, 0);
  const decryptedBuf = rc4(obj4Key, rawStream);
  const decryptedStream = decryptedBuf.toString('latin1');
  return {
    encrypted: true,
    decryptedStream,
    lines: extractLinesFromContentStream(decryptedStream),
  };
}

/**
 * Loads an anonymized BCA fixture from `fixtures/anonymized/bca/<filename>` if it exists on disk.
 * Returns null if not present.
 */
export function loadOptionalBcaFixture(filename) {
  const fullPath = path.join(REPO_ROOT, 'fixtures', 'anonymized', 'bca', filename);
  if (!fs.existsSync(fullPath)) {
    return null;
  }
  return fs.readFileSync(fullPath);
}
