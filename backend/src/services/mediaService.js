/**
 * Media Service
 * 
 * This service implements all business logic for the establishment media system.
 * It orchestrates media uploads through Cloudinary, enforces subscription-based
 * upload limits, manages primary photo logic, and coordinates media CRUD operations.
 * 
 * Architecture note: Services contain the "what" and "why" of application behavior.
 * They understand domain concepts and business rules but are independent of HTTP
 * concerns. Controllers call services, services call models and external services
 * (like Cloudinary).
 */

import * as MediaModel from '../models/mediaModel.js';
import * as EstablishmentModel from '../models/establishmentModel.js';
import * as CloudinaryUtil from '../config/cloudinary.js';
import pool from '../config/database.js';
import { AppError } from '../middleware/errorHandler.js';
import { MEDIA_REFUSALS, UPLOAD_REFUSALS } from '../constants/partnerSectionRefusals.js';
import { ESTABLISHMENT_REFUSALS } from '../constants/establishmentRefusals.js';
import { VENUE_PHOTO_TYPES, storedMediaType } from '../constants/mediaKinds.js';
import { enqueueWithinDailyAllowance } from './ocrAllowance.js';
import { sendWithinDailyAllowance } from './uploadAllowance.js';
import { discardUnrecordedUpload } from './unrecordedUpload.js';
import { refuseChangeOfDisputedCard, refuseChangeOfDisputedCardById } from './ownershipDispute.js';
import logger from '../utils/logger.js';

/**
 * Photo upload limits, unified across all subscription tiers (Phase C Slice 1).
 *
 * Two kinds of a card's photos (constants/mediaKinds.js, PR 2 of the thread
 * «Фото людей»): 'menu' photos against the menu limit, the photos of the venue
 * — interior, and the facade and dishes rows written before migration 042 —
 * together against the interior limit. Enforced at the service layer before
 * Cloudinary upload, and at establishment create/update media materialization
 * paths.
 *
 * The menu's limit was 30 until V5 (December 2026; the Coordinator, 22.11.2026:
 * 20 everywhere, as the app's form has it).
 */
export const MEDIA_LIMITS = { interior: 30, menu: 20 };

/**
 * Media type values a client may send. 'exterior' and 'dishes' are stored as a
 * photo of the venue ('interior', constants/mediaKinds.js): no client sends
 * them, and an old build that would must not meet a refusal.
 */
const VALID_MEDIA_TYPES = ['interior', 'exterior', 'menu', 'dishes'];

/**
 * Maximum PDF menu files per establishment (1 primary + 1 supplementary,
 * e.g. main menu + wine list). Enforced before Cloudinary upload, and on the
 * card's create and save (establishmentService).
 */
export const MAX_PDFS_PER_ESTABLISHMENT = 2;

/**
 * The file this request uploaded, after its row was not written: deleted when
 * nothing was written for certain — the read of the next position failed, or
 * the database refused the row — and kept when the row may hold it
 * (services/unrecordedUpload.js). The card's folder is where uploadImage and
 * uploadPdf filed it. Once the row is written it names the file, and a later
 * failure (the primary flag) leaves both.
 *
 * @param {string} publicId - What the upload returned
 * @param {string} establishmentId - The card whose folder holds the file
 * @param {Error|null} writeError - What the row's write threw; null when it was never sent
 */
const discardUnrecordedMedia = (publicId, establishmentId, writeError) => discardUnrecordedUpload(
  publicId,
  [CloudinaryUtil.ownedFolders.establishment(establishmentId)],
  writeError,
);

/**
 * Upload a new media file for an establishment
 * 
 * This is the core operation that orchestrates the complete media upload workflow:
 * 1. Verify establishment ownership
 * 2. Check subscription tier limits
 * 3. Validate file type and size
 * 4. Upload to Cloudinary
 * 5. Generate three resolution URLs
 * 6. Create database record
 * 7. Handle primary photo logic if needed
 *
 * A database failure between 4 and 6 deletes the uploaded file, unless the
 * row may have been written (discardUnrecordedMedia); the error goes on as
 * before.
 *
 * Business rules enforced:
 * - Partner must own the establishment
 * - Upload count must not exceed tier limits
 * - File must be valid image type and size
 * - If is_primary=true, clear other primary flags
 * - Automatically set position for proper ordering
 * 
 * @param {string} partnerId - UUID of the authenticated partner
 * @param {string} establishmentId - UUID of the establishment
 * @param {Object} file - Uploaded file object (from multer or similar)
 * @param {Object} metadata - Media metadata
 * @param {string} metadata.type - Media type ('interior', 'exterior', 'menu', 'dishes')
 * @param {string} metadata.caption - Optional caption
 * @param {boolean} metadata.is_primary - Whether to set as primary photo
 * @returns {Promise<Object>} Created media record with all URLs
 * @throws {AppError} If validation fails or business rules violated; 429
 *   RATE_LIMIT_EXCEEDED (DailyUploadLimitError) once the account's daily upload
 *   allowance is spent (services/uploadAllowance.js)
 */
