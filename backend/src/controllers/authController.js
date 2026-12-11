/**
 * Authentication Controller
 * 
 * This controller handles HTTP requests for authentication endpoints. Controllers
 * are thin orchestration layers that extract data from requests, call services to
 * perform business logic, and format responses. By keeping controllers focused on
 * HTTP concerns, we maintain clean separation of concerns.
 * 
 * All controllers follow the pattern:
 * 1. Extract and validate request data
 * 2. Call appropriate service functions
 * 3. Format and return response
 * 4. Handle errors gracefully
 */

import fs from 'fs/promises';
import * as authService from '../services/authService.js';
import { verifyGoogleToken, verifyYandexToken } from '../services/oauthService.js';
import {
  uploadAvatar as cloudinaryUploadAvatar,
  hasPlainTransformations,
  isOwnedAsset,
  ownCloudPublicId,
  ownedFolders,
} from '../config/cloudinary.js';
import { AVATAR_REFUSALS, UPLOAD_REFUSALS } from '../constants/partnerSectionRefusals.js';
import { sendWithinDailyAllowance } from '../services/uploadAllowance.js';
import { discardUnrecordedUpload } from '../services/unrecordedUpload.js';
import logger from '../utils/logger.js';
import { NAME_REFUSALS } from '../utils/userName.js';
import { AUTH_REFUSALS } from '../constants/authRefusals.js';
import { NEW_ACCOUNTS_DAY_LIMIT } from '../constants/registrationLimit.js';
import { sendRateLimitRefusal, spendRouteLimit } from '../middleware/rateLimiter.js';

/**
 * A link into the user's own avatar folder on our cloud (the folder layout is
 * the ownership record — config/cloudinary.js, ownedFolders) that shows that
 * file and nothing else: a delivery URL may carry transformations that draw
 * text, a remote file or another asset over it, and the site and the app show
 * the stored link as is (review 02.10.2026, N3 — the rule card media follow).
 * The link is stored as sent, so it must be exactly the address the checks
 * read — origin, path and query, as for card media (establishmentService,
 * mediaLinkRefusal): a dot segment the parser resolves
 * (`l_text:…,co_red/../avatars/…`), a fragment or a user part would keep in
 * the stored text something no check has seen.
 *
 * @param {*} url - Client-supplied avatar_url
 * @param {string} userId - Authenticated caller
 * @returns {boolean}
 */
const isOwnAvatarUrl = (url, userId) => {
  const publicId = ownCloudPublicId(url);
  if (publicId === null) return false;
  const { origin, pathname, search } = new URL(url);
  return `${origin}${pathname}${search}` === url
    && hasPlainTransformations(url)
    && isOwnedAsset(publicId, [ownedFolders.avatars(userId)]);
};

/**
 * Register a new user
 * 
 * POST /api/v1/auth/register
 * 
 * This endpoint creates a new user account and automatically logs them in by
 * returning JWT tokens. This provides smooth user experience where registration
 * flows directly into app usage without requiring separate login.
 * 
 * Request body:
 * - email (optional if phone provided): User's email address
 * - phone (optional if email provided): User's phone number
 * - password: Plain text password (will be hashed)
 * - name: User's display name
 * - authMethod: 'email' or 'phone'
 * 
 * Response:
 * - 201 Created: User registered successfully with tokens
 * - 400 Bad Request: Invalid input data
 * - 409 Conflict: Email or phone already exists
 * - 429 Too Many Requests: Rate limit exceeded
 */
