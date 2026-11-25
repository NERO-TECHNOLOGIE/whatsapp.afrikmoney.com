import dotenv from 'dotenv';
dotenv.config();

/** True when the request carries the bot's API key (X-API-KEY header or ?api_key). */
export const hasValidApiKey = (req) => {
    // No built-in fallback: a key that sits in the source code is public.
    const apiKey = process.env.API_KEY;
    const providedKey = req.headers['x-api-key'] || req.query.api_key;
    return !!apiKey && !!providedKey && providedKey === apiKey;
};

/**
 * Middleware to check API Key.
 * Accepts key via 'X-API-KEY'.
 */
export const authMiddleware = (req, res, next) => {
    if (!hasValidApiKey(req)) {
        return res.status(401).json({ error: 'Unauthorized: Invalid or missing API Key' });
    }

    next();
};