export const uploadMedia = async (partnerId, establishmentId, file, metadata) => {
  const { type: sentType, caption, is_primary = false } = metadata;
  // A facade or a dish photo is a photo of the venue (PR 2 of the thread «Фото
  // людей»): the folder, the row and the limit all take the stored kind.
  const type = storedMediaType(sentType);

  try {
    // Validate media type (the route's validator refuses it first, with the
    // same text)
    if (!VALID_MEDIA_TYPES.includes(sentType)) {
      throw new AppError(
        MEDIA_REFUSALS.uploadFormInvalid,
        422,
        'INVALID_MEDIA_TYPE',
      );
    }

    // Verify establishment ownership
    const isOwner = await EstablishmentModel.checkOwnership(establishmentId, partnerId);
    if (!isOwner) {
      // One text for a card that is gone and a stranger's — the card's own
      // refusal (establishmentRefusals.js notOwner); the code stays.
      throw new AppError(
        ESTABLISHMENT_REFUSALS.notOwner,
        404,
        'ESTABLISHMENT_NOT_FOUND',
      );
    }

    // Fetch establishment to check subscription tier
    const establishment = await EstablishmentModel.findEstablishmentById(establishmentId, true);
    if (!establishment) {
      throw new AppError(
        ESTABLISHMENT_REFUSALS.notFound,
        404,
        'ESTABLISHMENT_NOT_FOUND',
      );
    }
    // A card parked by an account takeover takes no new file until the
    // moderator decides whom it belongs to — before anything reaches the cloud.
    refuseChangeOfDisputedCard(establishment);

    // Branch: PDF uploads (menu only) vs image uploads
    const isPdfUpload = file.mimetype === 'application/pdf';

    if (isPdfUpload) {
      // PDF upload path — only allowed for type='menu'
      if (type !== 'menu') {
        throw new AppError(
          UPLOAD_REFUSALS.pdfOnlyInMenu,
          422,
          'PDF_TYPE_MISMATCH',
        );
      }

      // Mimetype is client-supplied: a PDF-compatible .ai arrives as
      // application/pdf, so the extension is the discriminating check.
      if (!CloudinaryUtil.hasValidPdfExtension(file.originalname)) {
        throw new AppError(
          UPLOAD_REFUSALS.invalidFileType,
          422,
          'INVALID_FILE_TYPE',
        );
      }

      if (!CloudinaryUtil.isValidPdfSize(file.size)) {
        throw new AppError(
          UPLOAD_REFUSALS.pdfTooLarge,
          422,
          'FILE_TOO_LARGE',
        );
      }

      const pdfCount = await MediaModel.countPdfMedia(establishmentId);
      if (pdfCount >= MAX_PDFS_PER_ESTABLISHMENT) {
        throw new AppError(
          ESTABLISHMENT_REFUSALS.pdfLimit(MAX_PDFS_PER_ESTABLISHMENT),
          403,
          'PDF_LIMIT_EXCEEDED',
        );
      }

      // The cloud would refuse it after the transfer (config/cloudinary.js
      // CLOUD_MAX_FILE_MB): refused here, with the reason and a way out —
      // after the PDF count, so a partner with two PDFs is not first told to
      // shrink a file the card cannot take anyway.
      if (!CloudinaryUtil.fitsCloudFileLimit(file.size)) {
        throw new AppError(
          UPLOAD_REFUSALS.pdfOverCloudLimit(CloudinaryUtil.CLOUD_MAX_FILE_MB),
          422,
          'FILE_TOO_LARGE',
        );
      }

      // The account's daily upload allowance, shared with every uploader
      // (services/uploadAllowance.js): a spent one is a 429 AppError.
      const pdfUploadResult = await sendWithinDailyAllowance(
        { userId: partnerId, bytes: file.size, message: UPLOAD_REFUSALS.dailyLimit },
        () => CloudinaryUtil.uploadPdf(file.path, establishmentId),
      );

      let pdfRecord;
      let rowSent = false;
      try {
        const position = await MediaModel.getNextPosition(establishmentId, 'menu');

        rowSent = true;
        pdfRecord = await MediaModel.createMedia({
          establishment_id: establishmentId,
          type: 'menu',
          file_type: 'pdf',
          url: pdfUploadResult.secure_url,
          thumbnail_url: CloudinaryUtil.generatePdfThumbnailUrl(pdfUploadResult.public_id),
          preview_url: CloudinaryUtil.generatePdfPreviewUrl(pdfUploadResult.public_id),
          caption,
          position,
          is_primary: false, // PDFs never serve as establishment's primary photo
        });
      } catch (error) {
        await discardUnrecordedMedia(pdfUploadResult.public_id, establishmentId, rowSent ? error : null);
        throw error;
      }

      logger.info('PDF menu uploaded successfully', {
        mediaId: pdfRecord.id,
        establishmentId,
        partnerId,
        cloudinaryPublicId: pdfUploadResult.public_id,
        pages: pdfUploadResult.pages,
        bytes: pdfUploadResult.bytes,
      });

      // OCR job enqueue before the answer, within the partner's daily recognition
      // allowance (services/ocrAllowance.js); an active job of the same media
      // is returned, not doubled. A failed enqueue is logged: the file is already
      // saved, and an unhandled rejection would stop the server.
      await enqueueWithinDailyAllowance({ userId: partnerId, establishmentId, mediaId: pdfRecord.id })
        .catch((err) => logger.error('Failed to enqueue OCR job after PDF upload', {
          error: err.message,
          mediaId: pdfRecord.id,
          establishmentId,
        }));

      return pdfRecord;
    }

    // Image upload path (unchanged)
    const mediaCounts = await MediaModel.getMediaCountByType(establishmentId);

    // Which limit: the menu's, or the venue's — the room, the facade and the
    // dishes together (constants/mediaKinds.js).
    const limitType = type === 'menu' ? 'menu' : 'interior';
    const currentCount = limitType === 'menu'
      ? (mediaCounts.menu || 0)
      : VENUE_PHOTO_TYPES.reduce((n, t) => n + (mediaCounts[t] || 0), 0);
    const limit = MEDIA_LIMITS[limitType];

    if (limitType === 'interior' && currentCount > limit) {
      // Over the limit — a card that had the facade and the dishes apart
      // before migration 042: nothing is deleted, the text says how many there
      // are. It speaks of the venue's photos; a menu over the limit (filled
      // while it was 30) gets the limit's own text below.
      throw new AppError(ESTABLISHMENT_REFUSALS.photoOverLimit(currentCount, limit), 403, 'MEDIA_LIMIT_EXCEEDED');
    }
    if (currentCount >= limit) {
      throw new AppError(ESTABLISHMENT_REFUSALS.photoLimit(type, limit), 403, 'MEDIA_LIMIT_EXCEEDED');
    }

    // Validate file type — mimetype AND extension (mimetype alone is
    // client-supplied and spoofable, see cloudinary.js extension helpers)
    if (
      !CloudinaryUtil.isValidImageType(file.mimetype) ||
      !CloudinaryUtil.hasValidImageExtension(file.originalname)
    ) {
      throw new AppError(
        UPLOAD_REFUSALS.invalidFileType,
        422,
        'INVALID_FILE_TYPE',
      );
    }

    // Validate file size
    if (!CloudinaryUtil.isValidImageSize(file.size)) {
      throw new AppError(
        UPLOAD_REFUSALS.photoTooLarge,
        422,
        'FILE_TOO_LARGE',
      );
    }

    // Upload to Cloudinary, within the account's daily upload allowance
    const uploadResult = await sendWithinDailyAllowance(
      { userId: partnerId, bytes: file.size, message: UPLOAD_REFUSALS.dailyLimit },
      () => CloudinaryUtil.uploadImage(file.path, establishmentId, type),
    );

    // Generate URLs for all three resolutions
    const urls = CloudinaryUtil.generateAllResolutions(uploadResult.public_id);

    let mediaRecord;
    let rowSent = false;
    try {
      // Get next position for proper ordering
      const position = await MediaModel.getNextPosition(establishmentId, type);

      // Create media record in database
      rowSent = true;
      mediaRecord = await MediaModel.createMedia({
        establishment_id: establishmentId,
        type,
        file_type: 'image',
        url: urls.url,
        thumbnail_url: urls.thumbnail_url,
        preview_url: urls.preview_url,
        caption,
        position,
        is_primary,
      });
    } catch (error) {
      await discardUnrecordedMedia(uploadResult.public_id, establishmentId, rowSent ? error : null);
      throw error;
    }

    // If this is marked as primary, ensure other photos are not primary
    if (is_primary) {
      await MediaModel.setPrimaryPhoto(establishmentId, mediaRecord.id);
    }

    // Menu photos feed the same OCR pipeline as PDF menus (vision_image
    // strategy), within the partner's daily recognition allowance. Before the
    // answer, a failure logged; an active job of the same media is returned,
    // not doubled.
    if (type === 'menu') {
      await enqueueWithinDailyAllowance({ userId: partnerId, establishmentId, mediaId: mediaRecord.id })
        .catch((err) => logger.error('Failed to enqueue OCR job after menu photo upload', {
          error: err.message,
          mediaId: mediaRecord.id,
          establishmentId,
        }));
    }

    logger.info('Media uploaded successfully', {
      mediaId: mediaRecord.id,
      establishmentId,
      partnerId,
      type,
      isPrimary: is_primary,
      cloudinaryPublicId: uploadResult.public_id,
    });

    return mediaRecord;
  } catch (error) {
    // Re-throw if it's already an AppError
    if (error instanceof AppError) {
      throw error;
    }

    // Log unexpected errors
    logger.error('Unexpected error uploading media', {
      error: error.message,
      stack: error.stack,
      establishmentId,
      partnerId,
    });

    throw new AppError(
      'Failed to upload media',
      500,
      'MEDIA_UPLOAD_FAILED',
    );
  }
};

