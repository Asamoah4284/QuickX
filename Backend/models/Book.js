const mongoose = require('mongoose');

const bookSchema = new mongoose.Schema({
    title: {
        type: String,
        required: true
    },
    author: {
        type: String,
        required: true
    },
    description: {
        type: String,
        required: true
    },
    whatYoullLearn: [{
        type: String,
        trim: true
    }],
    afterReadingOutcomes: [{
        type: String,
        trim: true
    }],
    testimonials: [{
        tagline: { type: String, trim: true, default: '' },
        quote: { type: String, trim: true, required: true },
        name: { type: String, trim: true, default: '' },
        role: { type: String, trim: true, default: '' },
        image: { type: String, trim: true, default: '' },
    }],
    type: {
        type: String,
        enum: ['ebook', 'hardcopy'],
        required: true
    },
    category: {
        type: String,
        enum: ['forex', 'crypto', 'general'],
        default: 'general'
    },
    price: {
        type: Number,
        required: true
    },
    /** Optional printed-book price when type is ebook (digital price is `price`). */
    hardcopyPrice: {
        type: Number,
        default: null,
    },
    fileUrl: {
        type: String,
        // Ebook PDF required except instructor drafts (PDFs live on plan rows)
        required: function() {
            if (this.type !== 'ebook') return false;
            if (this.source === 'instructor' && this.listingStatus === 'draft') {
                return false;
            }
            return true;
        },
    },
    /**
     * Reading in the site and app without buying, signed in only, never as a download:
     * 'none' (default), 'preview' (the first `previewPages` pages) or 'full' (the whole book).
     */
    freeRead: {
        type: String,
        enum: ['none', 'preview', 'full'],
        default: 'none',
    },
    previewPages: {
        type: Number,
        min: 1,
        max: 500,
        default: 10,
    },
    /** Filled in the first time the PDF is opened in the reader. */
    pageCount: {
        type: Number,
        default: null,
    },
    stock: {
        type: Number,
        // Required only for hardcopy books
        required: function() {
            return this.type === 'hardcopy';
        },
        default: function() {
            return this.type === 'ebook' ? null : 0;
        }
    },
    thumbnail: String,
    galleryImages: [{
        type: String,
        trim: true
    }],
    salesCount: {
        type: Number,
        default: 0
    },
    isbn: String,
    deliveryFee: {
        type: Number,
        default: function() {
            return this.type === 'hardcopy' ? 0 : null;
        }
    },
    deliveryOptions: {
        availableTypes: {
            type: [String],
            enum: ['pickup', 'pay_on_delivery', 'instant_pay'],
            default: ['pickup', 'pay_on_delivery', 'instant_pay']
        },
        estimatedDays: {
            type: String,
            default: '2 - 4 business days'
        },
        pickupLocations: {
            type: String,
            default: 'QuickX Distribution Center, Accra'
        },
        deliveryFee: {
            type: Number,
            default: 0
        }
    },
    watermarkTemplate: String,
    published: {
        type: Date,
        default: Date.now
    },
    // Instructor workflow fields
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    source: {
        type: String,
        enum: ['admin', 'instructor'],
        default: 'admin'
    },
    listingStatus: {
        type: String,
        enum: ['draft', 'pending_review', 'published', 'rejected'],
        default: 'draft'
    },
    rejectionReason: {
        type: String,
        default: ''
    },
    /** Shared purchase plans (singles + bundles) shown on the store page. */
    offerGroupId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'BookOfferGroup',
        default: null,
    },
    /** PDF-only row for a plan (Book 2, etc.), hidden from marketplace grid. */
    isPlanDeliverable: {
        type: Boolean,
        default: false,
    },
}, {
    timestamps: true
});

/** Legacy value stored on some books, normalize before enum validation. */
bookSchema.pre('validate', function normalizeListingStatus(next) {
    if (this.listingStatus === 'approved') {
        this.listingStatus = 'published';
    }
    next();
});

const Book = mongoose.model('Book', bookSchema);
module.exports = Book;