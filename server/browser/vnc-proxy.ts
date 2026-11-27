import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { BrowserControl } from './control.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_WS_BUFFER_BYTES = MAX_WS_FRAME_BYTES + 64;
export const MAX_RFB_BUFFER_BYTES = 1024 * 1024;
const MAX_RFB_CUT_TEXT_BYTES = 256 * 1024;
const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_WS_PING_INTERVAL_MS = 30_000;

const ALLOWED_RFB_VERSION_RE = /^RFB 003\.00([378])\n$/;

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export interface DecodedWsFrame {
  opcode: number;
  fin: boolean;
  payload: Buffer;
}

/** Incremental RFC 6455 client-to-server frame decoder (enforces client masking and buffer caps). */
export class WsFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): DecodedWsFrame[] {
    if (this.buffer.length + chunk.length > MAX_WS_BUFFER_BYTES) {
      throw new Error('ws_buffer_overflow');
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: DecodedWsFrame[] = [];
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (!masked) throw new Error('ws_unmasked_client_frame');
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < 4) break;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) break;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) throw new Error('ws_frame_too_large');
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) throw new Error('ws_frame_too_large');
      const total = offset + 4 + payloadLen;
      if (this.buffer.length < total) break;
      const mask = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, total);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i]! ^ mask[i & 3]!;
      }
      this.buffer = this.buffer.subarray(total);
      frames.push({ opcode, fin, payload });
    }
    return frames;
  }
}

type RfbHandshakeState = 'VERSION' | 'SECURITY_TYPE' | 'CLIENT_INIT' | 'NORMAL';
type HandshakeStepCallback = (step: 'version' | 'security_type' | 'client_init', data: Buffer, version: string) => boolean;

/**
 * Strict, fail-closed server-side RFB 3.x client-to-server input gate.
 * Validates exact RFB 3.3 / 3.7 / 3.8 handshake state transitions, rejects unknown versions,
 * disallowed security types, out-of-bounds CutText lengths, oversized buffers, and unknown
 * opcodes by throwing (tearing down the proxy connection immediately).
 */
export class RfbInputFilter {
  private buffer: Buffer = Buffer.alloc(0);
  private state: RfbHandshakeState = 'VERSION';
  private version = '';

  constructor(
    private canInput: () => boolean,
    private canResize: () => boolean = canInput,
    private onHandshakeStep?: HandshakeStepCallback,
  ) {}