/**
 * Get all media for an establishment
 * 
 * Verifies ownership before returning media list. Supports filtering by type.
 * 
 * @param {string} partnerId - UUID of the authenticated partner
 * @param {string} establishmentId - UUID of the establishment
 * @param {Object} filters - Optional filters
 * @param {string} filters.type - Optional media type filter
 * @returns {Promise<Array>} Array of media objects
 * @throws {AppError} If establishment not found or access denied
 */
export const getMediaList = async (partnerId, establishmentId, filters = {}) => {
  try {
    // Verify ownership
    const isOwner = await EstablishmentModel.checkOwnership(establishmentId, partnerId);
    if (!isOwner) {
      throw new AppError(
        ESTABLISHMENT_REFUSALS.notOwner,
        404,
        'ESTABLISHMENT_NOT_FOUND',
      );
    }

    // Fetch media
    const media = await MediaModel.getEstablishmentMedia(establishmentId, filters);

    logger.debug('Media list fetched', {
      establishmentId,
      partnerId,
      count: media.length,
      type: filters.type || 'all',
    });

    return media;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    logger.error('Error fetching media list', {
      error: error.message,
      establishmentId,
      partnerId,
    });

    throw new AppError(
      'Failed to fetch media',
      500,
      'MEDIA_FETCH_FAILED',
    );
  }
};

