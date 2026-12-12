'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { crc32 } = require('node:zlib');

const imageMount = '/uploads';
const maxImage = 3 * 1024 * 1024;
const maxChunk = 20 * 1024;
const uploadId = /^[0-9a-f]{32}$/;
const imageFile = /^[0-9a-f]{32}\.(png|jpg|webp)$/;
const extensions = new Map([
    ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp']
]);

function validImage(type, data) {
    if (type === 'image/png') return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    if (type === 'image/jpeg') return data.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
    return data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
}

function completePng(data) {
    let hasPixels = false;
    for (let offset = 8; offset + 12 <= data.length;) {
        const size = data.readUInt32BE(offset);
        const type = data.toString('ascii', offset + 4, offset + 8);
        const end = offset + 8 + size;
        if (end + 4 > data.length || (offset === 8 && (type !== 'IHDR' || size !== 13))) return false;
        if (typeof crc32 === 'function' && crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false;
        if (type === 'IDAT') hasPixels = true;
        if (type === 'IEND') return hasPixels && size === 0 && end + 4 === data.length;
        offset = end + 4;
    }
    return false;
}

function removeImages(directory, filenames) {
    for (const filename of filenames) {
        if (!imageFile.test(filename)) continue;
        try {
            fs.unlinkSync(path.join(directory, filename));
        } catch (error) {
            if (error.code !== 'ENOENT') console.error('Codex attachment cleanup failed:', error.code);
        }
    }
}

class Attachments {
    constructor() {
        this.staged = new Map();
    }

    prune() {
        const now = Date.now();
        for (const [key, entry] of this.staged)
            if (entry.expires <= now) this.staged.delete(key);
    }

    upload({ session, upload, type, size, offset, data }) {
        this.prune();
        if (typeof session !== 'string' || !uploadId.test(session) ||
            typeof upload !== 'string' || !uploadId.test(upload))
            return { error: 'image' };
        const key = session + upload;
        if (size === '0' && data === '') {
            this.staged.delete(key);
            return {};
        }
        if (!extensions.has(type) ||
            !/^\d{1,8}$/.test(size) || !/^\d{1,8}$/.test(offset) ||
            typeof data !== 'string' || data.length > Math.ceil(maxChunk / 3) * 4)
            return { error: 'image' };
        const length = Number(size);
        const start = Number(offset);
        const chunk = Buffer.from(data, 'base64');
        if (!chunk.length || chunk.length > maxChunk || chunk.toString('base64') !== data ||
            length > maxImage || start + chunk.length > length)
            return { error: 'image' };

        let entry = this.staged.get(key);
        if (!entry) {
            if (start !== 0 || !validImage(type, chunk)) return { error: 'image' };
            if (this.staged.size >= 4) return { error: 'image_capacity' };
            entry = { type, bytes: Buffer.alloc(length), written: 0 };
            this.staged.set(key, entry);
        }
        if (entry.type !== type || entry.bytes.length !== length || start > entry.written)
            return { error: 'image' };
        if (start < entry.written) {
            if (start + chunk.length > entry.written || !entry.bytes.subarray(start, start + chunk.length).equals(chunk))
                return { error: 'image' };
        } else {
            chunk.copy(entry.bytes, start);
            entry.written += chunk.length;
            if (entry.written === length && type === 'image/png' && !completePng(entry.bytes)) {
                this.staged.delete(key);
                return { error: 'image_invalid' };
            }
        }
        entry.expires = Date.now() + 5 * 60 * 1000;
        return {};
    }

    files(ids, session, directory, gid) {
        this.prune();
        if (!ids.length) return [];
        const entries = ids.map(id => this.staged.get(session + id));
        if (!directory || entries.some(entry => !entry || entry.written !== entry.bytes.length))
            throw new Error('image');
        const files = [];
        try {
            for (const entry of entries) {
                const filename = randomBytes(16).toString('hex') + '.' + extensions.get(entry.type);
                const fd = fs.openSync(path.join(directory, filename), 'wx', 0o600);
                files.push(filename);
                try {
                    fs.writeFileSync(fd, entry.bytes);
                    fs.fchownSync(fd, process.getuid(), gid);
                    fs.fchmodSync(fd, 0o640);
                } finally {
                    fs.closeSync(fd);
                }
            }
        } catch (error) {
            removeImages(directory, files);
            throw error;
        }
        for (const id of ids) this.staged.delete(session + id);
        return files;
    }
}

module.exports = { Attachments, imageMount, removeImages };