  filter(chunk: Buffer): Buffer {
    if (this.buffer.length + chunk.length > MAX_RFB_BUFFER_BYTES) {
      throw new Error('rfb_buffer_overflow');
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const out: Buffer[] = [];

    while (this.state !== 'NORMAL') {
      if (this.state === 'VERSION') {
        if (this.buffer.length < 12) return out.length ? Buffer.concat(out) : Buffer.alloc(0);
        const versionBytes = this.buffer.subarray(0, 12);
        const versionStr = versionBytes.toString('ascii');
        const match = ALLOWED_RFB_VERSION_RE.exec(versionStr);
        if (!match) {
          throw new Error('rfb_unsupported_version');
        }
        this.version = versionStr;
        this.buffer = this.buffer.subarray(12);
        const forward = this.onHandshakeStep ? this.onHandshakeStep('version', versionBytes, versionStr) : true;
        if (forward) out.push(versionBytes);
        this.state = match[1] === '3' ? 'CLIENT_INIT' : 'SECURITY_TYPE';
      } else if (this.state === 'SECURITY_TYPE') {
        if (this.buffer.length < 1) return out.length ? Buffer.concat(out) : Buffer.alloc(0);
        const secByte = this.buffer.subarray(0, 1);
        const secType = secByte[0]!;
        // Only SecurityType 1 (None) is allowed from already ticket-authenticated WS clients;
        // upstream VNC auth (e.g. x11vnc -passwdfile) is handled transparently server-side.
        if (secType !== 1) {
          throw new Error('rfb_unsupported_security_type');
        }
        this.buffer = this.buffer.subarray(1);
        const forward = this.onHandshakeStep ? this.onHandshakeStep('security_type', secByte, this.version) : true;
        if (forward) out.push(secByte);
        this.state = 'CLIENT_INIT';
      } else if (this.state === 'CLIENT_INIT') {
        if (this.buffer.length < 1) return out.length ? Buffer.concat(out) : Buffer.alloc(0);
        const initByte = this.buffer.subarray(0, 1);
        this.buffer = this.buffer.subarray(1);
        const forward = this.onHandshakeStep ? this.onHandshakeStep('client_init', initByte, this.version) : true;
        if (forward) out.push(initByte);
        this.state = 'NORMAL';
      }
    }

    while (this.buffer.length > 0) {
      const msgType = this.buffer[0]!;
      let msgLen = -1;
      let isInput = false;

      if (msgType === 0) {
        msgLen = 20; // SetPixelFormat
      } else if (msgType === 2) {
        if (this.buffer.length < 4) break;
        msgLen = 4 + 4 * this.buffer.readUInt16BE(2); // SetEncodings
        if (msgLen > MAX_RFB_BUFFER_BYTES) throw new Error('rfb_frame_too_large');
      } else if (msgType === 3) {
        msgLen = 10; // FramebufferUpdateRequest
      } else if (msgType === 4) {
        msgLen = 8; // KeyEvent
        isInput = true;
      } else if (msgType === 5) {
        msgLen = 6; // PointerEvent
        isInput = true;
      } else if (msgType === 6) {
        if (this.buffer.length < 8) break;
        const signedLen = this.buffer.readInt32BE(4);
        let bodyLen: number;
        if (signedLen < 0) {
          // Extended clipboard: negative int32 encodes byte length of flags + payload.
          // Reject INT32_MIN, lengths < 4 (missing 4-byte flags), or lengths exceeding safe cap.
          bodyLen = -signedLen;
          if (signedLen === -2147483648 || bodyLen < 4 || bodyLen > MAX_RFB_CUT_TEXT_BYTES) {
            throw new Error('rfb_invalid_cut_text_length');
          }
        } else {
          bodyLen = signedLen;
          if (bodyLen > MAX_RFB_CUT_TEXT_BYTES) {
            throw new Error('rfb_invalid_cut_text_length');
          }
        }
        msgLen = 8 + bodyLen; // ClientCutText
        isInput = true;
      } else if (msgType === 150) {
        msgLen = 10; // EnableContinuousUpdates
      } else if (msgType === 248) {
        if (this.buffer.length < 9) break;
        msgLen = 9 + this.buffer.readUInt8(8); // Fence
      } else if (msgType === 251) {
        if (this.buffer.length < 8) break;
        const numScreens = this.buffer.readUInt8(2);
        msgLen = 8 + 16 * numScreens; // SetDesktopSize
        if (msgLen > MAX_RFB_BUFFER_BYTES) throw new Error('rfb_frame_too_large');
        if (this.buffer.length < msgLen) break;
        const packet = this.buffer.subarray(0, msgLen);
        this.buffer = this.buffer.subarray(msgLen);
        const width = packet.readUInt16BE(4);
        const height = packet.readUInt16BE(6);
        const validBounds = numScreens === 1 && width >= 480 && width <= 1920 && height >= 400 && height <= 1200;
        if (validBounds && this.canResize()) {
          out.push(packet);
        }
        continue;
      } else if (msgType === 255) {
        if (this.buffer.length < 2) break;
        if (this.buffer[1] === 0) {
          msgLen = 12; // QEMU ExtendedKeyEvent
          isInput = true;
        } else {
          // Fail closed on any unknown QEMU submessage to prevent framing desync.
          throw new Error('rfb_unsupported_message');
        }
      } else {
        // Fail closed on any unknown RFB message opcode to prevent framing desync.
        throw new Error('rfb_unsupported_message');
      }

      if (msgLen < 0 || this.buffer.length < msgLen) break;
      const packet = this.buffer.subarray(0, msgLen);
      this.buffer = this.buffer.subarray(msgLen);
      if (!isInput || this.canInput()) {
        out.push(packet);
      }
    }

    return out.length ? Buffer.concat(out) : Buffer.alloc(0);
  }
}

// --- Pure-JS RFC 6143 §7.2.2 VNC DES challenge-response (no OpenSSL legacy provider required) ---

const DES_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18,
  10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22,
  14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const DES_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4,
  26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40,
  51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const DES_E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11,
  12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21,
  22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const DES_P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
  2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];