/**
 * Update media details
 * 
 * Allows partners to update caption, position (for reordering), or is_primary flag.
 * The image URLs cannot be changed - to change an image, delete and re-upload.
 * 
 * Business rules:
 * - Partner must own the establishment
 * - Media must belong to the establishment
 * - If is_primary changes to true, clear other primary flags
 * 
 * @param {string} partnerId - UUID of the authenticated partner
 * @param {string} establishmentId - UUID of the establishment
 * @param {string} mediaId - UUID of the media to update
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>} Updated media record
 * @throws {AppError} If validation fails or unauthorized
 */
export const updateMediaDetails = async (partnerId, establishmentId, mediaId, updates) => {
  try {
    // Verify establishment ownership
    const isOwner = await EstablishmentModel.checkOwnership(establishmentId, partnerId);
    if (!isOwner) {
      throw new AppError(
        ESTABLISHMENT_REFUSALS.notOwner,
        404,
        'ESTABLISHMENT_NOT_FOUND',
      );
    }
    // A new cover, caption or order of a card parked by an account takeover:
    // not until the moderator decides whom it belongs to.
    await refuseChangeOfDisputedCardById(establishmentId);

    // Fetch media to verify it belongs to this establishment
    const media = await MediaModel.findMediaById(mediaId);
    if (!media || media.establishment_id !== establishmentId) {
      throw new AppError(
        MEDIA_REFUSALS.mediaNotFound,
        404,
        'MEDIA_NOT_FOUND',
      );
    }

    // Update media
    const updatedMedia = await MediaModel.updateMedia(mediaId, updates);

    // If is_primary was set to true, ensure no other photos are primary
    if (updates.is_primary === true) {
      await MediaModel.setPrimaryPhoto(establishmentId, mediaId);
    }

    logger.info('Media updated successfully', {
      mediaId,
      establishmentId,
      partnerId,
      updatedFields: Object.keys(updates),
    });

    return updatedMedia;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    logger.error('Error updating media', {
      error: error.message,
      mediaId,
      establishmentId,
      partnerId,
    });

    throw new AppError(
      'Failed to update media',
      500,
      'MEDIA_UPDATE_FAILED',
    );
  }
};