export async function register(req, res, next) {
  try {
    const { email, phone, password, name } = req.body;
    let { authMethod } = req.body;
    
    // Validate that at least email or phone is provided
    if (!email && !phone) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.emailOrPhoneRequired,
        },
      });
    }
    
    // Auto-detect authMethod if not provided
    if (!authMethod) {
      if (email && !phone) {
        authMethod = 'email';
      } else if (phone && !email) {
        authMethod = 'phone';
      } else if (email && phone) {
        // Both provided, default to email
        authMethod = 'email';
      }
    }
    
    // Validate auth method matches provided credentials
    if (authMethod === 'email' && !email) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.emailRequired,
        },
      });
    }
    
    if (authMethod === 'phone' && !phone) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.phoneRequired,
        },
      });
    }
    
    // Create the user account, within the address's day of new accounts: a request
    // that creates nothing (a taken address) gives its place back.
    const newAccount = await spendRouteLimit(req, NEW_ACCOUNTS_DAY_LIMIT);
    if (!newAccount.granted) {
      return sendRateLimitRefusal(res, newAccount);
    }

    let user;
    try {
      user = await authService.createUser({
        email,
        phone,
        password,
        name,
        authMethod,
      });
    } catch (error) {
      await newAccount.giveBack();
      throw error;
    }
    
    // Generate token pair for immediate login
    const tokens = await authService.generateTokenPair(user);

    // Email registrations get their first verification code before the
    // response; only the email itself goes out in the background, so
    // registration never waits for the mail provider. A failure here must not
    // fail the registration — the user can request a new code.
    if (user.email && authMethod === 'email') {
      await authService.issueEmailVerificationCode(user.id).catch((err) => {
        logger.warn('Failed to issue verification code after registration', {
          userId: user.id,
          error: err.message,
        });
      });
    }

    // Return user data with tokens
    // Note: We return full user object so frontend can store user profile
    return res.status(201).json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          role: user.role,
          authMethod: user.auth_method,
          createdAt: user.created_at,
        },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenType: 'Bearer',
        expiresIn: tokens.expiresIn,
      },
    });
    
  } catch (error) {
    // Handle duplicate email/phone errors with specific response
    if (error.message === 'EMAIL_ALREADY_EXISTS') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'EMAIL_EXISTS',
          message: AUTH_REFUSALS.emailExists,
        },
      });
    }
    
    if (error.message === 'PHONE_ALREADY_EXISTS') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'PHONE_EXISTS',
          message: AUTH_REFUSALS.phoneExists,
        },
      });
    }
    
    // Pass unexpected errors to error handling middleware
    next(error);
  }
}

/**
 * Login with existing credentials
 * 
 * POST /api/v1/auth/login
 * 
 * Authenticates a user with email/phone and password. Returns JWT tokens if
 * credentials are valid. This endpoint has stricter rate limiting to prevent
 * brute force attacks.
 * 
 * Request body:
 * - email (optional if phone provided): User's email address
 * - phone (optional if email provided): User's phone number
 * - password: User's password
 * 
 * Response:
 * - 200 OK: Login successful with tokens
 * - 401 Unauthorized: Invalid credentials
 * - 429 Too Many Requests: Rate limit exceeded
 */
export async function login(req, res, next) {
  try {
    const { email, phone, password } = req.body;
    
    // Validate that credentials are provided
    if (!email && !phone) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.emailOrPhoneRequired,
        },
      });
    }
    
    if (!password) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.passwordRequired,
        },
      });
    }
    
    // Verify credentials. A panel account (admin, viewer) gets a session
    // through the panel's own login only — its role gate, its rate limit
    // (directive service_accounts 2026-10-15, B1; critic 2B S2): here it is
    // answered exactly as a wrong password, whether its password was right or
    // not (verifyCredentials, panelAccounts: false), so this door — with its
    // milder limit — cannot be used to test a panel password either.
    const user = await authService.verifyCredentials({
      email,
      phone,
      password,
    }, { panelAccounts: false });

    // If credentials invalid, return generic error message
    // We don't specify whether email/phone exists or password wrong
    // This prevents username enumeration attacks
    if (!user) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message: AUTH_REFUSALS.invalidCredentials,
        },
      });
    }
    
    // Generate token pair for authenticated session
    const tokens = await authService.generateTokenPair(user);
    
    // Return user data with tokens. emailVerified as /auth/me gives it, the
    // stored flag: without it the app took a confirmed e-mail for unconfirmed
    // after every password login, until its next start (thread «Отзыв без
    // текста», 22.11.2026).
    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          role: user.role,
          authMethod: user.auth_method,
          avatarUrl: user.avatar_url,
          emailVerified: user.email_verified,
          lastLoginAt: user.last_login_at,
        },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenType: 'Bearer',
        expiresIn: tokens.expiresIn,
      },
    });
    
  } catch (error) {
    // Pass errors to error handling middleware
    next(error);
  }
}

/**
 * Refresh access token
 * 
 * POST /api/v1/auth/refresh
 * 
 * Exchanges a valid refresh token for a new access token and refresh token pair.
 * Implements strict token rotation where old refresh token is immediately
 * invalidated. If already-used token is presented, all user tokens are invalidated
 * as security measure.
 * 
 * Request body:
 * - refreshToken: Current valid refresh token
 * 
 * Response:
 * - 200 OK: New token pair issued
 * - 401 Unauthorized: Invalid, expired or revoked token
 * - 403 Forbidden: Token reuse detected (security alert)
 */
