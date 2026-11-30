const express = require('express');
const mongoose = require('mongoose');
const s3Config = require('./config/s3Config');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
require('dotenv').config();
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const helmet = require('helmet');
const auth = require('./middleware/auth');
const flexibleAuth = require('./middleware/flexibleAuth');
const { securityHeaders, requestSizeLimiter, preventParamPollution } = require('./middleware/security');

const app = express();
// Behind Nginx: read the client IP from X-Forwarded-For so rate limits apply per user, not per proxy.
app.set('trust proxy', 1);

// CORS must run before rate limiting / routes so every response (incl. 429 & OPTIONS preflight) gets CORS headers
const corsOptions = {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // Range and cache headers are needed for video and file downloads.
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Requested-With',
        'Accept',
        'Origin',
        'Range',
        'Cache-Control',
        'Pragma',
        'If-Modified-Since',
        'x-auth-token',
    ],
    exposedHeaders: ['Content-Range', 'Content-Length', 'ETag', 'Accept-Ranges'],
    credentials: true,
    preflightContinue: false,
    optionsSuccessStatus: 204,
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Security middleware
app.use(helmet({
    contentSecurityPolicy: false, // We use our custom CSP
    crossOriginEmbedderPolicy: false,
    // Images and files are loaded cross-origin by the frontend.
    crossOriginResourcePolicy: false,
}));

// Apply custom security headers
app.use(securityHeaders);

// Request size limiting
app.use(requestSizeLimiter);

// Prevent parameter pollution
app.use(preventParamPollution);

// Rate limiting - general API limit
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: process.env.API_RATE_LIMIT ? parseInt(process.env.API_RATE_LIMIT, 10) : 1000, // high enough for normal browsing
    message: 'Too many requests from this IP, please try again later.',
    standardHeaders: true,
    legacyHeaders: false,
});

// Stricter rate limit for auth endpoints
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // Limit each IP to 5 requests per windowMs
    message: 'Too many authentication attempts, please try again later.',
    skipSuccessfulRequests: true,
});

// S3 URL generation rate limiter
const s3UrlLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10, // limit each user to 10 requests per windowMs
    message: 'Too many upload requests, please try again later'
});

// Apply rate limiting to all API routes (OPTIONS preflight skipped so CORS stays reliable)
// Offline lesson streams can run for several minutes, do not count them against the burst limit.
app.use('/api/', (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    const path = String(req.originalUrl || req.url || '');
    if (/\/courses\/[^/]+\/lessons\/[^/]+\/download(?:-stream)?(?:\?|$)/.test(path)) {
        return next();
    }
    return apiLimiter(req, res, next);
});

// Middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Prevent NoSQL injection attacks
app.use(mongoSanitize());

// Database connection
console.log('Attempting to connect to MongoDB...');

mongoose.connect(process.env.MONGODB_URI, {
    authSource: 'admin',
    connectTimeoutMS: 30000,
    socketTimeoutMS: 45000,
    serverSelectionTimeoutMS: 30000,
    maxIdleTimeMS: 30000,
    minPoolSize: 1,
    maxPoolSize: 10,
    retryWrites: true,
    retryReads: true,
    heartbeatFrequencyMS: 10000
})
.then(() => {
    console.log('MongoDB connection successful');
})
.catch(err => {
    console.error('MongoDB connection error:', err.message);
});