/**
 * Whether deleting a media row of `establishmentId` may also destroy the cloud
 * file it names (critics' pack 1, point 0 — Claude-2A A-1 / Codex-2A IL-5,
 * 08.10.2026).
 *
 * A file belongs to the cards that show it, not to the folder of whoever
 * uploaded it. The wizard files uploads under the partner's own folder
 * (establishments/temp/{userId}/), and a transfer of the card by an admin
 * moves only the owner column — the files stay in the previous owner's folder.
 * Two consequences the folder rule alone got wrong:
 *
 * - the previous owner, still a partner, could attach the same link to a card
 *   of their own (it is in their folder) and delete it there — destroying the
 *   file under the transferred card;
 * - the new owner could not destroy those files at all (not their folder).
 *
 * Decision, in order:
 * 1. Folders this card holds: its own folder, the caller's uploads and — for a
 *    card that has been transferred (claimed_at set by the admin's claim) — the
 *    uploads folder the file actually sits in. A card never transferred gains
 *    nothing: a foreign uploads link in it is not a transfer.
 * 2. The file is destroyed only if nothing else names it now: no media row of
 *    any card, no catalog cover (this card's own cover counts too, unless the
 *    row IS the cover — deleteMedia resets it then), no promotion image.
 *    Candidates come from a substring match and are confirmed by parsing each
 *    link.
 *
 * Accepted remainder: the card keeps no history of owners, so for a
 * transferred card the uploads folder is whichever the file sits in. A row
 * with a stranger's uploads link that entered a card before the input gate
 * of 06.10.2026 would, after a transfer, let the owner destroy that file if
 * nothing in the database names it. The gate admits no such link today.
 *
 * @returns {Promise<{destroy: boolean, folders?: string[], reason?: string, references?: number}>}
 */
const cloudDestroyDecision = async (publicId, { partnerId, establishmentId, mediaId, isCover }) => {
  const folders = [
    CloudinaryUtil.ownedFolders.establishment(establishmentId),
    CloudinaryUtil.ownedFolders.partnerUploads(partnerId),
  ];
  const holder = CloudinaryUtil.assetHolder(publicId);
  if (
    holder
    && holder.kind === 'partnerUploads'
    && holder.id !== partnerId
    && await EstablishmentModel.hasBeenClaimed(establishmentId)
  ) {
    folders.push(CloudinaryUtil.ownedFolders.partnerUploads(holder.id));
  }

  if (!CloudinaryUtil.isOwnedAsset(publicId, folders)) {
    // deleteImage would refuse too; decide here so the log says why once.
    return { destroy: false, reason: 'outside_card_folders' };
  }

  const candidates = await MediaModel.findOtherAssetReferences(publicId, {
    mediaId,
    coverOfEstablishmentId: isCover ? establishmentId : null,
  });
  // Confirmed by the asset the link names, whatever its scheme or host: a
  // link written before the input gate may spell our cloud differently and
  // still show the file (lens review, 08.10.2026). Widening keeps files; it
  // never destroys one.
  const references = candidates.filter((candidate) =>
    candidate.urls.some((url) => CloudinaryUtil.extractPublicIdFromUrl(url) === publicId));
  if (references.length > 0) {
    return { destroy: false, reason: 'still_referenced', references: references.length };
  }

  return { destroy: true, folders };
};

