import { createCipheriv, createDecipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, randomInt, scryptSync, timingSafeEqual, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, expandPath, outputFile, readTextInput, resolveInputPath, textInput, writeOutputFile } from '../lib/io.js';
import { base32Decode, base32Encode } from '../lib/base32.js';
import { PACKAGE_ROOT } from '../lib/paths.js';
import { runRegex } from '../lib/safe-regex.js';

// ---------------------------------------------------------------- password_generate

const AMBIGUOUS = /[Il1O0o]/g;
const SETS = {
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  symbols: '!@#$%^&*()-_=+[]{};:,.?/~',
};

let wordlist: string[] | undefined;
function words(): string[] {
  wordlist ??= readFileSync(join(PACKAGE_ROOT, 'data', 'eff_large_wordlist.txt'), 'utf8').split('\n').map((w) => w.trim()).filter(Boolean);
  return wordlist;
}

export function crackTime(bits: number): string {
  // Offline attack at 10^11 guesses per second (a fast GPU rig against a fast hash); half the space on average.
  const seconds = 2 ** bits / 2 / 1e11;
  const units: [string, number][] = [['centuries', 3.15e9], ['years', 3.15e7], ['days', 86400], ['hours', 3600], ['minutes', 60], ['seconds', 1]];
  for (const [u, s] of units) if (seconds >= s) return seconds / s > 1e6 && u === 'centuries' ? 'over a million centuries' : `${Math.round(seconds / s).toLocaleString('en-US')} ${u}`;
  return 'instantly';
}

const strength = (bits: number) => (bits < 40 ? 'very weak' : bits < 60 ? 'weak' : bits < 80 ? 'reasonable' : bits < 100 ? 'strong' : 'very strong');

export function generatePassword(o: { length: number; lower: boolean; upper: boolean; digits: boolean; symbols: boolean; exclude_ambiguous: boolean; custom_symbols?: string }): { value: string; bits: number } {
  const sets = (['lower', 'upper', 'digits', 'symbols'] as const)
    .filter((k) => o[k])
    .map((k) => (k === 'symbols' && o.custom_symbols ? o.custom_symbols : SETS[k]))
    .map((s) => (o.exclude_ambiguous ? s.replace(AMBIGUOUS, '') : s))
    .filter(Boolean);
  if (!sets.length) throw new Error('Enable at least one character set.');
  if (o.length < sets.length) throw new Error(`Length must be at least ${sets.length} to include every selected set.`);
  const all = sets.join('');
  // Guarantee one character from each set, fill the rest from all, then shuffle.
  const chars = [...sets.map((s) => s[randomInt(s.length)]!), ...Array.from({ length: o.length - sets.length }, () => all[randomInt(all.length)]!)];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return { value: chars.join(''), bits: o.length * Math.log2(all.length) };
}