const db = mongoose.connection;
db.on('error', (err) => {
    console.error('MongoDB connection error:', err);
});
const Book = require('./models/Book');
const BookOfferGroup = require('./models/BookOfferGroup');
const {
    ensureOfferGroupPlanBooksEmbeds,
    migrateMarketplaceListings,
    enrichDeliverableBookThumbnails,
} = require('./utils/bookOfferHelpers');
db.once('open', async () => {
    console.log('Connected to MongoDB');
    try {
        const legacy = await Book.updateMany(
            { listingStatus: 'approved' },
            { $set: { listingStatus: 'published' } }
        );
        if (legacy.modifiedCount > 0) {
            console.log(`Migrated ${legacy.modifiedCount} book(s) listingStatus approved → published`);
        }
    } catch (e) {
        console.error('book listingStatus migration:', e.message);
    }
    try {
        const groups = await BookOfferGroup.find({});
        let filled = 0;
        for (const group of groups) {
            const before = JSON.stringify(group.options?.map((o) => o.planBooks));
            const updated = await ensureOfferGroupPlanBooksEmbeds(group);
            const after = JSON.stringify(updated.options?.map((o) => o.planBooks));
            if (before !== after) filled += 1;
        }
        if (filled > 0) {
            console.log(`Backfilled planBooks (PDF URLs) on ${filled} offer group(s)`);
        }
    } catch (e) {
        console.error('offer group planBooks migration:', e.message);
    }
    try {
        const listingFix = await migrateMarketplaceListings();
        if (listingFix > 0) {
            console.log(`Marketplace listings: synced storefront for ${listingFix} offer group(s)`);
        }
    } catch (e) {
        console.error('marketplace listing migration:', e.message);
    }
    try {
        const thumbs = await enrichDeliverableBookThumbnails();
        if (thumbs > 0) {
            console.log(`Copied storefront thumbnails onto ${thumbs} plan deliverable book(s)`);
        }
    } catch (e) {
        console.error('deliverable thumbnail migration:', e.message);
    }
    try {
        const created = await require('./models/Product').ensureDefaults();
        if (created > 0) console.log(`Seeded ${created} default product(s). Set real prices in Admin → Pricing`);
    } catch (e) {
        console.error('product seed:', e.message);
    }
    try {
        const r = await require('./services/communityFreeService').makeCommunityFreeOnce();
        if (r.ran) console.log(`Community is now free: ${r.offSale} plan(s) off sale, ${r.bundles} bundle(s) updated, ${r.rooms} plan room(s) added`);
    } catch (e) {
        console.error('free community step:', e.message);
    }
    try {
        // The mentor's own account must never be locked behind a sign-up code.
        const ownerId = await require('./services/ownerService').getOwnerId();
        if (ownerId) await require('./models/User').updateOne({ _id: ownerId, isVerified: { $ne: true } }, { $set: { isVerified: true } });
    } catch (e) {
        console.error('owner verified flag:', e.message);
    }
    if (!process.env.MOOLRE_API_KEY) {
        console.warn(process.env.NODE_ENV === 'development'
            ? 'MOOLRE_API_KEY is not set: sign-in codes are printed here instead of texted.'
            : 'MOOLRE_API_KEY is not set: sign-in codes can only go by email. Set it to send texts.');
    }
    try {
        const added = await require('./scripts/seedEvents').seedSampleEventsOnce();
        if (added > 0) console.log(`Added ${added} sample past events. Edit or delete them in Admin > Events.`);
    } catch (e) {
        console.error('event seed:', e.message);
    }
    try {
        const { migrateLegacySubscriptions } = require('./services/entitlementService');
        const r = await migrateLegacySubscriptions();
        if (r.migrated > 0) console.log(`Carried ${r.migrated} active subscription(s) over to entitlements`);
    } catch (e) {
        console.error('subscription → entitlement migration:', e.message);
    }
    try {
        // Courses created before listings existed count as published admin courses.
        const Course = require('./models/Course');
        await Course.updateMany(
            { $or: [{ source: { $exists: false } }, { listingStatus: { $exists: false } }] },
            { $set: { source: 'admin', listingStatus: 'published' } }
        );
    } catch (e) {
        console.error('course listing backfill:', e.message);
    }
});