/**
 * Delete media
 *
 * This operation:
 * 1. Verifies ownership
 * 2. Deletes image from Cloudinary
 * 3. Deletes database record
 * 4. If deleted photo was primary, sets another photo as primary
 * 
 * Business rules:
 * - Partner must own the establishment
 * - Media must belong to the establishment
 * - Cloudinary deletion errors are logged but don't block database deletion
 * 
 * @param {string} partnerId - UUID of the authenticated partner
 * @param {string} establishmentId - UUID of the establishment
 * @param {string} mediaId - UUID of the media to delete
 * @returns {Promise<Object>} Deletion confirmation
 * @throws {AppError} If validation fails or unauthorized
 */
export const deleteMedia = async (partnerId, establishmentId, mediaId) => {
  try {
    // Verify establishment ownership
    const isOwner = await EstablishmentModel.checkOwnership(establishmentId, partnerId);
    if (!isOwner) {
      throw new AppError(
        ESTABLISHMENT_REFUSALS.notOwner,
        404,
        'ESTABLISHMENT_NOT_FOUND',
      );
    }
    // A card parked by an account takeover keeps its files until the moderator
    // decides whom it belongs to.
    await refuseChangeOfDisputedCardById(establishmentId);

    // Fetch media to verify it belongs to this establishment and get URLs
    const media = await MediaModel.findMediaById(mediaId);
    if (!media || media.establishment_id !== establishmentId) {
      throw new AppError(
        MEDIA_REFUSALS.mediaNotFound,
        404,
        'MEDIA_NOT_FOUND',
      );
    }

    // The row's URL names the asset, and a partner can store any URL in a card's
    // media (review 02.10.2026, N1): only an asset on our cloud inside a folder
    // this card holds is destroyed — deleteImage refuses the rest, and the row
    // is removed either way. Which folders the card holds, and whether the file
    // is still shown elsewhere, is decided in cloudDestroyDecision.
    const publicId = CloudinaryUtil.ownCloudPublicId(media.url);

    // Decide, then delete from Cloudinary (a cloud error is logged, not
    // raised; a database error in the decision fails the request as any
    // other database error here does).
    if (publicId) {
      const decision = await cloudDestroyDecision(publicId, {
        partnerId,
        establishmentId,
        mediaId,
        isCover: media.is_primary === true,
      });
      if (decision.destroy) {
        try {
          await CloudinaryUtil.deleteImage(publicId, decision.folders);
        } catch (cloudinaryError) {
          // Log error but don't fail the operation
          // The database record should still be deleted even if Cloudinary fails
          logger.error('Failed to delete image from Cloudinary', {
            error: cloudinaryError.message,
            publicId,
            mediaId,
            establishmentId,
          });
        }
      } else {
        logger.info('Media row removed, cloud file kept', {
          reason: decision.reason,
          references: decision.references ?? 0,
          mediaId,
          establishmentId,
        });
      }
    } else {
      logger.warn('Media URL is not an asset on our cloud, skipping Cloudinary deletion', {
        mediaId,
      });
    }

    // Delete from database
    const deletedMedia = await MediaModel.deleteMedia(mediaId);

    if (!deletedMedia) {
      throw new AppError(
        MEDIA_REFUSALS.mediaNotFound,
        404,
        'MEDIA_NOT_FOUND',
      );
    }

    // If deleted photo was primary, set another photo as primary (lowest position number)
    if (media.is_primary) {
      const remainingMedia = await MediaModel.getEstablishmentMedia(establishmentId);

      if (remainingMedia.length > 0) {
        // Set the first media (lowest position) as primary — also syncs primary_image_url
        await MediaModel.setPrimaryPhoto(establishmentId, remainingMedia[0].id);

        logger.info('New primary photo set after deletion', {
          establishmentId,
          newPrimaryMediaId: remainingMedia[0].id,
        });
      } else {
        // No remaining photos — clear primary_image_url
        await pool.query(
          'UPDATE establishments SET primary_image_url = NULL WHERE id = $1',
          [establishmentId],
        );

        logger.info('primary_image_url cleared — no remaining media', {
          establishmentId,
        });
      }
    }

    logger.info('Media deleted successfully', {
      mediaId,
      establishmentId,
      partnerId,
      wasPrimary: media.is_primary,
    });

    return {
      success: true,
      message: 'Media deleted successfully',
    };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    logger.error('Error deleting media', {
      error: error.message,
      mediaId,
      establishmentId,
      partnerId,
    });

    throw new AppError(
      'Failed to delete media',
      500,
      'MEDIA_DELETE_FAILED',
    );
  }
};