export async function refresh(req, res, next) {
  try {
    const { refreshToken } = req.body;
    
    // Validate that refresh token is provided
    if (!refreshToken) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.sessionInvalid,
        },
      });
    }
    
    // Attempt to refresh the token
    const result = await authService.refreshAccessToken(refreshToken);
    
    // Return new token pair with user info
    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: result.user.id,
          email: result.user.email,
          phone: result.user.phone,
          name: result.user.name,
          role: result.user.role,
        },
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        tokenType: 'Bearer',
        expiresIn: result.expiresIn,
      },
    });
    
  } catch (error) {
    // Handle specific token errors with appropriate responses
    if (error.message === 'INVALID_REFRESH_TOKEN') {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_TOKEN',
          message: AUTH_REFUSALS.sessionInvalid,
        },
      });
    }
    
    if (error.message === 'REFRESH_TOKEN_EXPIRED') {
      return res.status(401).json({
        success: false,
        error: {
          code: 'TOKEN_EXPIRED',
          message: AUTH_REFUSALS.sessionExpired,
        },
      });
    }

    if (error.message === 'REFRESH_TOKEN_REVOKED') {
      // Issued before a password reset, a detected reuse or an account
      // takeover ended every session of the account — the code authenticate
      // answers such an access token with. 401, not the 403 of the reuse
      // alarm: nothing was replayed, the session is simply over. Every client
      // signs out on either.
      return res.status(401).json({
        success: false,
        error: {
          code: 'TOKEN_REVOKED',
          message: AUTH_REFUSALS.sessionRevoked,
        },
      });
    }

    if (error.message === 'REFRESH_TOKEN_REUSE_DETECTED') {
      // This is a security incident - return 403 Forbidden. The text is the
      // one the person reads; the code and status are what the clients act on.
      return res.status(403).json({
        success: false,
        error: {
          code: 'TOKEN_REUSE_DETECTED',
          message: AUTH_REFUSALS.sessionReuse,
        },
      });
    }
    
    if (error.message === 'USER_ACCOUNT_INACTIVE') {
      return res.status(401).json({
        success: false,
        error: {
          code: 'ACCOUNT_INACTIVE',
          message: AUTH_REFUSALS.accountInactive,
        },
      });
    }
    
    // Pass unexpected errors to error handling middleware
    next(error);
  }
}

/**
 * Logout user
 * 
 * POST /api/v1/auth/logout
 * 
 * Invalidates the user's current refresh token, preventing further token refreshes.
 * The access token continues to work until its natural expiration (4 hours,
 * JWT_ACCESS_EXPIRY): logging out ends the session's renewal, not the account.
 * Switching an account off is what stops its tokens at once — authenticate
 * checks the account on every request (services/accountStatus.js) — and so
 * does ending all its sessions (password reset, detected token reuse).
 * 
 * This endpoint requires authentication via access token in Authorization header.
 * 
 * Request body:
 * - refreshToken: Current refresh token to invalidate
 * 
 * Response:
 * - 200 OK: Logout successful
 * - 401 Unauthorized: Not authenticated
 */
export async function logout(req, res, next) {
  try {
    const { refreshToken } = req.body;
    
    // Validate that refresh token is provided
    if (!refreshToken) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.sessionInvalid,
        },
      });
    }
    
    // Invalidate the refresh token
    await authService.invalidateRefreshToken(refreshToken);
    
    // Log the logout for audit trail
    logger.info('User logged out', { 
      userId: req.user.userId, // Set by authentication middleware
    });
    
    // Return success response
    return res.status(200).json({
      success: true,
      data: {
        message: AUTH_REFUSALS.signedOut,
      },
    });
    
  } catch (error) {
    // Pass errors to error handling middleware
    next(error);
  }
}

/**
 * Update current user's profile
 *
 * PUT /api/v1/auth/profile
 *
 * Updates the authenticated user's profile fields (name, avatar_url).
 * At least one field must be provided.
 *
 * Request body:
 * - name (optional): New display name — letters, space, hyphen, apostrophe,
 *   2–50 characters, no мат (utils/userName.js)
 * - avatar_url (optional): null / '' to remove the avatar, or a link into the
 *   caller's own avatar folder on our cloud that only resizes or reformats the
 *   file; any other value is ignored
 *
 * Response:
 * - 200 OK: Updated user information
 * - 400 Bad Request: No fields provided or validation error
 * - 401 Unauthorized: Not authenticated
 * - 404 Not Found: User not found
 */