const DES_S: readonly (readonly number[])[] = [
  [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
  [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
  [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
  [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
  [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
  [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
  [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
  [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
];

function reverseByteBits(b: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) out = (out << 1) | ((b >> i) & 1);
  return out;
}

function permuteBits(value: bigint, table: readonly number[], inputBits: number): bigint {
  let out = 0n;
  for (const pos of table) {
    out = (out << 1n) | ((value >> BigInt(inputBits - pos)) & 1n);
  }
  return out;
}

function desSubkeys(key8: Buffer): bigint[] {
  let keyVal = 0n;
  for (let i = 0; i < 8; i++) keyVal = (keyVal << 8n) | BigInt(key8[i]!);
  const k56 = permuteBits(keyVal, DES_PC1, 64);
  let c = (k56 >> 28n) & 0x0fffffffn;
  let d = k56 & 0x0fffffffn;
  const subkeys: bigint[] = [];
  for (const shift of DES_SHIFTS) {
    const s = BigInt(shift);
    c = ((c << s) | (c >> (28n - s))) & 0x0fffffffn;
    d = ((d << s) | (d >> (28n - s))) & 0x0fffffffn;
    subkeys.push(permuteBits((c << 28n) | d, DES_PC2, 56));
  }
  return subkeys;
}

function desEncryptBlock(block8: Buffer, subkeys: readonly bigint[]): Buffer {
  let block = 0n;
  for (let i = 0; i < 8; i++) block = (block << 8n) | BigInt(block8[i]!);
  const ip = permuteBits(block, DES_IP, 64);
  let l = (ip >> 32n) & 0xffffffffn;
  let r = ip & 0xffffffffn;
  for (let round = 0; round < 16; round++) {
    const expanded = permuteBits(r, DES_E, 32) ^ subkeys[round]!;
    let sOut = 0n;
    for (let box = 0; box < 8; box++) {
      const bits6 = Number((expanded >> BigInt((7 - box) * 6)) & 0x3fn);
      const row = ((bits6 & 0x20) >> 4) | (bits6 & 1);
      const col = (bits6 >> 1) & 0x0f;
      sOut = (sOut << 4n) | BigInt(DES_S[box]![row * 16 + col]!);
    }
    const f = permuteBits(sOut, DES_P, 32);
    const nextR = l ^ f;
    l = r;
    r = nextR;
  }
  const final = permuteBits((r << 32n) | l, DES_FP, 64);
  const out = Buffer.alloc(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number((final >> BigInt((7 - i) * 8)) & 0xffn);
  }
  return out;
}

export function encryptVncChallenge(challenge16: Buffer, password: string): Buffer {
  if (challenge16.length !== 16) throw new Error('vnc_invalid_challenge');
  const rawKey = Buffer.alloc(8, 0);
  const pwBytes = Buffer.from(password, 'utf8');
  pwBytes.copy(rawKey, 0, 0, Math.min(8, pwBytes.length));
  const vncKey = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) vncKey[i] = reverseByteBits(rawKey[i]!);
  const subkeys = desSubkeys(vncKey);
  return Buffer.concat([
    desEncryptBlock(challenge16.subarray(0, 8), subkeys),
    desEncryptBlock(challenge16.subarray(8, 16), subkeys),
  ]);
}

/**
 * Perform RFB SecurityType 2 (VNC Authentication) with an upstream VNC server
 * (used for `x11vnc -passwdfile` fallback) and return any leftover buffered bytes.
 */
function performUpstreamVncAuth(vnc: Socket, password: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let buf: Buffer = Buffer.alloc(0);
    let stage: 'version' | 'sec_types' | 'challenge' | 'result' = 'version';

    const cleanup = () => {
      vnc.off('data', onData);
      vnc.off('error', onError);
      vnc.off('close', onClose);
    };
    const fail = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error('vnc_upstream_closed_during_auth'));

    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        while (true) {
          if (stage === 'version') {
            if (buf.length < 12) return;
            const serverVer = buf.subarray(0, 12).toString('ascii');
            buf = buf.subarray(12);
            if (!serverVer.startsWith('RFB 003.')) throw new Error('vnc_upstream_bad_version');
            vnc.write(Buffer.from('RFB 003.008\n', 'ascii'));
            stage = 'sec_types';
          } else if (stage === 'sec_types') {
            if (buf.length < 1) return;
            const count = buf[0]!;
            if (count === 0) throw new Error('vnc_upstream_no_security_types');
            if (buf.length < 1 + count) return;
            const types = buf.subarray(1, 1 + count);
            buf = buf.subarray(1 + count);
            if (!types.includes(2)) throw new Error('vnc_upstream_auth_unsupported');
            vnc.write(Buffer.from([2]));
            stage = 'challenge';
          } else if (stage === 'challenge') {
            if (buf.length < 16) return;
            const challenge = buf.subarray(0, 16);
            buf = buf.subarray(16);
            vnc.write(encryptVncChallenge(challenge, password));
            stage = 'result';
          } else if (stage === 'result') {
            if (buf.length < 4) return;
            const status = buf.readUInt32BE(0);
            buf = buf.subarray(4);
            if (status !== 0) throw new Error('vnc_upstream_auth_failed');
            cleanup();
            resolve(buf);
            return;
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error('vnc_upstream_auth_error'));
      }
    };

    vnc.on('data', onData);
    vnc.once('error', onError);
    vnc.once('close', onClose);
  });
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    if (!socket.destroyed && socket.writable) {
      socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } catch {
    // Ignore write failure on closed socket
  }
  try {
    socket.destroy();
  } catch {
    // Ignore
  }
}

export interface VncUpgradeOptions {
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
}

export function handleVncUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  control: BrowserControl | undefined,
  options: VncUpgradeOptions = {},
): boolean {
  let vnc: Socket | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try { vnc?.destroy(); } catch { /* ignore */ }
    try { socket.destroy(); } catch { /* ignore */ }
  };

  // Attach client socket error/close handlers IMMEDIATELY at entry so pre-connect resets never crash Node.
  socket.on('error', closeBoth);
  socket.on('close', closeBoth);

  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    rejectUpgrade(socket, 400, 'Bad Request');
    return true;
  }

  if (url.pathname !== '/v2/browser/vnc' && url.pathname !== '/v1/browser/vnc') {
    socket.off('error', closeBoth);
    socket.off('close', closeBoth);
    return false;
  }

  try {
    if (!control) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key.trim()) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return true;
    }
    const ticketParam = url.searchParams.get('ticket') ?? '';
    let ticket: ReturnType<BrowserControl['consumeVncTicket']>;
    try {
      ticket = control.consumeVncTicket(ticketParam);
    } catch {
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }

    let upstreamPassword: string | null = null;
    if (ticket.passwordFile) {
      try {
        upstreamPassword = readFileSync(ticket.passwordFile, 'utf8').trim();
      } catch {
        rejectUpgrade(socket, 502, 'Bad Gateway');
        return true;
      }
    }

    const accept = createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map(p => p.trim())
      .filter(Boolean);
    const selectedProtocol = protocols.includes('binary') ? 'binary' : undefined;

    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS;
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;

    vnc = ticket.socketPath
      ? createConnection({ path: ticket.socketPath })
      : createConnection({ host: ticket.host, port: ticket.port });
    let handshakeSent = false;

    vnc.setTimeout(connectTimeoutMs);
    vnc.once('timeout', () => {
      if (!handshakeSent) {
        rejectUpgrade(socket, 504, 'Gateway Timeout');
        closeBoth();
      } else {
        closeBoth();
      }
    });

    vnc.once('error', () => {
      if (!handshakeSent) rejectUpgrade(socket, 502, 'Bad Gateway');
      closeBoth();
    });

    vnc.on('close', closeBoth);

    const startProxy = (upstreamAuthHandled: boolean, initialUpstreamData: Buffer) => {
      if (closed || !vnc || socket.destroyed || vnc.destroyed) {
        closeBoth();
        return;
      }
      handshakeSent = true;
      vnc.setTimeout(0);
      if (!ticket.socketPath) vnc.setNoDelay(true);
      if ('setTimeout' in socket && typeof socket.setTimeout === 'function') socket.setTimeout(0);
      if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true);

      const headers = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        ...(selectedProtocol ? [`Sec-WebSocket-Protocol: ${selectedProtocol}`] : []),
        '',
        '',
      ];
      try {
        socket.write(headers.join('\r\n'));
      } catch {
        closeBoth();
        return;
      }

      const sendWsBinary = (payload: Buffer) => {
        if (!closed && !socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(0x2, payload));
        }
      };

      const decoder = new WsFrameDecoder();
      const filter = new RfbInputFilter(
        () => control.canSendVncInput(ticket.taskId, ticket.deviceId),
        () => control.canResizeVnc(ticket.taskId),
        upstreamAuthHandled
          ? (step, _data, version) => {
              if (step === 'version') {
                // Present SecurityType None (1) to the already ticket-authenticated client.
                if (version === 'RFB 003.003\n') {
                  sendWsBinary(Buffer.from([0, 0, 0, 1]));
                } else {
                  sendWsBinary(Buffer.from([1, 1]));
                }
                return false;
              }
              if (step === 'security_type') {
                if (version === 'RFB 003.008\n') {
                  sendWsBinary(Buffer.from([0, 0, 0, 0]));
                }
                return false;
              }
              return true; // Forward ClientInit directly to upstream x11vnc
            }
          : undefined,
      );

      let fragOpcode = 0;
      let fragChunks: Buffer[] = [];
      let fragBytes = 0;
      let awaitingPong = false;

      if (pingIntervalMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (closed || socket.destroyed) {
            closeBoth();
            return;
          }
          if (awaitingPong) {
            closeBoth();
            return;
          }
          awaitingPong = true;
          try {
            socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
          } catch {
            closeBoth();
          }
        }, pingIntervalMs);
        heartbeatTimer.unref();
      }

      const onClientBytes = (chunk: Buffer) => {
        if (closed || !vnc || vnc.destroyed) return;
        try {
          const frames = decoder.push(chunk);
          for (const frame of frames) {
            if (frame.opcode === 0x8) {
              try {
                if (!socket.destroyed && socket.writable) {
                  socket.write(encodeWsFrame(0x8, frame.payload.subarray(0, 2)));
                }
              } catch { /* ignore */ }
              closeBoth();
              return;
            }
            if (frame.opcode === 0x9) {
              if (!socket.destroyed && socket.writable) {
                socket.write(encodeWsFrame(0xa, frame.payload));
              }
              continue;
            }
            if (frame.opcode === 0xa) {
              awaitingPong = false;
              continue;
            }

            let payload: Buffer | null = null;
            if (frame.opcode === 0x2 || frame.opcode === 0x1) {
              if (frame.fin) {
                payload = frame.payload;
              } else {
                fragOpcode = frame.opcode;
                fragChunks = [frame.payload];
                fragBytes = frame.payload.length;
                if (fragBytes > MAX_WS_FRAME_BYTES) throw new Error('ws_frame_too_large');
              }
            } else if (frame.opcode === 0x0 && fragOpcode !== 0) {
              fragBytes += frame.payload.length;
              if (fragBytes > MAX_WS_FRAME_BYTES) throw new Error('ws_frame_too_large');
              fragChunks.push(frame.payload);
              if (frame.fin) {
                payload = Buffer.concat(fragChunks);
                fragOpcode = 0;
                fragChunks = [];
                fragBytes = 0;
              }
            }
            if (payload && payload.length > 0) {
              const filtered = filter.filter(payload);
              if (filtered.length > 0 && !vnc.destroyed) vnc.write(filtered);
            }
          }
        } catch {
          closeBoth();
        }
      };

      socket.on('data', onClientBytes);
      vnc.on('data', chunk => {
        sendWsBinary(Buffer.from(chunk));
      });

      if (upstreamAuthHandled) {
        sendWsBinary(Buffer.from('RFB 003.008\n', 'ascii'));
      }
      if (initialUpstreamData.length > 0) {
        sendWsBinary(initialUpstreamData);
      }
      if (head.length > 0) onClientBytes(head);
    };

    vnc.once('connect', () => {
      if (closed || !vnc) {
        closeBoth();
        return;
      }
      if (upstreamPassword !== null) {
        void performUpstreamVncAuth(vnc, upstreamPassword)
          .then(leftover => startProxy(true, leftover))
          .catch(() => {
            if (!handshakeSent) rejectUpgrade(socket, 502, 'Bad Gateway');
            closeBoth();
          });
      } else {
        startProxy(false, Buffer.alloc(0));
      }
    });

    return true;
  } catch {
    rejectUpgrade(socket, 400, 'Bad Request');
    closeBoth();
    return true;
  }
}