// Routes
app.use('/api/users', require('./routes/userRoutes'));
app.use('/api/courses', require('./routes/courseRoutes'));
app.use('/api/books', require('./routes/bookRoutes'));
app.use('/api/events', require('./routes/eventRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/payments', require('./routes/paymentRoutes'));
app.use('/api/payments/moolre', require('./routes/moolrePaymentRoutes'));
app.use('/api/payments/paystack', require('./routes/appCheckoutRoutes'));
app.use('/api/wallet', require('./routes/walletRoutes'));
app.use('/api/bookings', require('./routes/bookingRoutes'));
app.use('/api', require('./routes/couponRoutes'));
app.use('/api/mentorships', require('./routes/mentorshipRoutes'));
app.use('/api/instructor/courses', require('./routes/instructorCourseRoutes'));
app.use('/api/instructor/books', require('./routes/instructorBookRoutes'));
app.use('/api/instructor/book-offers', require('./routes/instructorOfferGroupRoutes'));
app.use('/api', require('./routes/subscriptionRoutes'));
app.use('/api', require('./routes/productRoutes'));
app.use('/api/signals', require('./routes/signalRoutes'));
app.use('/api/community', require('./routes/communityRoutes'));
app.use('/api/ptrading', require('./routes/ptradingRoutes'));
app.use('/api/notifications', require('./routes/notificationRoutes'));
app.use('/api/withdrawals', require('./routes/withdrawalRoutes'));

// Serve static files from 'public' folder
app.use(express.static(path.join(__dirname, 'public')));
app.get('/ads.txt', (req, res) => {
    res.sendFile(path.join(__dirname, 'ads.txt'));
});
  
app.get('/sitemap.xml', (req, res) => {
    res.sendFile(path.join(__dirname, 'sitemap.xml'));
});

app.get('/s3Url', flexibleAuth, s3UrlLimiter, async (req, res) => {
    try {
        const { contentType } = req.query;
        // Log the request for audit purposes
        console.log(`S3 URL generated for ${req.userType}: ${req.user._id} at ${new Date().toISOString()} (type: ${contentType})`);
        
        const uploadURL = await s3Config.generateImageUrl(contentType);
        console.log(`[API] Image upload URL requested by ${req.userType}: ${req.user?._id || 'unknown'} (type: ${contentType})`);
        res.json({ url: uploadURL });
    } catch (error) {
        console.error('S3 URL generation error:', error);
        res.status(500).json({ message: 'Failed to generate upload URL' });
    }
});

app.get('/s3VideoUrl', flexibleAuth, s3UrlLimiter, async (req, res) => {
    try {
        const { contentType } = req.query;
        console.log(
            `S3 Video URL generated for ${req.userType}: ${req.user._id} at ${new Date().toISOString()} (type: ${contentType || 'default'})`
        );

        const uploadURL = await s3Config.generateVideoUrl(contentType);
        res.json({ url: uploadURL });
    } catch (error) {
        console.error('S3 Video URL generation error:', error);
        res.status(500).json({ message: 'Failed to generate upload URL' });
    }
});

// Public display settings: which currency prices are shown in, and the USD to GHS rate.
app.get('/api/platform/settings', async (req, res) => {
    try {
        res.json(await require('./services/platformSettings').getPublicSettings());
    } catch {
        res.json(require('./services/platformSettings').toPublic(null));
    }
});

app.get('/', async (req, res) => {
    res.send('Hello World');
});

// Error handler middleware
app.use((err, req, res, next) => {
    console.error(err.stack);
    
    // Don't leak error details in production
    const isDevelopment = process.env.NODE_ENV === 'development';
    
    res.status(err.status || 500).json({ 
        message: err.message || 'Server error',
        ...(isDevelopment && { stack: err.stack })
    });
});

const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, '0.0.0.0', () =>
    console.log(`Server running on port ${PORT} (http://0.0.0.0:${PORT})`)
);

/** Graceful shutdown so nodemon/dev restarts close HTTP + Mongo cleanly (fewer ECONNRESET mid-query logs). */
function gracefulShutdown(signal) {
    console.log(`\n${signal}: closing HTTP server and MongoDB connection...`);
    server.close((err) => {
        if (err) console.error('Error closing HTTP server:', err.message);
        mongoose
            .disconnect()
            .then(() => {
                console.log('MongoDB disconnected.');
                process.exit(0);
            })
            .catch((e) => {
                console.error('MongoDB close error:', e.message);
                process.exit(1);
            });
    });
    setTimeout(() => {
        console.error('Forced shutdown after timeout.');
        process.exit(1);
    }, 10000).unref();
}

process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.once('SIGINT', () => gracefulShutdown('SIGINT'));
