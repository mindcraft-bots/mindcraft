import { Buffer } from 'node:buffer';
import { gunzip } from 'node:zlib';
import { inspectNbtWire, NBT_WIRE_MAX_DEPTH } from './nbt-wire.js';

export const SCHEMATIC_NBT_LIMIT = 32 * 1024 * 1024;
const isolatedNbtTrees = new WeakSet();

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

function privateBytes(input, { allowArrayBuffer = false } = {}) {
  if (isSharedArrayBuffer(input)) throw new TypeError('Schematic NBT must not use shared memory');
  let backing;
  let offset = 0;
  let length;
  if (Buffer.isBuffer(input)) {
    try {
      backing = typedArrayBuffer.call(input);
      offset = typedArrayByteOffset.call(input);
      length = typedArrayByteLength.call(input);
    } catch {
      throw new TypeError('Schematic NBT must be a Buffer or ArrayBuffer');
    }
  } else if (allowArrayBuffer) {
    try {
      length = arrayBufferByteLength.call(input);
      backing = input;
    } catch {
      throw new TypeError('Schematic NBT must be a Buffer or ArrayBuffer');
    }
  } else {
    throw new TypeError('Schematic NBT must be a Buffer or ArrayBuffer');
  }
  if (isSharedArrayBuffer(backing)) throw new TypeError('Schematic NBT must not use shared memory');
  if (length > SCHEMATIC_NBT_LIMIT) throw new RangeError('Schematic NBT input exceeds size limit');
  const view = new Uint8Array(backing, offset, length);
  const snapshot = new Uint8Array(length);
  Uint8Array.prototype.set.call(snapshot, view);
  return Buffer.from(snapshot);
}