export const passwordGenerate = defineTool({
  name: 'password_generate',
  title: 'Generate passwords and secrets',
  category: 'security',
  description:
    'Generate secure random credentials: password (length and character sets), passphrase (EFF word list), pin, hex, base64 or base64url secrets (e.g. for API keys and session secrets). Shows entropy and estimated offline crack time. Uses a cryptographically secure random source.',
  input: {
    type: z.enum(['password', 'passphrase', 'pin', 'hex', 'base64', 'base64url']).default('password'),
    length: z.number().int().min(4).max(256).default(20).describe('password/pin: characters. hex/base64: bytes of randomness.'),
    count: z.number().int().min(1).max(100).default(1),
    lower: z.boolean().default(true),
    upper: z.boolean().default(true),
    digits: z.boolean().default(true),
    symbols: z.boolean().default(true),
    custom_symbols: z.string().optional().describe('Use these symbols instead of the default set.'),
    exclude_ambiguous: z.boolean().default(false).describe('Leave out I, l, 1, O, 0, o.'),
    words: z.number().int().min(3).max(20).default(5).describe('passphrase: number of words.'),
    separator: z.string().default('-').describe('passphrase: text between words.'),
    capitalize: z.boolean().default(false).describe('passphrase: capitalise each word.'),
    add_number: z.boolean().default(false).describe('passphrase: append a random digit.'),
  },
  example: { type: 'password', length: 16, count: 1, lower: true, upper: true, digits: true, symbols: true, exclude_ambiguous: false, words: 5, separator: '-', capitalize: false, add_number: false },
  run(args) {
    const make = (): { value: string; bits: number } => {
      switch (args.type) {
        case 'password':
          return generatePassword(args);
        case 'passphrase': {
          const list = words();
          let ws = Array.from({ length: args.words }, () => list[randomInt(list.length)]!);
          if (args.capitalize) ws = ws.map((w) => w[0]!.toUpperCase() + w.slice(1));
          let value = ws.join(args.separator);
          let bits = args.words * Math.log2(list.length);
          if (args.add_number) {
            value += args.separator + randomInt(10);
            bits += Math.log2(10);
          }
          return { value, bits };
        }
        case 'pin':
          return { value: Array.from({ length: args.length }, () => randomInt(10)).join(''), bits: args.length * Math.log2(10) };
        case 'hex':
        case 'base64':
        case 'base64url':
          return { value: randomBytes(args.length).toString(args.type), bits: args.length * 8 };
      }
    };
    const results = Array.from({ length: args.count }, make);
    const bits = results[0]!.bits;
    const note = `Entropy: ${Math.round(bits)} bits (${strength(bits)}). Estimated offline crack time: ${crackTime(bits)}.`;
    return { text: `${results.map((r) => r.value).join('\n')}\n\n${note}`, data: { values: results.map((r) => r.value), entropy_bits: bits } };
  },
});

// ---------------------------------------------------------------- encrypt / decrypt

const MAGIC = Buffer.from('GetMCP1');
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** Encrypted layout: "GetMCP1" | salt(16) | iv(12) | ciphertext | tag(16). AES-256-GCM, key = scrypt(passphrase). */
export function encryptBuffer(plain: Buffer, passphrase: string): Buffer {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase.normalize('NFC'), salt, 32, SCRYPT);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, cipher.getAuthTag()]);
}

export function decryptBuffer(blob: Buffer, passphrase: string): Buffer {
  const m = MAGIC.length;
  if (blob.length < m + 44 || !blob.subarray(0, m).equals(MAGIC)) throw new Error('This is not getmcp-encrypted data (missing GetMCP1 header).');
  const salt = blob.subarray(m, m + 16);
  const iv = blob.subarray(m + 16, m + 28);
  const tag = blob.subarray(blob.length - 16);
  const body = blob.subarray(m + 28, blob.length - 16);
  const key = scryptSync(passphrase.normalize('NFC'), salt, 32, SCRYPT);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error('Wrong passphrase, or the data was modified.');
  }
}

const MAX_CRYPT_BYTES = 512 * 1024 * 1024;

export const encrypt = defineTool({
  name: 'encrypt',
  title: 'Encrypt text or a file',
  category: 'security',
  description:
    'Encrypt text or a file with a passphrase (AES-256-GCM, key derived with scrypt). Text comes back as Base64; files are written to output_file (default: <file>.getmcp). Decrypt with the decrypt tool. Note: the passphrase passes through this conversation.',
  input: {
    text: z.string().optional(),
    file: z.string().optional().describe('Absolute path of a file to encrypt.'),
    passphrase: z.string().min(8).describe('At least 8 characters; longer is better.'),
    ...outputFile,
  },
  example: { text: 'secret note', passphrase: 'correct horse battery staple', overwrite: false },
  run(args) {
    if ((args.text === undefined) === (args.file === undefined)) throw new Error('Give exactly one of `text` or `file`.');
    if (args.file !== undefined) {
      const path = resolveInputPath(args.file);
      if (statSync(path).size > MAX_CRYPT_BYTES) throw new Error('Files over 512 MB are not supported.');
      const out = writeOutputFile(args.output_file ?? `${path}.getmcp`, encryptBuffer(readFileSync(path), args.passphrase), args.overwrite);
      return { text: `Encrypted ${path} → ${out}\nKeep the passphrase safe: without it the file cannot be recovered.`, data: { output_file: out } };
    }
    const b64 = encryptBuffer(Buffer.from(args.text!, 'utf8'), args.passphrase).toString('base64');
    return deliver(b64, args);
  },
});