export async function updateProfile(req, res, next) {
  try {
    const userId = req.user.userId;
    const { name, avatar_url } = req.body;

    // Ensure at least one field is provided
    if (name === undefined && avatar_url === undefined) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: AUTH_REFUSALS.profileFieldRequired,
        },
      });
    }

    // POST /auth/avatar destroys the previous avatar by this link, and an
    // arbitrary link let any user get someone else's file destroyed (review
    // 02.10.2026, N1): a client may only clear the avatar or point into its own
    // avatar folder, with a link that draws nothing over the file (N3).
    // Neither client sends the field (the site sends { name },
    // the app sends the name only, in every version), so anything else is
    // ignored rather than refused — a client echoing a stored value must not
    // break a name change.
    let avatarUrl = avatar_url;
    if (avatarUrl !== undefined && avatarUrl !== null && avatarUrl !== ''
      && !isOwnAvatarUrl(avatarUrl, userId)) {
      logger.warn('Profile update: avatar_url not a plain link into the caller\'s avatar folder ignored');
      avatarUrl = undefined;
    }

    const user = await authService.updateUserProfile(userId, {
      name,
      avatarUrl,
    });

    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          role: user.role,
          authMethod: user.auth_method,
          avatarUrl: user.avatar_url,
          emailVerified: user.email_verified,
          phoneVerified: user.phone_verified,
          createdAt: user.created_at,
        },
      },
    });

  } catch (error) {
    // The name rule's refusals, in Russian: the app and the site show the
    // message as is. Same status and shape as before.
    if (Object.hasOwn(NAME_REFUSALS, error.message)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: NAME_REFUSALS[error.message] },
      });
    }
    if (error.message === 'AVATAR_URL_TOO_LONG') {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: AUTH_REFUSALS.avatarUrlTooLong },
      });
    }
    if (error.message === 'USER_NOT_FOUND') {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: AUTH_REFUSALS.accountNotFound },
      });
    }
    next(error);
  }
}

/**
 * Upload user avatar
 *
 * POST /api/v1/auth/avatar
 *
 * Accepts a multipart/form-data file upload (field: "avatar").
 * Saves the file and updates the user's avatar_url in database.
 *
 * Response:
 * - 200 OK: Avatar uploaded, returns new avatar URL
 * - 400 Bad Request: No file or invalid file type
 * - 401 Unauthorized: Not authenticated
 * - 429 RATE_LIMIT_EXCEEDED: the account's daily upload allowance is spent
 *   (services/uploadAllowance.js; the app shows its own text for the avatar)
 *
 * When the write of avatar_url fails after the upload, the new file is
 * deleted unless the row may hold it (services/unrecordedUpload.js — the rule
 * of the promotion's picture and the card's media, from 19.10.2026); the
 * error goes on as before.
 */
