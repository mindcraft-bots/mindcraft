import { Buffer } from 'node:buffer';

export const NBT_WIRE_MAX_BYTES = 32 * 1024 * 1024;
export const NBT_WIRE_MAX_DEPTH = 128;
export const NBT_WIRE_MAX_WORK = 1_000_000;
export const NBT_WIRE_MAX_ARRAY_ELEMENTS = 1_000_000;

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer').get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset').get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const sharedArrayBufferByteLength = typeof SharedArrayBuffer === 'undefined'
  ? null
  : Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get;

function isSharedArrayBuffer(value) {
  if (!sharedArrayBufferByteLength) return false;
  try {
    sharedArrayBufferByteLength.call(value);
    return true;
  } catch {
    return false;
  }
}

function copyPrivateBuffer(input) {
  if (!Buffer.isBuffer(input)) {
    throw new TypeError('NBT wire input must be a privately owned non-shared Buffer');
  }
  let backing;
  let offset;
  let length;
  try {
    backing = typedArrayBuffer.call(input);
    offset = typedArrayByteOffset.call(input);
    length = typedArrayByteLength.call(input);
  } catch {
    throw new TypeError('NBT wire input must be a privately owned non-shared Buffer');
  }
  if (isSharedArrayBuffer(backing)) {
    throw new TypeError('NBT wire input must be a privately owned non-shared Buffer');
  }
  if (length > NBT_WIRE_MAX_BYTES) throw new RangeError('NBT wire byte limit exceeded');
  const view = new Uint8Array(backing, offset, length);
  const snapshot = new Uint8Array(length);
  Uint8Array.prototype.set.call(snapshot, view);
  return Buffer.from(snapshot.buffer, snapshot.byteOffset, snapshot.byteLength);
}

// This validates one explicit encoding, not names, UTF-8, semantics, gzip
// framing, or elapsed time. Limits may tighten but never raise the defaults.
export function inspectNbtWire(input, encoding, limits = {}) {
  const bytes = copyPrivateBuffer(input);
  if (encoding !== 'big' && encoding !== 'little' && encoding !== 'littleVarint') {
    throw new TypeError('NBT wire encoding must be big, little, or littleVarint');
  }
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new TypeError('NBT wire limits must be an object');
  }
  const { maxDepth = NBT_WIRE_MAX_DEPTH, maxWork = NBT_WIRE_MAX_WORK,
    maxArrayElements = NBT_WIRE_MAX_ARRAY_ELEMENTS } = limits;
  for (const [value, maximum] of [[maxDepth, NBT_WIRE_MAX_DEPTH],
    [maxWork, NBT_WIRE_MAX_WORK], [maxArrayElements, NBT_WIRE_MAX_ARRAY_ELEMENTS]]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
      throw new RangeError('NBT wire limits must be nonnegative integers within the default ceilings');
    }
  }

  const variable = encoding === 'littleVarint';
  const little = encoding !== 'big';
  let position = 0;
  let work = 0;
  let arrayElements = 0;
  let prototypeName = false;
  const stack = [];
  const fail = (message) => { throw new Error(`Invalid NBT wire at ${position}: ${message}`); };
  const take = (length) => {
    if (length > bytes.length - position) fail('truncated data');
    position += length;
  };
  const byte = () => {
    if (position >= bytes.length) fail('truncated data');
    return bytes[position++];
  };
  const charge = (count) => {
    if (count > maxWork - work) fail('work limit exceeded');
    work += count;
  };
  const varint = (bits) => {
    const maxBytes = bits === 32 ? 5 : 10;
    let value = 0;
    for (let index = 0; index < maxBytes; index++) {
      const next = byte();
      const payload = next & 127;
      if (index === maxBytes - 1 && (payload > (bits === 32 ? 15 : 1) || (next & 128))) {
        fail('varint overflow');
      }
      if (bits === 32) value += payload * 2 ** (7 * index);
      if (!(next & 128)) return value;
    }
    fail('varint overflow');
  };
  const count = () => {
    if (variable) {
      const unsigned = varint(32);
      return unsigned % 2 ? -(Math.floor(unsigned / 2) + 1) : unsigned / 2;
    }
    if (bytes.length - position < 4) fail('truncated count');
    const value = little ? bytes.readInt32LE(position) : bytes.readInt32BE(position);
    position += 4;
    return value;
  };
  const string = (compoundName = false) => {
    let length;
    if (variable) {
      length = varint(32);
      if (length > 0x7fffffff) fail('negative string length');
    } else {
      if (bytes.length - position < 2) fail('truncated string length');
      length = little ? bytes.readUInt16LE(position) : bytes.readUInt16BE(position);
      position += 2;
    }
    if (length > bytes.length - position) fail('truncated data');
    if (compoundName && length === 9 && bytes.toString('utf8', position, position + length) === '__proto__') {
      prototypeName = true;
    }
    take(length);
  };
  const container = (frame) => {
    if (stack.length >= maxDepth) fail('depth limit exceeded');
    stack.push(frame);
  };
  const payload = (type) => {
    charge(1);
    switch (type) {
      case 1: take(1); break;
      case 2: take(2); break;
      case 3: if (variable) varint(32); else take(4); break;
      case 4: if (variable) varint(64); else take(8); break;
      case 5: take(4); break;
      case 6: take(8); break;
      case 7:
      case 11:
      case 12: {
        const length = count();
        if (length < 0) fail('negative array count');
        if (length > maxArrayElements - arrayElements) fail('array element limit exceeded');
        const width = type === 7 ? 1 : type === 11 ? 4 : 8;
        if (length > Math.floor((bytes.length - position) / width)) fail('truncated array');
        arrayElements += length;
        take(length * width);
        break;
      }
      case 8: string(); break;
      case 9: {
        const element = byte();
        if (element > 12) fail('unknown list type');
        const length = count();
        if (length < 0) fail('negative list count');
        if (length > 0 && element === 0) fail('nonempty end list');
        if (length > 0) {
          if (length > bytes.length - position) fail('truncated list');
          if (length > maxWork - work) fail('work limit exceeded');
        }
        container({ kind: 'list', element, remaining: length });
        break;
      }
      case 10: container({ kind: 'compound' }); break;
      default: fail('unknown tag type');
    }
  };

  const root = byte();
  if (root === 0 || root > 12) fail('invalid root type');
  string();
  payload(root);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.kind === 'compound') {
      const type = byte();
      if (type === 0) { stack.pop(); continue; }
      if (type > 12) fail('unknown tag type');
      string(true);
      payload(type);
    } else if (frame.remaining === 0) {
      stack.pop();
    } else {
      frame.remaining--;
      payload(frame.element);
    }
  }
  if (position !== bytes.length) fail('trailing data');
  return { prototypeName };
}

export function validateNbtWire(bytes, encoding, limits = {}) {
  inspectNbtWire(bytes, encoding, limits);
}
