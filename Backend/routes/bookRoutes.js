const express = require('express');
const router = express.Router();
const Book = require('../models/Book');
const BookOfferGroup = require('../models/BookOfferGroup');
const User = require('../models/User');
const auth = require('../middleware/auth');
const {
    serializePublicOfferGroup,
    ensureOfferGroupPlanBooksEmbeds,
    enrichPublicBookListingPrices,
} = require('../utils/bookOfferHelpers');

// Get all books (public)
router.get('/', async (req, res) => {
    try {
        const { type, search, author, exclude } = req.query;
        let query = {};
        
        if (type) {
            query.type = type;
        }
        
        if (search) {
            query.title = { $regex: search, $options: 'i' };
        }

        if (author) {
            const escaped = String(author).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query.author = { $regex: `^${escaped}$`, $options: 'i' };
        }

        if (exclude) {
            query._id = { $ne: exclude };
        }

        const books = await Book.find({
            ...query,
            isPlanDeliverable: { $ne: true },
            $or: [
                { listingStatus: 'published' },
                { listingStatus: { $exists: false }, source: { $ne: 'instructor' } },
            ],
        })
            .select('title author price hardcopyPrice type stock thumbnail galleryImages salesCount description reviews whatYoullLearn afterReadingOutcomes testimonials offerGroupId freeRead previewPages pageCount');

        const payload = await enrichPublicBookListingPrices(books);
        res.json(payload);
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

// Purchase plans (singles + bundles) for a book page
router.get('/:id/offers', async (req, res) => {
    try {
        const book = await Book.findById(req.params.id).select('offerGroupId type');
        if (!book) {
            return res.status(404).json({ message: 'Book not found' });
        }
        if (!book.offerGroupId) {
            return res.json({ offerGroup: null });
        }

        let group = await BookOfferGroup.findById(book.offerGroupId);
        if (!group || group.listingStatus !== 'published') {
            return res.json({ offerGroup: null });
        }

        group = await ensureOfferGroupPlanBooksEmbeds(group);

        const allIds = [];
        for (const opt of group.options || []) {
            for (const id of opt.bookIds || []) {
                allIds.push(id);
            }
        }

        const books = await Book.find({ _id: { $in: allIds } }).select(
            'title author price thumbnail type whatYoullLearn listingStatus'
        );
        const booksById = new Map(books.map((b) => [String(b._id), b]));

        const payload = serializePublicOfferGroup(group, booksById);
        if (!payload.options.length) {
            return res.json({ offerGroup: null });
        }

        res.json({ offerGroup: payload });
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

// Get single book details (public preview)
router.get('/:id/preview', async (req, res) => {
    try {
        const book = await Book.findById(req.params.id).select(
            'title author price hardcopyPrice type stock thumbnail galleryImages salesCount description reviews whatYoullLearn afterReadingOutcomes testimonials isPlanDeliverable offerGroupId freeRead previewPages pageCount'
        );

        if (!book) {
            return res.status(404).json({ message: 'Book not found' });
        }

        if (book.isPlanDeliverable) {
            const group = await BookOfferGroup.findOne({
                'options.bookIds': book._id,
            }).select('storefrontBookId');
            if (group?.storefrontBookId) {
                return res.json({ redirectTo: String(group.storefrontBookId) });
            }
        }

        res.json(book);
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

// Get full book content (authenticated & purchased users only)
router.get('/:id/content', auth, async (req, res) => {
    try {
        const user = req.user;
        const book = await Book.findById(req.params.id);
            
        if (!book) {
            return res.status(404).json({ message: 'Book not found' });
        }

        // Check if user has purchased the book
        const hasPurchased = user.purchasedBooks.includes(book._id);
        if (!hasPurchased) {
            return res.status(403).json({ message: 'Access denied. Please purchase this book.' });
        }
        
        res.json(book);
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

// ── Reading online ──────────────────────────────────────────────────────────
// Free and preview books are read as page pictures, stamped with the reader, never as the file.
// Buyers can read online too. See services/bookPages.js.

const rateLimit = require('express-rate-limit');
const bookPages = require('../services/bookPages');

const pageLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.BOOK_PAGES_PER_HOUR) || 400,
    keyGenerator: (req) => String(req.userId || req.ip),
    standardHeaders: true,
    legacyHeaders: false,
    message: { code: 'TOO_MANY_PAGES', message: 'You have opened a lot of pages. Take a short break and try again later.' },
});

/** What this person may read: { access: 'owned'|'full'|'preview'|null, allowedPages }. */
function readingAccess(book, user, pageCount) {
    const owned = (user.purchasedBooks || []).some((id) => String(id) === String(book._id));
    if (owned) return { access: 'owned', allowedPages: pageCount };
    if (book.freeRead === 'full') return { access: 'full', allowedPages: pageCount };
    if (book.freeRead === 'preview') {
        return { access: 'preview', allowedPages: Math.min(pageCount, Math.max(1, Number(book.previewPages) || 10)) };
    }
    return { access: null, allowedPages: 0 };
}

async function readableBook(id) {
    if (!require('mongoose').Types.ObjectId.isValid(id)) return null;
    return Book.findById(id).select('title author price type fileUrl freeRead previewPages pageCount thumbnail listingStatus');
}

router.get('/:id/reader', auth, async (req, res) => {
    try {
        const book = await readableBook(req.params.id);
        if (!book || book.type !== 'ebook') return res.status(404).json({ message: 'Book not found' });
        if (!bookPages.isPdfBook(book)) {
            return res.status(400).json({ code: 'NOT_PDF', message: 'This book cannot be read online.' });
        }

        const owned = (req.user.purchasedBooks || []).some((id) => String(id) === String(book._id));
        if (!owned && book.freeRead !== 'full' && book.freeRead !== 'preview') {
            return res.status(403).json({ code: 'BUY_TO_READ', message: 'Buy this book to read it.' });
        }

        let pageCount = book.pageCount;
        if (!pageCount) {
            pageCount = await bookPages.pageCount(book);
            await Book.updateOne({ _id: book._id }, { $set: { pageCount } });
        }
        const { access, allowedPages } = readingAccess(book, req.user, pageCount);
        res.json({
            id: book._id,
            title: book.title,
            author: book.author,
            thumbnail: book.thumbnail,
            price: book.price,
            pageCount,
            allowedPages,
            access,
        });
    } catch (error) {
        console.error('[reader]', error.code || '', error.message);
        res.status(error.code === 'NOT_PDF' || error.code === 'NO_FILE' ? 400 : 500).json({
            code: error.code || 'READER_ERROR',
            message: error.code ? error.message : 'Could not open this book. Try again.',
        });
    }
});

router.get('/:id/pages/:n', auth, pageLimiter, async (req, res) => {
    try {
        const n = Number.parseInt(req.params.n, 10);
        const book = await readableBook(req.params.id);
        if (!book || book.type !== 'ebook' || !Number.isInteger(n) || n < 1) {
            return res.status(404).json({ message: 'Page not found' });
        }
        const pageCount = book.pageCount || (await bookPages.pageCount(book));
        const { access, allowedPages } = readingAccess(book, req.user, pageCount);
        if (!access) return res.status(403).json({ code: 'BUY_TO_READ', message: 'Buy this book to read it.' });
        if (n > pageCount) return res.status(404).json({ message: 'Page not found' });
        if (n > allowedPages) {
            return res.status(403).json({ code: 'BUY_TO_CONTINUE', message: `The free preview is ${allowedPages} pages. Buy the book to keep reading.`, allowedPages });
        }

        const jpeg = await bookPages.stampedPage(book, n, req.user);
        res.set({
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'private, no-store, max-age=0',
            'Content-Disposition': 'inline',
            'X-Content-Type-Options': 'nosniff',
        });
        res.send(jpeg);
    } catch (error) {
        console.error('[reader page]', error.code || '', error.message);
        res.status(error.code === 'NO_PAGE' ? 404 : 500).json({ message: 'Could not load this page. Try again.' });
    }
});

module.exports = router;