export async function uploadAvatar(req, res, next) {
  const tempFilePath = req.file?.path;
  try {
    const userId = req.user.userId;

    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'NO_FILE',
          message: AVATAR_REFUSALS.fileRequired,
        },
      });
    }

    const currentUser = await authService.findUserById(userId);
    // The account was deleted or switched off after the check at the door (the
    // status is cached for seconds, and multer read the body in between): nothing
    // goes up to the cloud for it, where nobody would remove the file.
    if (!currentUser) {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: AUTH_REFUSALS.accountNotFound },
      });
    }

    // Upload new avatar to Cloudinary, within the account's daily upload
    // allowance, shared with every uploader (services/uploadAllowance.js): a
    // spent one is a 429 AppError, passed on to errorHandler below.
    const uploadResult = await sendWithinDailyAllowance(
      // The avatars' own pool of the new accounts' ceiling: a guest's avatar
      // does not take the day of the new partners' cards.
      { userId, bytes: req.file.size, message: UPLOAD_REFUSALS.dailyLimit, pool: 'avatar' },
      () => cloudinaryUploadAvatar(tempFilePath, userId),
    );
    const avatarUrl = uploadResult.secure_url;

    // Update avatar_url in database with absolute Cloudinary URL. The service
    // throws USER_NOT_FOUND when the UPDATE matched no row (the account was
    // deactivated meanwhile) and AVATAR_URL_TOO_LONG before the query: no row
    // holds the file then for certain; any other error is the query's own.
    let user;
    try {
      user = await authService.updateUserProfile(userId, { avatarUrl });
    } catch (error) {
      const notWritten = error.message === 'USER_NOT_FOUND' || error.message === 'AVATAR_URL_TOO_LONG';
      await discardUnrecordedUpload(uploadResult.public_id, [ownedFolders.avatars(userId)], notWritten ? null : error);
      throw error;
    }

    // The old avatar leaves the cloud with the CDN's copies: updateUserProfile
    // queues its file in the transaction that writes the new link
    // (services/avatarFiles.js, migration 041) — only a file of our cloud inside
    // the caller's own avatar folder (review 02.10.2026, N1). The new photo is
    // the caller's at once; other people see it after a moderator approves it.
    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          role: user.role,
          authMethod: user.auth_method,
          avatarUrl: user.avatar_url,
          emailVerified: user.email_verified,
          phoneVerified: user.phone_verified,
          createdAt: user.created_at,
        },
      },
    });

  } catch (error) {
    if (error.message === 'INVALID_FILE_TYPE') {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_FILE_TYPE',
          message: AVATAR_REFUSALS.invalidFileType,
        },
      });
    }
    next(error);
  } finally {
    // Always clean up temp file
    if (tempFilePath) {
      fs.unlink(tempFilePath).catch(() => {});
    }
  }
}

/**
 * Get current authenticated user
 *
 * GET /api/v1/auth/me
 * 
 * Returns information about the currently authenticated user based on the
 * access token in the Authorization header. Useful for frontend to verify
 * authentication status and retrieve user profile.
 * 
 * This endpoint requires authentication.
 * 
 * Response:
 * - 200 OK: User information
 * - 401 Unauthorized: Not authenticated
 */
export async function getCurrentUser(req, res, next) {
  try {
    // User ID is extracted from JWT by authentication middleware
    const userId = req.user.userId;
    
    // Find user in database
    const user = await authService.findUserById(userId);
    
    if (!user) {
      return res.status(404).json({
        success: false,
        error: {
          code: 'USER_NOT_FOUND',
          message: AUTH_REFUSALS.accountNotFound,
        },
      });
    }
    
    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          role: user.role,
          authMethod: user.auth_method,
          avatarUrl: user.avatar_url,
          emailVerified: user.email_verified,
          phoneVerified: user.phone_verified,
          createdAt: user.created_at,
        },
      },
    });

  } catch (error) {
    next(error);
  }
}

/**
 * OAuth login
 *
 * POST /api/v1/auth/oauth
 *
 * Authenticates user via Google or Yandex OAuth token.
 * Creates new user or links existing account as needed.
 *
 * Request body:
 * - provider: 'google' or 'yandex'
 * - token: ID token (Google) or OAuth token (Yandex)
 *
 * Response matches login response structure exactly.
 */
