/**
 * Establishment Routes
 * 
 * This module defines all establishment-related API endpoints for partners,
 * composing controllers, validation middleware, and authentication middleware
 * into complete request handling pipelines.
 * 
 * Architecture note: Routes are declarative specifications of how requests flow
 * through middleware chains. They should be readable as documentation of the API
 * surface without containing any logic themselves.
 * 
 * All endpoints in this file are partner-only and require authentication.
 * The base path is /api/v1/partner/establishments when mounted in v1/index.js
 */

import express from 'express';
import * as EstablishmentController from '../../controllers/establishmentController.js';
import * as EstablishmentValidation from '../../validators/establishmentValidation.js';
import * as partnerMenuItemController from '../../controllers/partnerMenuItemController.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { AppError, validate } from '../../middleware/errorHandler.js';
import { createRateLimiter } from '../../middleware/rateLimiter.js';
import { ESTABLISHMENT_REFUSALS } from '../../constants/establishmentRefusals.js';
import { isCanonicalUuid } from '../../utils/canonicalUuid.js';
import mediaRoutes from './mediaRoutes.js';

/**
 * The card id as the database writes it (utils/canonicalUuid.js) on every
 * /:id… route here, after the role check and before anything else (from
 * 20.10.2026). Postgres reads an id in capitals or in braces as the same card,
 * but saving the card builds the card's own file folder from the id as the
 * request wrote it (services/establishmentService.js, ownedFolders) and
 * refused the card's own files (422 MEDIA_URL_NOT_OWNED); the other routes
 * did not check the id at all, and a non-UUID came back as the database's
 * English 400. Each route refuses such an id as it refuses a card that is gone
 * or not the caller's — the same status and code, the card's text (the menu's
 * service answers a foreign card with that text too, from 23.11.2026; in
 * English before — the app shows its own phrase there, the site translated
 * by code). The card's media (mediaRoutes.js) has the same check of its own.
 */
const canonicalCardId = (message, status, code) => (req, res, next) => (
  isCanonicalUuid(req.params.id) ? next() : next(new AppError(message, status, code))
);
// Opening the card: its service answers a foreign card 404 «не найдено».
const cardIdOpen = canonicalCardId(ESTABLISHMENT_REFUSALS.notFound, 404, 'ESTABLISHMENT_NOT_FOUND');
// Save, submit, pause, resume, delete: 403 FORBIDDEN with «нет доступа».
const cardIdAction = canonicalCardId(ESTABLISHMENT_REFUSALS.notOwner, 403, 'FORBIDDEN');
// The menu and its re-recognition: 404 ESTABLISHMENT_NOT_FOUND, as the media's.
const cardIdMenu = canonicalCardId(ESTABLISHMENT_REFUSALS.notOwner, 404, 'ESTABLISHMENT_NOT_FOUND');

// 5 OCR retries per partner per day — protects OpenRouter quota against abuse.
const ocrRestartLimiter = createRateLimiter({
  limit: 5,
  windowSeconds: 86400,
  keyPrefix: 'ocr_restart',
});

const router = express.Router();

/**
 * Apply authentication to all routes in this router
 *
 * All establishment management endpoints require valid JWT token.
 * Role requirements vary by endpoint:
 * - POST / (create): 'user' or 'partner' (user auto-upgrades to partner on first creation)
 * - All other endpoints: 'partner' role required
 */
router.use(authenticate);

/**
 * Get all establishments for the authenticated partner
 * 
 * GET /api/v1/partner/establishments
 * 
 * Query parameters (all optional):
 * - status: Filter by status ('draft', 'pending', 'active', 'suspended')
 * - page: Page number (default: 1)
 * - limit: Items per page (default: 20, max: 50)
 * 
 * Flow: Authentication → Authorization → Validation → Controller → Service → Model
 * 
 * Returns: Array of establishments with pagination metadata
 * 
 * Protected: Yes (partner role required)
 */
router.get(
  '/',
  authorize(['partner']),
  EstablishmentValidation.validateList,
  validate,
  EstablishmentController.listPartnerEstablishments,
);

/**
 * Create a new establishment
 *
 * POST /api/v1/partner/establishments
 *
 * Creates a new establishment in 'draft' status, allowing partners to build
 * their listing incrementally before submission.
 *
 * Request body: Complete establishment data (see validation for schema)
 *
 * Flow: Authentication → Validation → Controller → Service → Role Upgrade → Model
 *
 * Returns: Created establishment with 201 status
 *
 * Protected: Yes (user or partner role - user auto-upgrades to partner on first creation)
 * Rate Limited: Yes (100 requests/minute per user)
 *
 * Note: Regular users creating their first establishment are upgraded to the
 * 'partner' role before the card is written; if the role cannot be changed,
 * the request is refused and no card is created (establishmentService).
 */
router.post(
  '/',
  authorize(['user', 'partner']),
  EstablishmentValidation.validateCreate,
  validate,
  EstablishmentController.createEstablishment,
);

/**
 * Get a specific establishment by ID
 * 
 * GET /api/v1/partner/establishments/:id
 * 
 * Returns complete establishment details for the partner's editing interface.
 * The service layer verifies ownership before returning data.
 * 
 * Path parameters:
 * - id: UUID of the establishment
 * 
 * Flow: Authentication → Authorization → Validation → Controller → Service → Ownership Check
 * 
 * Returns: Complete establishment object
 * 
 * Protected: Yes (partner role required, ownership verified)
 */
router.get(
  '/:id',
  authorize(['partner']),
  cardIdOpen,
  EstablishmentValidation.validateGetDetails,
  validate,
  EstablishmentController.getEstablishmentDetails,
);

