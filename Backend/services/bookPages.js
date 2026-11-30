const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const axios = require('axios');

/**
 * Pages of a book PDF as pictures, for reading in the site and app without handing out the file.
 *
 * - The PDF is downloaded once from its storage link and kept in the server's temp folder.
 * - Each page is drawn once at READ_WIDTH and kept as a JPEG.
 * - Every page sent is stamped with who is reading, so a leaked screenshot shows its source.
 *
 * Rendering uses pdf.js (pdfjs-dist, legacy build for Node) on @napi-rs/canvas (prebuilt, no compiler).
 */

const READ_WIDTH = 1100;
const MAX_PDF_BYTES = 150 * 1024 * 1024;
const CACHE_DIR = process.env.BOOK_PAGE_CACHE_DIR || path.join(os.tmpdir(), 'quickx-book-pages');

let pdfjsPromise = null;
function pdfjs() {
    if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
    return pdfjsPromise;
}
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));

function canvasLib() {
    return require('@napi-rs/canvas');
}

class BookPageError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

/** S3 links go through CloudFront, like everywhere else. */
function fileLink(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return '';
    const cdn = String(process.env.CLOUDFRONT_URL || process.env.CDN_URL || 'https://d3mvqd2a72xwvk.cloudfront.net').replace(/\/$/, '');
    try {
        const u = new URL(trimmed);
        if (u.hostname.endsWith('.amazonaws.com') && /\.s3[.-]/i.test(u.hostname) && u.pathname.length > 1) return `${cdn}${u.pathname}`;
    } catch {
        return '';
    }
    return trimmed;
}

/** PDF only: EPUB files cannot be shown page by page. */
function isPdfBook(book) {
    const url = String(book?.fileUrl || '').split('?')[0].toLowerCase();
    return Boolean(url) && !url.endsWith('.epub');
}

function keyFor(book) {
    return crypto.createHash('sha1').update(`${book._id}:${book.fileUrl}`).digest('hex').slice(0, 20);
}

const inFlight = new Map();
function once(key, fn) {
    if (inFlight.has(key)) return inFlight.get(key);
    const p = Promise.resolve().then(fn).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
}

async function exists(file) {
    try {
        await fsp.access(file);
        return true;
    } catch {
        return false;
    }
}

async function pdfPath(book) {
    if (!isPdfBook(book)) throw new BookPageError('NOT_PDF', 'This book cannot be read online.');
    const file = path.join(CACHE_DIR, `${keyFor(book)}.pdf`);
    if (await exists(file)) return file;
    return once(`dl:${file}`, async () => {
        await fsp.mkdir(CACHE_DIR, { recursive: true });
        const link = fileLink(book.fileUrl);
        if (!/^https?:\/\//i.test(link)) throw new BookPageError('NO_FILE', 'This book has no file yet.');
        const res = await axios.get(link, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: MAX_PDF_BYTES });
        const buf = Buffer.from(res.data);
        if (buf.subarray(0, 5).toString() !== '%PDF-') throw new BookPageError('NOT_PDF', 'This book file is not a PDF.');
        const tmp = `${file}.${process.pid}.tmp`;
        await fsp.writeFile(tmp, buf);
        await fsp.rename(tmp, file);
        return file;
    });
}

// A few open documents kept in memory; the oldest is closed when a new one opens.
const docs = new Map();
const MAX_OPEN_DOCS = 4;

async function openDoc(book) {
    const key = keyFor(book);
    if (docs.has(key)) {
        const doc = docs.get(key);
        docs.delete(key);
        docs.set(key, doc);
        return doc;
    }
    return once(`doc:${key}`, async () => {
        const file = await pdfPath(book);
        const { getDocument } = await pdfjs();
        const data = new Uint8Array(await fsp.readFile(file));
        const doc = await getDocument({
            data,
            standardFontDataUrl: `${path.join(PDFJS_DIR, 'standard_fonts')}${path.sep}`,
            cMapUrl: `${path.join(PDFJS_DIR, 'cmaps')}${path.sep}`,
            cMapPacked: true,
            isEvalSupported: false,
            disableFontFace: true,
            verbosity: 0,
        }).promise;
        docs.set(key, doc);
        while (docs.size > MAX_OPEN_DOCS) {
            const [oldKey, oldDoc] = docs.entries().next().value;
            docs.delete(oldKey);
            oldDoc.destroy().catch(() => {});
        }
        return doc;
    });
}

async function pageCount(book) {
    const doc = await openDoc(book);
    return doc.numPages;
}

/** Page n (1-based) as a plain JPEG, drawn once and cached. */
async function basePage(book, n) {
    const file = path.join(CACHE_DIR, `${keyFor(book)}-p${n}-w${READ_WIDTH}.jpg`);
    if (await exists(file)) return fsp.readFile(file);
    return once(`page:${file}`, async () => {
        const doc = await openDoc(book);
        if (n < 1 || n > doc.numPages) throw new BookPageError('NO_PAGE', 'That page does not exist.');
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: READ_WIDTH / base.width });
        const { createCanvas } = canvasLib();
        const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport }).promise;
        page.cleanup();
        const jpeg = await canvas.encode('jpeg', 82);
        await fsp.mkdir(CACHE_DIR, { recursive: true });
        await fsp.writeFile(file, jpeg);
        return jpeg;
    });
}

/** Faint repeated stamp across the page plus a clear line at the bottom. */
async function stamp(jpeg, label) {
    const { createCanvas, loadImage } = canvasLib();
    const img = await loadImage(jpeg);
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);

    const size = Math.round(img.width / 34);
    ctx.save();
    ctx.translate(img.width / 2, img.height / 2);
    ctx.rotate(-Math.PI / 6);
    ctx.font = `bold ${size}px sans-serif`;
    ctx.fillStyle = 'rgba(20, 40, 90, 0.07)';
    ctx.textAlign = 'center';
    const span = Math.hypot(img.width, img.height);
    for (let y = -span / 2; y < span / 2; y += size * 5) {
        for (let x = -span / 2; x < span / 2; x += size * 16) {
            ctx.fillText(label, x + ((y / (size * 5)) % 2 ? size * 8 : 0), y);
        }
    }
    ctx.restore();

    const foot = Math.max(12, Math.round(img.width / 80));
    ctx.font = `${foot}px sans-serif`;
    ctx.fillStyle = 'rgba(20, 30, 50, 0.45)';
    ctx.textAlign = 'center';
    ctx.fillText(`QuickX · ${label} · not for sharing`, img.width / 2, img.height - foot);
    return canvas.encode('jpeg', 80);
}

/** Who to stamp on the page: their email or phone, and the date. */
function readerLabel(user, now = new Date()) {
    const who = user?.email && !String(user.email).endsWith('.invalid') ? user.email : user?.phone || String(user?._id || '');
    return `${who} · ${now.toISOString().slice(0, 10)}`;
}

async function stampedPage(book, n, user) {
    return stamp(await basePage(book, n), readerLabel(user));
}

module.exports = { pageCount, basePage, stampedPage, stamp, readerLabel, isPdfBook, fileLink, BookPageError, READ_WIDTH, CACHE_DIR };