export async function oauthLogin(req, res, next) {
  try {
    const { provider, token } = req.body;

    // Verify token with appropriate provider
    let providerData;
    if (provider === 'google') {
      providerData = await verifyGoogleToken(token);
    } else if (provider === 'yandex') {
      providerData = await verifyYandexToken(token);
    } else {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_PROVIDER',
          message: AUTH_REFUSALS.oauthProviderUnsupported,
        },
      });
    }

    // Authenticate or create user: a new account spends the address's day of new
    // accounts, as POST /auth/register does.
    const result = await authService.authenticateWithOAuth(providerData, {
      reserveNewAccount: () => spendRouteLimit(req, NEW_ACCOUNTS_DAY_LIMIT),
    });

    // emailVerified as /auth/me gives it — the stored flag, read back after
    // this login wrote it: a new account takes the provider's (Yandex always,
    // Google its own `email_verified`), a link or a takeover of an unconfirmed
    // account sets it true, and so does a later login once the provider has
    // confirmed the account's own address. Without it the app took the e-mail
    // for unconfirmed until its next start and asked a code of a person whose
    // address the provider had proven (thread «Отзыв без текста», 21.11.2026).
    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: result.user.id,
          email: result.user.email,
          phone: result.user.phone || null,
          name: result.user.name,
          role: result.user.role,
          authMethod: result.user.auth_method,
          avatarUrl: result.user.avatar_url,
          emailVerified: result.user.email_verified,
          lastLoginAt: result.user.last_login_at,
        },
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        tokenType: 'Bearer',
        expiresIn: result.expiresIn,
      },
    });

  } catch (error) {
    if (error.message === 'OAUTH_REGISTRATION_LIMIT') {
      return sendRateLimitRefusal(res, error.refusal);
    }

    if (error.message === 'OAUTH_INVALID_TOKEN') {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_TOKEN',
          // The service that failed is named: the app shows the text as is.
          message: req.body?.provider === 'yandex'
            ? AUTH_REFUSALS.oauthYandexFailed
            : AUTH_REFUSALS.oauthGoogleFailed,
        },
      });
    }

    if (error.message === 'OAUTH_NO_EMAIL') {
      return res.status(400).json({
        success: false,
        error: {
          code: 'OAUTH_NO_EMAIL',
          message: AUTH_REFUSALS.oauthNoEmail,
        },
      });
    }

    if (error.message === 'OAUTH_EMAIL_NOT_VERIFIED') {
      return res.status(403).json({
        success: false,
        error: {
          code: 'OAUTH_EMAIL_NOT_VERIFIED',
          message: AUTH_REFUSALS.oauthEmailNotVerified,
        },
      });
    }

    if (error.message === 'ACCOUNT_DEACTIVATED') {
      return res.status(403).json({
        success: false,
        error: {
          code: 'ACCOUNT_DEACTIVATED',
          message: AUTH_REFUSALS.accountDeactivated,
        },
      });
    }

    if (error.message === 'OAUTH_ACCOUNT_CONFLICT') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'ACCOUNT_CONFLICT',
          message: AUTH_REFUSALS.oauthConflict,
        },
      });
    }

    next(error);
  }
}

/**
 * Issue (or re-issue) a 6-digit email verification code
 *
 * POST /api/v1/auth/send-verification-code
 *
 * Protected endpoint. Sends a verification code to the authenticated user's
 * email. Service layer enforces a per-user limit of 5 sends per hour.
 *
 * Response:
 *  - 200 OK: Code issued (sent flag indicates Resend delivery status)
 *  - 400 NO_EMAIL: Account has no email address (phone-only or OAuth user)
 *  - 404 USER_NOT_FOUND
 *  - 409 EMAIL_ALREADY_VERIFIED
 *  - 429 RATE_LIMITED
 */
export async function sendVerificationCode(req, res, next) {
  try {
    const userId = req.user.userId;
    const result = await authService.sendEmailVerificationCode(userId);

    return res.status(200).json({
      success: true,
      data: {
        sent: result.sent,
        expiresAt: result.expiresAt,
      },
    });
  } catch (error) {
    if (error.message === 'EMAIL_ALREADY_VERIFIED') {
      return res.status(409).json({
        success: false,
        error: { code: 'EMAIL_ALREADY_VERIFIED', message: AUTH_REFUSALS.emailAlreadyVerified },
      });
    }
    if (error.message === 'NO_EMAIL') {
      return res.status(400).json({
        success: false,
        error: { code: 'NO_EMAIL', message: AUTH_REFUSALS.noEmail },
      });
    }
    if (error.message === 'RATE_LIMITED') {
      return res.status(429).json({
        success: false,
        error: { code: 'RATE_LIMITED', message: AUTH_REFUSALS.codeSendLimited },
      });
    }
    if (error.message === 'USER_NOT_FOUND') {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: AUTH_REFUSALS.accountNotFound },
      });
    }
    next(error);
  }
}

/**
 * Verify a 6-digit email verification code
 *
 * POST /api/v1/auth/verify-email-code
 *
 * Protected endpoint. Validates the submitted code against the latest active
 * verification code for the user. On success, sets users.email_verified=true.
 *
 * Body:
 *  - code: 6-digit string
 *
 * Response:
 *  - 200 OK: Verified, returns updated user
 *  - 400 INVALID_REQUEST: Code missing or wrong format
 *  - 401 INVALID_CODE: Code does not match (an attempt spent; the 5th retires the code)
 *  - 403 ACCOUNT_DEACTIVATED: the right code, but the person was blocked and
 *    their account deleted since (services/blockedPersonMarks.js). Not the 401
 *    ACCOUNT_INACTIVE of a switched-off account: this one is on, and the
 *    clients would refresh its session and send the spent code again
 *  - 410 INVALID_OR_EXPIRED_CODE: No active code — expired, used, or its attempts spent
 *  - 429 TOO_MANY_ATTEMPTS: An active code with no attempts left (only the
 *    counting before spendCodeAttempt could leave one); it is retired
 */