/**
 * Update an existing establishment
 * 
 * PUT /api/v1/partner/establishments/:id
 * 
 * Allows partners to modify their establishment details. The service layer
 * enforces business rules about which fields can be updated.
 *
 * Path parameters:
 * - id: UUID of the establishment
 *
 * Request body: Fields to update (all optional). interior_photos and
 * menu_photos are the whole lists of the card's photos and menu files;
 * interior_photos_seen and menu_photos_seen — the files the form knows to be
 * on the server. With the latter a save deletes only a file the form has seen
 * and left out, without them — whatever the list leaves out
 * (establishmentService planPhotoList).
 *
 * Flow: Authentication → Authorization → Validation → Controller → Service → Ownership Check
 *
 * Returns: Updated establishment object, with its photo lists and cover
 *
 * Protected: Yes (partner role required, ownership verified)
 *
 * Note: an edit never changes the card's status (establishmentService
 * updateEstablishment): an active card stays active and the edit reaches the
 * guests at once, without moderation — a card goes to moderation only through
 * POST /:id/submit. A card the partner paused is refused (403
 * ESTABLISHMENT_SUSPENDED), and one parked by an account takeover too
 * (403 OWNERSHIP_DISPUTE); a status sent in the body is ignored.
 */
router.put(
  '/:id',
  authorize(['partner']),
  cardIdAction,
  EstablishmentValidation.validateUpdate,
  validate,
  EstablishmentController.updateEstablishment,
);

/**
 * Submit establishment for moderation
 *
 * POST /api/v1/partner/establishments/:id/submit
 *
 * Changes establishment status to 'pending' after validating that all
 * required content fields are complete.
 *
 * Path parameters:
 * - id: UUID of the establishment
 *
 * Flow: Authentication → Authorization → Validation → Controller → Service → Pre-submission Checks
 *
 * Returns: Updated establishment with 'pending' status
 *
 * Protected: Yes (partner role required, ownership verified)
 *
 * Pre-submission requirements (enforced by service layer):
 * - Establishment must be in 'draft', 'rejected', or 'suspended' status
 * - Required content fields complete: name, city, address, coordinates,
 *   categories, cuisines, working_hours
 *
 * Note: media completeness (photo minimums, primary photo) is NOT enforced
 * server-side — it is a procedural gate applied by clients (E1 checklist)
 * and by moderation.
 */
router.post(
  '/:id/submit',
  authorize(['partner']),
  cardIdAction,
  EstablishmentValidation.validateSubmit,
  validate,
  EstablishmentController.submitForModeration,
);

/**
 * Suspend an establishment (partner action)
 *
 * POST /api/v1/partner/establishments/:id/suspend
 *
 * Changes status from 'active' to 'suspended'. Partner can resume later.
 */
router.post(
  '/:id/suspend',
  authorize(['partner']),
  cardIdAction,
  EstablishmentController.suspendEstablishment,
);

/**
 * Resume an establishment the partner paused (suspended → active, no
 * re-moderation). A moderator's suspension is refused with 403
 * ADMIN_SUSPENDED: the partner edits the card and submits it for moderation.
 *
 * POST /api/v1/partner/establishments/:id/resume
 */
router.post(
  '/:id/resume',
  authorize(['partner']),
  cardIdAction,
  EstablishmentController.resumeEstablishment,
);

/**
 * Delete an establishment permanently
 *
 * DELETE /api/v1/partner/establishments/:id
 */
router.delete(
  '/:id',
  authorize(['partner']),
  cardIdAction,
  EstablishmentController.deleteEstablishment,
);

/**
 * GET /api/v1/partner/establishments/:id/menu-items
 *
 * Return the parsed menu items (Segment B) for this establishment with their
 * sanity_flag values so the partner UI can display status markers. Items
 * hidden by a moderator are not returned (partnerMenuItemService.getMenuItems)
 * and cannot be edited by the partner.
 */
router.get(
  '/:id/menu-items',
  authorize(['partner']),
  cardIdMenu,
  partnerMenuItemController.listMenuItems,
);

/**
 * POST /api/v1/partner/establishments/:id/retry-ocr
 *
 * Re-queue OCR for the menu files of this establishment (PDFs and menu
 * photos) never recognised; recognised ones are left alone
 * (partnerMenuItemService.retryOcr, from 23.11.2026).
 * Rate limited to 5 requests per 24h per partner; a restart that finds nothing
 * to recognise — every file recognised, or no menu file at all — does not
 * count, nor does a server failure (partnerMenuItemController.retryOcr).
 */
router.post(
  '/:id/retry-ocr',
  authorize(['partner']),
  cardIdMenu,
  ocrRestartLimiter,
  partnerMenuItemController.retryOcr,
);

/**
 * Mount media routes (Phase Two integration)
 * 
 * This nests all media management endpoints under the establishment routes,
 * creating the following URL structure:
 * 
 * POST   /partner/establishments/:id/media           - Upload media
 * GET    /partner/establishments/:id/media           - Get all media
 * PUT    /partner/establishments/:id/media/:mediaId  - Update media
 * DELETE /partner/establishments/:id/media/:mediaId  - Delete media
 * 
 * The :id parameter from this router is accessible to media routes through
 * Express's mergeParams: true setting in the media router configuration.
 * 
 * IMPORTANT: This mount must come AFTER the /:id/submit route definition
 * to prevent '/:id/media' from being matched as '/:id/:submit' due to
 * Express's route matching order.
 */
router.use('/:id/media', mediaRoutes);

export default router;