export const decrypt = defineTool({
  name: 'decrypt',
  title: 'Decrypt text or a file',
  category: 'security',
  description: 'Decrypt text (Base64) or a file produced by the encrypt tool, using the same passphrase. Files are written to output_file (default: the name without .getmcp).',
  input: {
    text: z.string().optional().describe('Base64 output of the encrypt tool.'),
    file: z.string().optional().describe('Absolute path of a .getmcp file.'),
    passphrase: z.string(),
    ...outputFile,
  },
  example: { text: 'R2V0TUNQMVXkWAXOiAeVHWE2Z3r429QIKMGbn9l65eogfxhO27NEzLDNoXZjbG6pj/bGvdA=', passphrase: 'example-pass', overwrite: false },
  run(args) {
    if ((args.text === undefined) === (args.file === undefined)) throw new Error('Give exactly one of `text` or `file`.');
    if (args.file !== undefined) {
      const path = resolveInputPath(args.file);
      const plain = decryptBuffer(readFileSync(path), args.passphrase);
      const target = args.output_file ?? (path.endsWith('.getmcp') ? path.slice(0, -'.getmcp'.length) : `${path}.decrypted`);
      const out = writeOutputFile(target, plain, args.overwrite);
      return { text: `Decrypted ${path} → ${out} (${plain.length.toLocaleString('en-US')} bytes)`, data: { output_file: out } };
    }
    const plain = decryptBuffer(Buffer.from(args.text!.replace(/\s+/g, ''), 'base64'), args.passphrase).toString('utf8');
    return deliver(plain, args);
  },
});

// ---------------------------------------------------------------- totp

export function hotp(secret: Buffer, counter: number, digits: number, algorithm: 'sha1' | 'sha256' | 'sha512'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, secret).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}

function parseOtpauth(uri: string) {
  const u = new URL(uri);
  if (u.protocol !== 'otpauth:') throw new Error('Not an otpauth:// URI.');
  const p = u.searchParams;
  return {
    secret: p.get('secret') ?? '',
    digits: Number(p.get('digits') ?? 6),
    period: Number(p.get('period') ?? 30),
    algorithm: (p.get('algorithm') ?? 'SHA1').toLowerCase() as 'sha1' | 'sha256' | 'sha512',
    label: decodeURIComponent(u.pathname.replace(/^\/+/, '')),
    issuer: p.get('issuer') ?? undefined,
  };
}

export const totp = defineTool({
  name: 'totp',
  title: 'Two-factor (TOTP) codes',
  category: 'security',
  description:
    'Time-based one-time passwords (Google Authenticator style): generate the current code from a Base32 secret or otpauth:// URI, verify a code, or create a new secret with its otpauth:// URI (render it as a QR code with the qr_code tool).',
  input: {
    op: z.enum(['code', 'verify', 'new_secret']).default('code'),
    secret: z.string().optional().describe('Base32 secret, or an otpauth:// URI.'),
    code: z.string().optional().describe('verify: the code to check.'),
    digits: z.number().int().min(6).max(8).default(6),
    period: z.number().int().min(15).max(120).default(30),
    algorithm: z.enum(['sha1', 'sha256', 'sha512']).default('sha1'),
    window: z.number().int().min(0).max(10).default(1).describe('verify: accept codes this many periods early or late.'),
    account: z.string().default('user@example.com').describe('new_secret: account label.'),
    issuer: z.string().default('getmcp').describe('new_secret: service name.'),
  },
  example: { op: 'code', secret: 'JBSWY3DPEHPK3PXP', digits: 6, period: 30, algorithm: 'sha1', window: 1, account: 'user@example.com', issuer: 'getmcp' },
  run(args) {
    if (args.op === 'new_secret') {
      const secret = base32Encode(randomBytes(20)).replace(/=+$/, '');
      const label = encodeURIComponent(`${args.issuer}:${args.account}`);
      const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(args.issuer)}&algorithm=${args.algorithm.toUpperCase()}&digits=${args.digits}&period=${args.period}`;
      return { text: `Secret: ${secret}\nURI: ${uri}\nCurrent code: ${hotp(base32Decode(secret), Math.floor(Date.now() / 1000 / args.period), args.digits, args.algorithm)}`, data: { secret, uri } };
    }
    if (!args.secret) throw new Error(`${args.op} needs \`secret\`.`);
    const cfg = args.secret.startsWith('otpauth://') ? parseOtpauth(args.secret) : { secret: args.secret, digits: args.digits, period: args.period, algorithm: args.algorithm, label: undefined, issuer: undefined };
    const key = base32Decode(cfg.secret);
    if (!key.length) throw new Error('The secret is empty.');
    const now = Date.now() / 1000;
    const counter = Math.floor(now / cfg.period);
    if (args.op === 'code') {
      const code = hotp(key, counter, cfg.digits, cfg.algorithm);
      const left = Math.ceil(cfg.period - (now % cfg.period));
      return { text: `${code}  (valid for ${left} more second${left === 1 ? '' : 's'}; next: ${hotp(key, counter + 1, cfg.digits, cfg.algorithm)})${cfg.label ? `\n${cfg.issuer ? cfg.issuer + ' · ' : ''}${cfg.label}` : ''}`, data: { code, seconds_left: left } };
    }
    const given = (args.code ?? '').replace(/\s/g, '');
    for (let d = -args.window; d <= args.window; d++) {
      const expected = hotp(key, counter + d, cfg.digits, cfg.algorithm);
      if (given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
        return { text: `Valid${d === 0 ? '' : ` (${Math.abs(d)} period${Math.abs(d) > 1 ? 's' : ''} ${d < 0 ? 'old' : 'early'})`}.`, data: { valid: true, drift: d } };
      }
    }
    return { text: 'Invalid code.', data: { valid: false } };
  },
});