export async function verifyEmailCode(req, res, next) {
  try {
    const userId = req.user.userId;
    const { code } = req.body;

    if (!code || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_REQUEST', message: AUTH_REFUSALS.codeFormat },
      });
    }

    const user = await authService.verifyEmailCode(userId, code);

    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          name: user.name,
          role: user.role,
          authMethod: user.auth_method,
          avatarUrl: user.avatar_url,
          emailVerified: user.email_verified,
          phoneVerified: user.phone_verified,
          createdAt: user.created_at,
        },
      },
    });
  } catch (error) {
    if (error.message === 'INVALID_OR_EXPIRED_CODE') {
      return res.status(410).json({
        success: false,
        error: { code: 'INVALID_OR_EXPIRED_CODE', message: AUTH_REFUSALS.codeExpired },
      });
    }
    if (error.message === 'TOO_MANY_ATTEMPTS') {
      return res.status(429).json({
        success: false,
        error: { code: 'TOO_MANY_ATTEMPTS', message: AUTH_REFUSALS.codeTooManyAttempts },
      });
    }
    if (error.message === 'INVALID_CODE') {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_CODE', message: AUTH_REFUSALS.codeInvalid },
      });
    }
    if (error.message === 'ACCOUNT_DEACTIVATED') {
      return res.status(403).json({
        success: false,
        error: { code: 'ACCOUNT_DEACTIVATED', message: AUTH_REFUSALS.accountDeactivated },
      });
    }
    if (error.message === 'USER_NOT_FOUND') {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: AUTH_REFUSALS.accountNotFound },
      });
    }
    next(error);
  }
}

/**
 * Request a password reset link
 *
 * POST /api/v1/auth/forgot-password
 *
 * Public endpoint. Issues a single-use reset token and emails it as a deep
 * link to the web reset page.
 *
 * ENUMERATION-SAFE: always responds 200 with the same generic message —
 * whether the email exists, the user is throttled, or the send failed.
 * Internal failures are logged, never surfaced. This is deliberate; do not
 * add distinguishing status codes here (register's 409 EMAIL_EXISTS already
 * leaks existence — this endpoint must not widen that surface).
 *
 * Body:
 *  - email: address to send the reset link to
 *
 * Response:
 *  - 200 OK: generic acknowledgement (always)
 */
export async function forgotPassword(req, res) {
  const { email } = req.body;

  try {
    await authService.createPasswordResetToken(email);
  } catch (error) {
    // Swallow by design — response must be indistinguishable
    logger.error('Password reset request failed internally', {
      error: error.message,
    });
  }

  return res.status(200).json({
    success: true,
    data: {
      message: AUTH_REFUSALS.passwordResetSent,
    },
  });
}

/**
 * Reset password with a token from the emailed link
 *
 * POST /api/v1/auth/reset-password
 *
 * Public endpoint. Validates the token, sets the new password, and ends every
 * session of the user: refresh tokens revoked, access tokens issued before the
 * reset refused (force re-login on every device).
 *
 * Body:
 *  - token: raw token from the emailed link
 *  - password: new password (register complexity rules)
 *
 * Response:
 *  - 200 OK: password changed
 *  - 410 INVALID_OR_EXPIRED_TOKEN: token unknown, expired, or already used
 *  - 404 USER_NOT_FOUND: account deleted/deactivated after token was issued
 */
export async function resetPassword(req, res, next) {
  try {
    const { token, password } = req.body;

    await authService.consumePasswordResetToken(token, password);

    return res.status(200).json({
      success: true,
      data: {
        message: AUTH_REFUSALS.passwordResetDone,
      },
    });
  } catch (error) {
    if (error.message === 'INVALID_OR_EXPIRED_TOKEN') {
      return res.status(410).json({
        success: false,
        error: { code: 'INVALID_OR_EXPIRED_TOKEN', message: AUTH_REFUSALS.resetLinkInvalid },
      });
    }
    if (error.message === 'USER_NOT_FOUND') {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: AUTH_REFUSALS.accountNotFound },
      });
    }
    next(error);
  }
}