function isGzip(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function boundedNbtBytes(input) {
  const bytes = privateBytes(input, { allowArrayBuffer: true });
  if (!isGzip(bytes)) return bytes;
  const inflated = await new Promise((resolve, reject) => {
    gunzip(bytes, { maxOutputLength: SCHEMATIC_NBT_LIMIT }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
  });
  if (isGzip(inflated)) throw new Error('Nested gzip schematic NBT is not supported');
  return privateBytes(inflated, { allowArrayBuffer: true });
}

const TAG_NAMES = [
  'end', 'byte', 'short', 'int', 'long', 'float', 'double', 'byteArray',
  'string', 'list', 'compound', 'intArray', 'longArray',
];

function decodeDocument(bytes, encoding, maxDepth) {
  const little = encoding !== 'big';
  const variable = encoding === 'littleVarint';
  let position = 0;
  const fail = (message) => { throw new Error(`NBT decoder disagrees with validated wire at ${position}: ${message}`); };
  const readByte = () => {
    if (position >= bytes.length) fail('truncated data');
    return bytes[position++];
  };
  const readBytes = (length) => {
    if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - position) fail('truncated data');
    const start = position;
    position += length;
    return start;
  };
  const readVarint = (bits) => {
    const maxBytes = bits === 32 ? 5 : 10;
    let unsigned = 0n;
    for (let index = 0; index < maxBytes; index++) {
      const next = readByte();
      const payload = BigInt(next & 127);
      if (index === maxBytes - 1 && (payload > BigInt(bits === 32 ? 15 : 1) || (next & 128))) {
        fail('varint overflow');
      }
      unsigned |= payload << BigInt(index * 7);
      if (!(next & 128)) {
        if (bits === 32) return Number(unsigned);
        return unsigned;
      }
    }
    fail('varint overflow');
  };
  const readSignedVarint = (bits) => {
    const unsigned = readVarint(bits);
    if (bits === 32) return unsigned % 2 ? -(Math.floor(unsigned / 2) + 1) : unsigned / 2;
    return (unsigned >> 1n) ^ -(unsigned & 1n);
  };
  const readCount = () => {
    if (variable) return readSignedVarint(32);
    const start = readBytes(4);
    return little ? bytes.readInt32LE(start) : bytes.readInt32BE(start);
  };
  const readString = () => {
    let length;
    if (variable) {
      length = readVarint(32);
      if (length > 0x7fffffff) fail('negative string length');
    } else {
      const start = readBytes(2);
      length = little ? bytes.readUInt16LE(start) : bytes.readUInt16BE(start);
    }
    const start = readBytes(length);
    return bytes.toString('utf8', start, start + length);
  };
  const scalar = (type) => {
    switch (type) {
      case 1: return readByte() << 24 >> 24;
      case 2: {
        const start = readBytes(2);
        return little ? bytes.readInt16LE(start) : bytes.readInt16BE(start);
      }
      case 3: {
        if (variable) return readSignedVarint(32);
        const start = readBytes(4);
        return little ? bytes.readInt32LE(start) : bytes.readInt32BE(start);
      }
      case 4: {
        if (variable) return readSignedVarint(64);
        const start = readBytes(8);
        return little ? bytes.readBigInt64LE(start) : bytes.readBigInt64BE(start);
      }
      case 5: {
        const start = readBytes(4);
        return little ? bytes.readFloatLE(start) : bytes.readFloatBE(start);
      }
      case 6: {
        const start = readBytes(8);
        return little ? bytes.readDoubleLE(start) : bytes.readDoubleBE(start);
      }
      case 8: return readString();
      default: fail(`unsupported scalar tag ${type}`);
    }
  };
  const readPayload = (type, depth) => {
    switch (type) {
      case 1: case 2: case 3: case 4: case 5: case 6: case 8:
        return scalar(type);
      case 7: {
        const length = readCount();
        const start = readBytes(length);
        const values = new Array(length);
        for (let index = 0; index < length; index++) values[index] = bytes[start + index] << 24 >> 24;
        return values;
      }
      case 9: {
        const elementType = readByte();
        const length = Math.max(0, readCount());
        if (depth >= maxDepth) fail('depth limit exceeded');
        const values = new Array(length);
        for (let index = 0; index < length; index++) values[index] = readPayload(elementType, depth + 1);
        return { type: TAG_NAMES[elementType], value: values };
      }
      case 10: {
        if (depth >= maxDepth) fail('depth limit exceeded');
        const values = Object.create(null);
        for (;;) {
          const childType = readByte();
          if (childType === 0) break;
          const name = readString();
          const value = readPayload(childType, depth + 1);
          Object.defineProperty(values, name, {
            value: { type: TAG_NAMES[childType], value },
            enumerable: true, configurable: true, writable: true,
          });
        }
        return values;
      }
      case 11:
      case 12: {
        const length = readCount();
        const width = type === 11 ? 4 : 8;
        const start = readBytes(length * width);
        const values = new Array(length);
        for (let index = 0; index < length; index++) {
          const offset = start + index * width;
          values[index] = type === 11
            ? (little ? bytes.readInt32LE(offset) : bytes.readInt32BE(offset))
            : (little ? bytes.readBigInt64LE(offset) : bytes.readBigInt64BE(offset));
        }
        return values;
      }
      default: fail(`unknown tag type ${type}`);
    }
  };

  const rootType = readByte();
  const name = readString();
  const value = readPayload(rootType, 0);
  if (position !== bytes.length) fail('trailing data');
  return { type: TAG_NAMES[rootType], name, value };
}

// Callers must select exactly one wire encoding. This parser never retries a
// different encoding and only decodes the private bytes that were inspected.
export async function parseBoundedNbt(input, encoding, limits = {}) {
  if (encoding !== 'big' && encoding !== 'little' && encoding !== 'littleVarint') {
    throw new TypeError('NBT wire encoding must be big, little, or littleVarint');
  }
  const bytes = await boundedNbtBytes(input);
  const inspection = inspectNbtWire(bytes, encoding, limits);
  if (inspection.prototypeName) throw new Error('NBT compound member __proto__ is not supported');
  const parsed = decodeDocument(bytes, encoding, NBT_WIRE_MAX_DEPTH);
  isolatedNbtTrees.add(parsed);
  return { parsed, type: encoding, metadata: { size: bytes.length } };
}

/** True only for the isolated typed tree produced by this module's bounded parser. */
export function isIsolatedNbtTree(tree) {
  return tree !== null && typeof tree === 'object' && isolatedNbtTrees.has(tree);
}
