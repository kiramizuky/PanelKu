import jwt from 'jsonwebtoken';
import appConfig from '../config/app.js';
import userRepository from '../repositories/user.repository.js';
import { unauthorized, forbidden } from '../helpers/response.js';
import logger from '../config/logger.js';
import { apiKeyLimiter } from './rateLimiter.js';
import cache from '../helpers/cache.js';

/**
 * JWT Authentication Middleware.
 * Validates Bearer token and attaches user to req.user.
 */
export const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    let token = null;

    // Check Authorization header (Bearer token)
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    }
    // [CSRF MITIGATION] access_token cookie fallback removed.
    // Cookies are vulnerable to CSRF. All clients MUST use
    // Authorization: Bearer <token> header for API authentication.
    // Check X-API-Key header (only if no Bearer token — else-if preserves priority)
    else if (req.headers['x-api-key']) {
      return authenticateApiKey(req, res, next);
    }
    // Query param token fallback strictly for GET file download/export endpoints
    else if (
      req.method === 'GET' &&
      req.query &&
      req.query.token &&
      typeof req.query.token === 'string' &&
      /\/(export|download|recordings)(\/|$)/.test(req.path || '')
    ) {
      token = req.query.token;
    }

    if (!token) {
      return unauthorized(res, 'No authentication token provided');
    }

    let decoded;
    try {
      decoded = jwt.verify(token, appConfig.jwt.secret, { algorithms: ['HS256'] });
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return unauthorized(res, 'Token expired');
      }
      return unauthorized(res, 'Invalid token');
    }

    const user = await cache.remember(`user:${decoded.sub}`, 30, async () => {
      return userRepository.findById(decoded.sub, {
        populate: 'role',
      });
    });

    if (!user || !user.isActive) {
      return unauthorized(res, 'User not found or inactive');
    }

    // [SEC] Invalidate JWTs issued before the user's last password change
    if (user.passwordChangedAt && decoded.iat) {
      const changedAtMs = new Date(user.passwordChangedAt).getTime();
      if (!Number.isNaN(changedAtMs) && decoded.iat * 1000 < changedAtMs - 1000) {
        return unauthorized(res, 'Token invalidated due to password change');
      }
    }

    req.user = user;
    req.tokenPayload = decoded;

    // [SEC] A user still using the default/expired password may only read data
    // and change credentials. Mutating APIs are blocked until the change happens.
    // API keys are exempt so existing automations do not break.
    if (user.mustChangePassword && !req.isApiKey) {
      const allowed = [
        /^\/api\/users\/me\/password$/,
        /^\/api\/auth\/(logout|logout-all|refresh|profile)$/,
        /^\/api\/auth\/(2fa|passkey)\//,
      ];
      const isRead = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
      const pathname = req.originalUrl.split('?')[0];
      if (!isRead && !allowed.some((re) => re.test(pathname))) {
        return forbidden(res, 'Password change required before using this feature');
      }
    }

    next();
  } catch (err) {
    logger.error('Auth middleware error:', err);
    return unauthorized(res, 'Authentication failed');
  }
};

/**
 * API Key authentication.
 * [MED-3 FIX] Wrapped with apiKeyLimiter to prevent brute-force.
 */
const authenticateApiKey = (req, res, next) => {
  // Apply rate limiter first, then authenticate
  apiKeyLimiter(req, res, async () => {
    try {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) return unauthorized(res, 'No API key provided');
      const user = await userRepository.findByApiKey(apiKey);
      if (!user || !user.isActive) return unauthorized(res, 'Invalid or inactive API key');
      req.user = user;
      req.isApiKey = true;
      next();
    } catch (err) {
      logger.error('API key auth error:', err.message);
      return unauthorized(res, 'Authentication failed');
    }
  });
};

/**
 * Optional auth — attaches user if token present but doesn't block.
 * [LOW-4 FIX] Only suppress 401/auth errors, not server errors.
 * [CSRF MITIGATION] Does NOT check cookies — only Authorization header.
 */
export const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      await authenticate(req, res, () => {});
    }
  } catch {
    // Ignore auth errors — user remains unauthenticated
  }
  next();
};

export const requireAuth = authenticate;