// ---------------------------------------------------------------- keypair_generate

function sshString(b: Buffer | string): Buffer {
  const data = typeof b === 'string' ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, data]);
}
function sshMpint(b64url: string): Buffer {
  let b = Buffer.from(b64url, 'base64url');
  while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1);
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return sshString(b);
}
function wrap(b64: string, width: number) {
  return b64.match(new RegExp(`.{1,${width}}`, 'g'))!.join('\n');
}

/** OpenSSH public blob and unencrypted openssh-key-v1 private key for Ed25519 or RSA keys. */
export function toOpenSsh(privateKey: KeyObject, comment: string): { publicLine: string; privatePem: string; fingerprint: string } {
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, string>;
  let type: string;
  let pubBlob: Buffer;
  let privFields: Buffer;
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
    type = 'ssh-ed25519';
    const pub = Buffer.from(jwk.x!, 'base64url');
    const seed = Buffer.from(jwk.d!, 'base64url');
    pubBlob = Buffer.concat([sshString(type), sshString(pub)]);
    privFields = Buffer.concat([sshString(type), sshString(pub), sshString(Buffer.concat([seed, pub]))]);
  } else if (jwk.kty === 'RSA') {
    type = 'ssh-rsa';
    pubBlob = Buffer.concat([sshString(type), sshMpint(jwk.e!), sshMpint(jwk.n!)]);
    privFields = Buffer.concat([sshString(type), sshMpint(jwk.n!), sshMpint(jwk.e!), sshMpint(jwk.d!), sshMpint(jwk.qi!), sshMpint(jwk.p!), sshMpint(jwk.q!)]);
  } else throw new Error('OpenSSH format is supported for Ed25519 and RSA keys.');
  const check = randomBytes(4);
  let priv = Buffer.concat([check, check, privFields, sshString(comment)]);
  const pad = (8 - (priv.length % 8)) % 8;
  priv = Buffer.concat([priv, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), sshString('none'), sshString('none'), sshString(''), Buffer.from([0, 0, 0, 1]), sshString(pubBlob), sshString(priv)]);
  return {
    publicLine: `${type} ${pubBlob.toString('base64')}${comment ? ' ' + comment : ''}`,
    privatePem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrap(body.toString('base64'), 70)}\n-----END OPENSSH PRIVATE KEY-----\n`,
    fingerprint: `SHA256:${createHash('sha256').update(pubBlob).digest('base64').replace(/=+$/, '')}`,
  };
}

export const keypairGenerate = defineTool({
  name: 'keypair_generate',
  title: 'Generate key pairs',
  category: 'security',
  description:
    'Generate a public/private key pair: ssh (Ed25519 or RSA, in OpenSSH format for ~/.ssh), rsa (PEM, 2048–4096 bits), ec (P-256/P-384 PEM) or ed25519 (PEM). Prefer output_dir so the private key is written to a file with owner-only permissions instead of appearing in the conversation.',
  input: {
    type: z.enum(['ssh', 'rsa', 'ec', 'ed25519']).default('ssh'),
    algorithm: z.enum(['ed25519', 'rsa']).default('ed25519').describe('ssh: key algorithm.'),
    bits: z.union([z.literal(2048), z.literal(3072), z.literal(4096)]).default(3072).describe('RSA key size.'),
    curve: z.enum(['P-256', 'P-384', 'P-521']).default('P-256').describe('ec: curve.'),
    comment: z.string().default('').describe('ssh: comment, usually an email or user@host.'),
    output_dir: z.string().optional().describe('Folder to write the keys into (private key with mode 600).'),
    name: z.string().default('id_getmcp').describe('File name stem when writing to output_dir (e.g. id_ed25519).'),
    overwrite: z.boolean().default(false),
  },
  example: { type: 'ed25519', algorithm: 'ed25519', bits: 2048, curve: 'P-256', comment: '', name: 'id_getmcp', overwrite: false },
  run(args) {
    let publicKey: string;
    let privateKey: string;
    let fingerprint: string | undefined;
    let label: string;
    const algo = args.type === 'ssh' ? args.algorithm : args.type;
    const pair =
      algo === 'rsa'
        ? generateKeyPairSync('rsa', { modulusLength: args.bits })
        : algo === 'ec'
          ? generateKeyPairSync('ec', { namedCurve: args.curve })
          : generateKeyPairSync('ed25519');
    if (args.type === 'ssh') {
      const ssh = toOpenSsh(pair.privateKey, args.comment);
      publicKey = ssh.publicLine + '\n';
      privateKey = ssh.privatePem;
      fingerprint = ssh.fingerprint;
      label = `SSH ${args.algorithm === 'rsa' ? `RSA ${args.bits}` : 'Ed25519'}`;
    } else {
      publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }) as string;
      privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      fingerprint = `SHA256:${createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('base64').replace(/=+$/, '')}`;
      label = args.type === 'rsa' ? `RSA ${args.bits}` : args.type === 'ec' ? `EC ${args.curve}` : 'Ed25519';
    }
    if (args.output_dir) {
      const dir = expandPath(args.output_dir);
      const privPath = join(dir, args.type === 'ssh' ? args.name : `${args.name}.pem`);
      const pubPath = args.type === 'ssh' ? `${privPath}.pub` : join(dir, `${args.name}.pub.pem`);
      if (!args.overwrite && (existsSync(privPath) || existsSync(pubPath))) throw new Error(`${privPath} or its public key already exists. Pass overwrite: true or choose another name.`);
      writeOutputFile(privPath, privateKey, true);
      chmodSync(privPath, 0o600);
      writeOutputFile(pubPath, publicKey, true);
      return {
        text: `${label} key pair written.\nPrivate key: ${privPath} (mode 600)\nPublic key: ${pubPath}\nFingerprint: ${fingerprint}\n\n${publicKey.trim()}`,
        data: { private_key_file: privPath, public_key_file: pubPath, public_key: publicKey, fingerprint },
      };
    }
    return {
      text: `${label} key pair. Fingerprint: ${fingerprint}\n\nPUBLIC KEY:\n${publicKey.trim()}\n\nPRIVATE KEY (keep secret; pass output_dir next time to write it to a file instead):\n${privateKey.trim()}`,
      data: { public_key: publicKey, private_key: privateKey, fingerprint },
    };
  },
});

// ---------------------------------------------------------------- text_redact

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

export const REDACTORS: Record<string, { re: RegExp; label: string; check?: (m: string) => boolean }> = {
  emails: { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, label: 'EMAIL' },
  phones: { re: /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){1,4}(?!\w)/g, label: 'PHONE', check: (m) => { const n = m.replace(/\D/g, '').length; return n >= 9 && n <= 15 && !/^\d{4}-\d{2}-\d{2}$/.test(m); } },
  credit_cards: { re: /\b(?:\d[ -]?){12,18}\d\b/g, label: 'CARD', check: (m) => luhn(m.replace(/\D/g, '')) },
  ssn: { re: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g, label: 'SSN' },
  ipv4: { re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, label: 'IP' },
  ipv6: { re: /\b(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4}\b|\b(?:[A-Fa-f0-9]{1,4}:){1,6}:(?:[A-Fa-f0-9]{1,4}:?){0,6}[A-Fa-f0-9]{0,4}\b/g, label: 'IP', check: (m) => m.includes(':') && m.replace(/:/g, '').length >= 4 },
  urls: { re: /\bhttps?:\/\/[^\s<>"')\]]+/gi, label: 'URL' },
  iban: { re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, label: 'IBAN' },
  secrets: {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|gh[ousr]_[A-Za-z0-9]{36}|xox[abpors]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20}|sk_live_[A-Za-z0-9]{24,}|rk_live_[A-Za-z0-9]{24,}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
    label: 'SECRET',
  },
};

export const REDACT_ORDER = ['secrets', 'credit_cards', 'ssn', 'iban', 'emails', 'urls', 'ipv6', 'ipv4', 'phones'];

export const textRedact = defineTool({
  name: 'text_redact',
  title: 'Redact personal data and secrets',
  category: 'security',
  description:
    'Hide sensitive data in text before sharing: emails, phones, credit_cards (Luhn-checked), ssn, ipv4, ipv6, urls, iban, secrets (API keys and tokens for OpenAI, Anthropic, GitHub, AWS, Google, Slack, Stripe, npm, JWTs, private keys), plus custom words and regex patterns. Replace with [LABEL], a block mask, or keep the last 4 characters.',
  input: {
    ...textInput,
    types: z.array(z.enum(Object.keys(REDACTORS) as [string, ...string[]])).default(Object.keys(REDACTORS)).describe('What to redact (default: all types).'),
    terms: z.array(z.string()).default([]).describe('Extra words or names to redact (case-insensitive, whole word).'),
    patterns: z.array(z.string()).default([]).describe('Extra regular expressions to redact.'),
    style: z.enum(['label', 'mask', 'partial']).default('label').describe('label: [EMAIL]. mask: █████. partial: keep the last 4 characters.'),
    ...outputFile,
  },
  example: { text: 'Mail ann@x.io, card 4111 1111 1111 1111, key sk-proj-abcdefghijklmnopqrstuvwx', types: ['emails', 'credit_cards', 'secrets'], terms: [], patterns: [], style: 'label', overwrite: false },
  run(args) {
    let text = readTextInput(args);
    const counts: Record<string, number> = {};
    const replace = (m: string, label: string) => {
      counts[label] = (counts[label] ?? 0) + 1;
      if (args.style === 'mask') return '█'.repeat(Math.min(m.length, 12));
      if (args.style === 'partial') return m.length > 6 ? '•'.repeat(Math.min(m.length - 4, 12)) + m.slice(-4) : '•'.repeat(m.length);
      return `[${label}]`;
    };
    // Most specific first: a key inside a URL, or a card number, must not be eaten by a broader rule (phones last).
    const order = REDACT_ORDER.filter((t) => args.types.includes(t));
    for (const t of order) {
      const r = REDACTORS[t]!;
      text = text.replace(new RegExp(r.re.source, r.re.flags), (m) => (r.check && !r.check(m) ? m : replace(m, r.label)));
    }
    for (const term of args.terms.filter(Boolean)) {
      const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'giu'), (m) => replace(m, 'REDACTED'));
    }
    for (const p of args.patterns) {
      const hits = runRegex(p, 'g', text, (re, input) => [...input.matchAll(re)].map((m) => [m.index ?? 0, m[0].length] as [number, number]));
      for (const [idx, len] of hits.reverse()) if (len > 0) text = text.slice(0, idx) + replace(text.slice(idx, idx + len), 'REDACTED') + text.slice(idx + len);
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const summary = total ? `Redacted ${total} item(s): ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}.` : 'Nothing to redact was found.';
    return deliver(text, args, summary);
  },
});

export const SECURITY_TOOLS = [passwordGenerate, encrypt, decrypt, totp, keypairGenerate, textRedact];
