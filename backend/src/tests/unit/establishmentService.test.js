/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * Unit Tests: establishmentService.js
 *
 * Tests establishment business logic in isolation using mocked model layer.
 * These tests verify:
 * - Establishment creation with validation
 * - Ownership verification
 * - Pagination and filtering
 * - Business rules enforcement
 * - Geographic bounds validation (Belarus-specific)
 */

import { jest } from '@jest/globals';

// Mock dependencies
jest.unstable_mockModule('../../models/establishmentModel.js', () => ({
  createEstablishment: jest.fn(),
  getEstablishmentsByPartner: jest.fn(),
  countPartnerEstablishments: jest.fn(),
  findEstablishmentById: jest.fn(),
  checkOwnership: jest.fn(),
  checkDuplicateName: jest.fn(),
  checkDuplicateSlug: jest.fn(),
  updateEstablishment: jest.fn(),
  deleteEstablishment: jest.fn(),
  submitForModeration: jest.fn(),
  calculateCompletenessScore: jest.fn().mockReturnValue(0),
  updateBaseScore: jest.fn().mockResolvedValue(undefined),
}));

jest.unstable_mockModule('../../utils/logger.js', () => ({
  default: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.unstable_mockModule('../../models/mediaModel.js', () => ({
  getEstablishmentMedia: jest.fn(),
}));

jest.unstable_mockModule('../../models/partnerDocumentsModel.js', () => ({
  findByEstablishmentId: jest.fn(),
}));

jest.unstable_mockModule('../../models/reviewModel.js', () => ({
  getRatingDistribution: jest.fn(),
}));

jest.unstable_mockModule('../../services/authService.js', () => ({
  upgradeUserToPartner: jest.fn().mockResolvedValue({ role: 'partner' }),
}));

// Import after mocking — import all mocked modules to get references
const EstablishmentModel = await import('../../models/establishmentModel.js');
const { upgradeUserToPartner } = await import('../../services/authService.js');
const logger = (await import('../../utils/logger.js')).default;
const MediaModel = await import('../../models/mediaModel.js');
const PartnerDocumentsModel = await import('../../models/partnerDocumentsModel.js');
const ReviewModel = await import('../../models/reviewModel.js');

const {
  createEstablishment,
  getPartnerEstablishments,
  getEstablishmentById,
  updateEstablishment,
  submitEstablishmentForModeration,
  deleteEstablishment,
  validateCityCoordinates,
} = await import('../../services/establishmentService.js');

import { createMockEstablishment } from '../mocks/helpers.js';
import { AppError } from '../../middleware/errorHandler.js';
import { ESTABLISHMENT_REFUSALS } from '../../constants/establishmentRefusals.js';
import { TAKEOVER_SUSPEND_REASON } from '../../utils/moderationNotes.js';

describe('establishmentService', () => {
  let partnerId;
  let mockEstablishment;

  beforeEach(() => {
    jest.clearAllMocks();
    partnerId = 'partner-123';
    mockEstablishment = createMockEstablishment({ partner_id: partnerId });
  });

  describe('createEstablishment', () => {
    const validEstablishmentData = {
      name: 'Test Restaurant',
      description: 'A test restaurant',
      city: 'Минск',
      address: 'Test Street 1',
      latitude: 53.9,
      longitude: 27.5,
      phone: '+375171234567',
      email: 'test@restaurant.com',
      website: 'https://test.com',
      categories: ['Ресторан'],
      cuisines: ['Европейская'],
      price_range: '$$',
      working_hours: {
        monday: '09:00-22:00',
        tuesday: '09:00-22:00',
        wednesday: '09:00-22:00',
        thursday: '09:00-22:00',
        friday: '09:00-23:00',
        saturday: '10:00-23:00',
        sunday: '10:00-22:00',
      },
    };

    test('should create establishment with valid data', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);

      const result = await createEstablishment(partnerId, validEstablishmentData);

      expect(result).toEqual(mockEstablishment);
      expect(EstablishmentModel.checkDuplicateName).toHaveBeenCalledWith(
        partnerId,
        validEstablishmentData.name
      );
      expect(EstablishmentModel.createEstablishment).toHaveBeenCalledWith(
        expect.objectContaining({
          partner_id: partnerId,
          name: validEstablishmentData.name,
          city: validEstablishmentData.city,
        })
      );
      expect(logger.info).toHaveBeenCalledWith(
        'Establishment created successfully',
        expect.objectContaining({ partnerId })
      );
    });

    // The role change comes before the card, and its failure is the request's
    // failure: no card is written for an account that stays «user» (П3).
    test('a failed role change refuses the request before any card is written', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);
      upgradeUserToPartner.mockRejectedValueOnce(new Error('connection terminated'));

      await expect(createEstablishment(partnerId, validEstablishmentData)).rejects.toMatchObject({
        statusCode: 500,
        code: 'ESTABLISHMENT_CREATE_FAILED',
        message: ESTABLISHMENT_REFUSALS.createFailed,
      });
      expect(upgradeUserToPartner).toHaveBeenCalledWith(partnerId);
      expect(EstablishmentModel.createEstablishment).not.toHaveBeenCalled();
    });

    // The owner is the authenticated partner even when the data names another:
    // the service picks the fields it stores, partner_id among them from the session.
    test('a partner_id in the data does not change the owner', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);

      await createEstablishment(partnerId, { ...validEstablishmentData, partner_id: 'someone-else' });

      expect(EstablishmentModel.createEstablishment).toHaveBeenCalledWith(
        expect.objectContaining({ partner_id: partnerId }),
      );
    });

    test('should throw error for invalid city', async () => {
      const invalidData = {
        ...validEstablishmentData,
        city: 'Москва', // Not in Belarus
      };

      await expect(createEstablishment(partnerId, invalidData)).rejects.toThrow(AppError);
      await expect(createEstablishment(partnerId, invalidData)).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CITY',
      });
    });

    test('rejects 31 interior photos with MEDIA_LIMIT_EXCEEDED before any DB write', async () => {
      const data = {
        ...validEstablishmentData,
        interior_photos: Array.from({ length: 31 }, (_, i) => `https://cdn.test/interior-${i}.jpg`),
      };

      await expect(createEstablishment(partnerId, data)).rejects.toMatchObject({
        statusCode: 403,
        code: 'MEDIA_LIMIT_EXCEEDED',
      });
      expect(EstablishmentModel.createEstablishment).not.toHaveBeenCalled();
    });

    test('rejects 21 menu photos with MEDIA_LIMIT_EXCEEDED before any DB write', async () => {
      const data = {
        ...validEstablishmentData,
        menu_photos: Array.from({ length: 21 }, (_, i) => `https://cdn.test/menu-${i}.jpg`),
      };

      await expect(createEstablishment(partnerId, data)).rejects.toMatchObject({
        statusCode: 403,
        code: 'MEDIA_LIMIT_EXCEEDED',
      });
      expect(EstablishmentModel.createEstablishment).not.toHaveBeenCalled();
    });

    test('should accept all valid Belarus cities', async () => {
      // Each city needs coordinates within its CITY_BOUNDS
      const citiesWithCoords = [
        { city: 'Минск', latitude: 53.9, longitude: 27.5 },
        { city: 'Гродно', latitude: 53.68, longitude: 23.83 },
        { city: 'Брест', latitude: 52.1, longitude: 23.7 },
        { city: 'Гомель', latitude: 52.42, longitude: 31.0 },
        { city: 'Витебск', latitude: 55.19, longitude: 30.2 },
        { city: 'Могилев', latitude: 53.91, longitude: 30.35 },
        { city: 'Бобруйск', latitude: 53.15, longitude: 29.25 },
      ];

      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);

      for (const { city, latitude, longitude } of citiesWithCoords) {
        await expect(
          createEstablishment(partnerId, { ...validEstablishmentData, city, latitude, longitude })
        ).resolves.toBeDefined();
      }
    });

    test('should throw error for invalid categories length', async () => {
      // Too few categories
      await expect(
        createEstablishment(partnerId, { ...validEstablishmentData, categories: [] })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CATEGORIES_LENGTH',
      });

      // Too many categories
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          categories: ['Ресторан', 'Кофейня', 'Бар'], // 3 items
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CATEGORIES_LENGTH',
      });
    });

    test('should throw error for invalid category values', async () => {
      const invalidData = {
        ...validEstablishmentData,
        categories: ['Invalid Category'],
      };

      await expect(createEstablishment(partnerId, invalidData)).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CATEGORY_VALUE',
      });
    });

    test('should accept 1-2 valid categories', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);

      // 1 category
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          categories: ['Ресторан'],
        })
      ).resolves.toBeDefined();

      // 2 categories
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          categories: ['Ресторан', 'Бар'],
        })
      ).resolves.toBeDefined();
    });

    test('should throw error for invalid cuisines length', async () => {
      // Too few
      await expect(
        createEstablishment(partnerId, { ...validEstablishmentData, cuisines: [] })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CUISINES_LENGTH',
      });

      // Too many
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          cuisines: ['Народная', 'Европейская', 'Азиатская', 'Итальянская'], // 4 items
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CUISINES_LENGTH',
      });
    });

    test('should throw error for invalid cuisine values', async () => {
      const invalidData = {
        ...validEstablishmentData,
        cuisines: ['Invalid Cuisine'],
      };

      await expect(createEstablishment(partnerId, invalidData)).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_CUISINE_VALUE',
      });
    });

    test('should accept 1-3 valid cuisines', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);

      // 1 cuisine
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          cuisines: ['Народная'],
        })
      ).resolves.toBeDefined();

      // 3 cuisines
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          cuisines: ['Народная', 'Европейская', 'Азиатская'],
        })
      ).resolves.toBeDefined();
    });

    test('should validate latitude within Belarus bounds', async () => {
      // Too low (south of Belarus)
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          latitude: 50.0, // Below 51.0
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_LATITUDE',
      });

      // Too high (north of Belarus)
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          latitude: 57.0, // Above 56.0
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_LATITUDE',
      });
    });

    test('should validate longitude within Belarus bounds', async () => {
      // Too low (west of Belarus)
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          longitude: 22.0, // Below 23.0
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_LONGITUDE',
      });

      // Too high (east of Belarus)
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          longitude: 34.0, // Above 33.0
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'INVALID_LONGITUDE',
      });
    });

    test('should accept valid Belarus coordinates', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.createEstablishment.mockResolvedValue(mockEstablishment);

      // Minsk coordinates
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          latitude: 53.9,
          longitude: 27.5,
        })
      ).resolves.toBeDefined();

      // Brest coordinates (with matching city)
      await expect(
        createEstablishment(partnerId, {
          ...validEstablishmentData,
          city: 'Брест',
          latitude: 52.1,
          longitude: 23.7,
        })
      ).resolves.toBeDefined();
    });

    test('should throw error for duplicate establishment name', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(true);

      await expect(createEstablishment(partnerId, validEstablishmentData)).rejects.toMatchObject({
        statusCode: 409,
        code: 'DUPLICATE_ESTABLISHMENT',
      });

      expect(EstablishmentModel.createEstablishment).not.toHaveBeenCalled();
    });

    test('should handle database unique constraint violation', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);

      const dbError = new Error('Unique violation');
      dbError.code = '23505';
      EstablishmentModel.createEstablishment.mockRejectedValue(dbError);

      await expect(createEstablishment(partnerId, validEstablishmentData)).rejects.toMatchObject({
        statusCode: 409,
        code: 'DUPLICATE_ESTABLISHMENT',
      });
    });

    test('should handle database check constraint violation', async () => {
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);

      const dbError = new Error('Check constraint violation');
      dbError.code = '23514';
      EstablishmentModel.createEstablishment.mockRejectedValue(dbError);

      await expect(createEstablishment(partnerId, validEstablishmentData)).rejects.toMatchObject({
        statusCode: 422,
        code: 'CONSTRAINT_VIOLATION',
      });
    });
  });

  describe('getPartnerEstablishments', () => {
    test('should fetch establishments with default pagination', async () => {
      const mockEstablishments = [
        createMockEstablishment(),
        createMockEstablishment(),
      ];

      EstablishmentModel.getEstablishmentsByPartner.mockResolvedValue(mockEstablishments);
      EstablishmentModel.countPartnerEstablishments.mockResolvedValue(15);

      const result = await getPartnerEstablishments(partnerId);

      // Service normalizes moderation_notes (TEXT→object), so each item gets moderation_notes: null
      const expectedEstablishments = mockEstablishments.map(est => ({
        ...est,
        moderation_notes: est.moderation_notes || null,
      }));
      expect(result.establishments).toEqual(expectedEstablishments);
      expect(result.meta).toEqual({
        total: 15,
        page: 1,
        limit: 20,
        pages: 1,
      });

      expect(EstablishmentModel.getEstablishmentsByPartner).toHaveBeenCalledWith(
        partnerId,
        expect.objectContaining({
          limit: 20,
          offset: 0,
        })
      );
    });

    test('coerces pg NUMERIC strings to numbers on the list wire', async () => {
      // pg returns NUMERIC columns as strings ("4.50"), while web types.ts
      // declares number | null — the list path must coerce like the
      // single-establishment path does (partner-projection parity, OSB).
      const stringNumericRow = createMockEstablishment({
        average_rating: '4.50',
        latitude: '53.90000000',
        longitude: '27.50000000',
      });
      EstablishmentModel.getEstablishmentsByPartner.mockResolvedValue([stringNumericRow]);
      EstablishmentModel.countPartnerEstablishments.mockResolvedValue(1);

      const result = await getPartnerEstablishments(partnerId);

      const [row] = result.establishments;
      expect(row.average_rating).toBe(4.5);
      expect(row.latitude).toBe(53.9);
      expect(row.longitude).toBe(27.5);
    });

    test('keeps null average_rating null on the list wire', async () => {
      const neverRatedRow = createMockEstablishment({ average_rating: null });
      EstablishmentModel.getEstablishmentsByPartner.mockResolvedValue([neverRatedRow]);
      EstablishmentModel.countPartnerEstablishments.mockResolvedValue(1);

      const result = await getPartnerEstablishments(partnerId);

      expect(result.establishments[0].average_rating).toBeNull();
    });

    test('should handle custom pagination parameters', async () => {
      EstablishmentModel.getEstablishmentsByPartner.mockResolvedValue([]);
      EstablishmentModel.countPartnerEstablishments.mockResolvedValue(100);

      const result = await getPartnerEstablishments(partnerId, { page: 3, limit: 10 });

      expect(result.meta).toEqual({
        total: 100,
        page: 3,
        limit: 10,
        pages: 10,
      });

      expect(EstablishmentModel.getEstablishmentsByPartner).toHaveBeenCalledWith(
        partnerId,
        expect.objectContaining({
          limit: 10,
          offset: 20, // (page 3 - 1) * 10
        })
      );
    });

    test('should enforce maximum limit of 50', async () => {
      EstablishmentModel.getEstablishmentsByPartner.mockResolvedValue([]);
      EstablishmentModel.countPartnerEstablishments.mockResolvedValue(100);

      await getPartnerEstablishments(partnerId, { page: 1, limit: 100 });

      expect(EstablishmentModel.getEstablishmentsByPartner).toHaveBeenCalledWith(
        partnerId,
        expect.objectContaining({
          limit: 50, // Capped at 50
        })
      );
    });

    test('should filter by status when provided', async () => {
      EstablishmentModel.getEstablishmentsByPartner.mockResolvedValue([]);
      EstablishmentModel.countPartnerEstablishments.mockResolvedValue(5);

      await getPartnerEstablishments(partnerId, { status: 'active' });

      expect(EstablishmentModel.getEstablishmentsByPartner).toHaveBeenCalledWith(
        partnerId,
        expect.objectContaining({
          status: 'active',
        })
      );

      expect(EstablishmentModel.countPartnerEstablishments).toHaveBeenCalledWith(
        partnerId,
        'active'
      );
    });

    test('should handle database errors gracefully', async () => {
      EstablishmentModel.getEstablishmentsByPartner.mockRejectedValue(
        new Error('Database error')
      );

      await expect(getPartnerEstablishments(partnerId)).rejects.toMatchObject({
        statusCode: 500,
        code: 'ESTABLISHMENTS_FETCH_FAILED',
      });

      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('getEstablishmentById', () => {
    const establishmentId = 'establishment-123';

    beforeEach(() => {
      // Set default return values for enrichment model mocks
      MediaModel.getEstablishmentMedia.mockResolvedValue([]);
      PartnerDocumentsModel.findByEstablishmentId.mockResolvedValue(null);
      ReviewModel.getRatingDistribution.mockResolvedValue([]);
    });

    test('should fetch establishment when partner owns it', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(mockEstablishment);

      const result = await getEstablishmentById(establishmentId, partnerId);

      // Result includes establishment fields plus media/legal enrichment
      expect(result).toMatchObject({
        id: mockEstablishment.id,
        name: mockEstablishment.name,
        partner_id: mockEstablishment.partner_id,
      });
      expect(result).toHaveProperty('primary_photo');
      expect(result).toHaveProperty('interior_photos');
      expect(result).toHaveProperty('menu_photos');
      expect(result).toHaveProperty('rating_distribution');
      expect(EstablishmentModel.checkOwnership).toHaveBeenCalledWith(
        establishmentId,
        partnerId
      );
      expect(EstablishmentModel.findEstablishmentById).toHaveBeenCalledWith(
        establishmentId,
        true
      );
    });

    test('should throw error when partner does not own establishment', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(false);

      await expect(getEstablishmentById(establishmentId, partnerId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'ESTABLISHMENT_NOT_FOUND',
      });

      expect(EstablishmentModel.findEstablishmentById).not.toHaveBeenCalled();
    });

    test('should throw error when establishment not found', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(null);

      await expect(getEstablishmentById(establishmentId, partnerId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'ESTABLISHMENT_NOT_FOUND',
      });
    });

    test('should handle database errors', async () => {
      EstablishmentModel.checkOwnership.mockRejectedValue(new Error('Database error'));

      await expect(getEstablishmentById(establishmentId, partnerId)).rejects.toMatchObject({
        statusCode: 500,
        code: 'ESTABLISHMENT_FETCH_FAILED',
      });

      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('updateEstablishment', () => {
    const establishmentId = 'establishment-123';

    beforeEach(() => {
      // The answer to a save carries the card's photos.
      MediaModel.getEstablishmentMedia.mockResolvedValue([]);
    });

    test('should update establishment when partner owns it', async () => {
      const updates = {
        description: 'Updated description',
        phone: '+375171234568',
      };

      const updatedEstablishment = {
        ...mockEstablishment,
        ...updates,
      };

      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(mockEstablishment);
      EstablishmentModel.updateEstablishment.mockResolvedValue(updatedEstablishment);

      const result = await updateEstablishment(establishmentId, partnerId, updates);

      expect(result).toEqual({
        ...updatedEstablishment,
        interior_photos: [],
        menu_photos: [],
        primary_photo: null,
      });
      expect(EstablishmentModel.checkOwnership).toHaveBeenCalledWith(
        establishmentId,
        partnerId
      );
    });

    test('should throw error when partner does not own establishment', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(false);

      await expect(
        updateEstablishment(establishmentId, partnerId, { description: 'New' })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });

      expect(EstablishmentModel.updateEstablishment).not.toHaveBeenCalled();
    });

    test('should throw when establishment is suspended', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'suspended',
      });

      await expect(
        updateEstablishment(establishmentId, partnerId, { description: 'New' })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'ESTABLISHMENT_SUSPENDED',
      });
    });

    test('should validate categories and cuisines on update', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(mockEstablishment);

      await expect(
        updateEstablishment(establishmentId, partnerId, { categories: [] })
      ).rejects.toMatchObject({
        code: 'INVALID_CATEGORIES_LENGTH',
      });

      await expect(
        updateEstablishment(establishmentId, partnerId, { categories: ['Invalid'] })
      ).rejects.toMatchObject({
        code: 'INVALID_CATEGORY_VALUE',
      });

      await expect(
        updateEstablishment(establishmentId, partnerId, { cuisines: [] })
      ).rejects.toMatchObject({
        code: 'INVALID_CUISINES_LENGTH',
      });

      await expect(
        updateEstablishment(establishmentId, partnerId, { cuisines: ['Invalid'] })
      ).rejects.toMatchObject({
        code: 'INVALID_CUISINE_VALUE',
      });
    });

    test('should NOT reset status to pending when fields change on active establishment', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'active',
      });
      EstablishmentModel.checkDuplicateName.mockResolvedValue(false);
      EstablishmentModel.updateEstablishment.mockResolvedValue({
        ...mockEstablishment,
        status: 'active',
        name: 'New Name',
      });

      const updates = { name: 'New Name', categories: ['Ресторан'], cuisines: ['Европейская'] };

      await updateEstablishment(establishmentId, partnerId, updates);

      expect(EstablishmentModel.updateEstablishment).toHaveBeenCalledWith(
        establishmentId,
        expect.not.objectContaining({ status: 'pending' })
      );
    });

    test('should remove direct status changes when no major fields changed', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(mockEstablishment);
      EstablishmentModel.updateEstablishment.mockResolvedValue(mockEstablishment);

      await updateEstablishment(establishmentId, partnerId, { status: 'active' });

      expect(EstablishmentModel.updateEstablishment).toHaveBeenCalledWith(
        establishmentId,
        expect.not.objectContaining({ status: 'active' })
      );
      expect(logger.warn).toHaveBeenCalled();
    });

    test('should prevent duplicate names during update', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        name: 'Old Name',
      });
      EstablishmentModel.checkDuplicateName.mockResolvedValue(true);

      await expect(
        updateEstablishment(establishmentId, partnerId, { name: 'New Name' })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'DUPLICATE_ESTABLISHMENT',
      });
    });

    test('should map database constraint violation on update', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(mockEstablishment);
      const dbError = new Error('constraint');
      dbError.code = '23514';
      EstablishmentModel.updateEstablishment.mockRejectedValue(dbError);

      await expect(
        updateEstablishment(establishmentId, partnerId, { description: 'New' })
      ).rejects.toMatchObject({
        statusCode: 422,
        code: 'CONSTRAINT_VIOLATION',
      });
    });
  });

  describe('getEstablishmentById formatting', () => {
    beforeEach(() => {
      MediaModel.getEstablishmentMedia.mockResolvedValue([]);
      PartnerDocumentsModel.findByEstablishmentId.mockResolvedValue(null);
      ReviewModel.getRatingDistribution.mockResolvedValue([]);
    });

    test('should parse numeric strings to numbers', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        latitude: '53.9',
        longitude: '27.5',
        average_rating: '4.5',
      });

      const result = await getEstablishmentById('est-1', partnerId);

      expect(result.latitude).toBeCloseTo(53.9);
      expect(result.longitude).toBeCloseTo(27.5);
      expect(result.average_rating).toBeCloseTo(4.5);
    });
  });

  describe('submitEstablishmentForModeration', () => {
    const establishmentId = 'establishment-999';

    test('should reject when user is not owner', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(false);

      await expect(
        submitEstablishmentForModeration(establishmentId, partnerId)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });
    });

    test('should reject when establishment not found', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue(null);

      await expect(
        submitEstablishmentForModeration(establishmentId, partnerId)
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'ESTABLISHMENT_NOT_FOUND',
      });
    });

    // Draft, rejected and suspended may be sent — a suspended card is sent again
    // after the moderator's remark (the old name, «not draft or rejected», left
    // suspended out). Every other status is refused: an active card sent again
    // would leave the catalogue until the moderator answers.
    test.each(['pending', 'active', 'archived'])(
      'should reject submission when status is %s (only draft, rejected or suspended are sent)',
      async (status) => {
        EstablishmentModel.checkOwnership.mockResolvedValue(true);
        EstablishmentModel.findEstablishmentById.mockResolvedValue({
          ...mockEstablishment,
          status,
        });

        await expect(
          submitEstablishmentForModeration(establishmentId, partnerId)
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INVALID_STATUS_FOR_SUBMISSION',
        });
        expect(EstablishmentModel.submitForModeration).not.toHaveBeenCalled();
      },
    );

    // …and the two sent besides a draft: a rejected card after its fixes, a
    // suspended one after the moderator's remark.
    test.each([
      ['rejected', null],
      ['suspended', JSON.stringify({ suspend_reason: 'Жалобы гостей' })],
    ])('should submit a %s card (sent again after fixes)', async (status, moderationNotes) => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status,
        moderation_notes: moderationNotes,
      });
      const submitted = { id: establishmentId, status: 'pending', updated_at: new Date() };
      EstablishmentModel.submitForModeration.mockResolvedValue(submitted);

      await expect(submitEstablishmentForModeration(establishmentId, partnerId)).resolves.toEqual(submitted);
      expect(EstablishmentModel.submitForModeration).toHaveBeenCalledWith(establishmentId);
    });

    // Of the suspensions only the moderator's own goes back through
    // moderation (Coordinator, 01.11.2026, «А+В»): the partner's own pause —
    // no marks — and a card parked by an account takeover — the system's
    // reason — are refused before the write, each with its own code.
    test.each([
      ['the partner\'s own pause (no notes)', null, 400, 'SELF_PAUSED_SUBMISSION', ESTABLISHMENT_REFUSALS.submitFromOwnPause],
      ['the partner\'s own pause (field comments only)', JSON.stringify({ name: 'Уточните' }), 400, 'SELF_PAUSED_SUBMISSION', ESTABLISHMENT_REFUSALS.submitFromOwnPause],
      [
        'an account takeover',
        JSON.stringify({
          suspend_reason: TAKEOVER_SUSPEND_REASON,
          suspended_at: '2026-10-30T09:00:00.000Z',
          suspended_from: 'active',
        }),
        403,
        'OWNERSHIP_DISPUTE',
        ESTABLISHMENT_REFUSALS.submitOwnershipDispute,
      ],
    ])('refuses to send a card suspended by %s', async (_label, moderationNotes, statusCode, code, message) => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'suspended',
        moderation_notes: moderationNotes,
      });

      await expect(
        submitEstablishmentForModeration(establishmentId, partnerId),
      ).rejects.toMatchObject({ statusCode, code, message });
      expect(EstablishmentModel.submitForModeration).not.toHaveBeenCalled();
    });

    // A moderator's reason that merely mentions the owner is still the
    // moderator's suspension: only the system's literal text parks the card.
    test('sends a card the moderator suspended with a reason of their own about the owner', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'suspended',
        moderation_notes: JSON.stringify({ suspend_reason: 'Уточните, кому принадлежит заведение' }),
      });
      EstablishmentModel.submitForModeration.mockResolvedValue({ id: establishmentId, status: 'pending' });

      await expect(submitEstablishmentForModeration(establishmentId, partnerId))
        .resolves.toMatchObject({ status: 'pending' });
    });

    // Each required field on its own: a card missing only that one is not sent,
    // and the refusal names it (the words of establishmentRefusals.js).
    test.each([
      ['name', { name: null }, 'название'],
      ['city', { city: null }, 'город'],
      ['address', { address: null }, 'адрес'],
      ['latitude', { latitude: null }, 'точку на карте'],
      ['longitude', { longitude: null }, 'точку на карте'],
      ['categories', { categories: [] }, 'категорию'],
      ['cuisines', { cuisines: [] }, 'кухню'],
      ['working_hours', { working_hours: null }, 'часы работы'],
    ])('should reject when a required field is missing: %s', async (_field, override, named) => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'draft',
        ...override,
      });

      const refusal = submitEstablishmentForModeration(establishmentId, partnerId);
      await expect(refusal).rejects.toMatchObject({
        statusCode: 400,
        code: 'INCOMPLETE_ESTABLISHMENT',
      });
      await expect(refusal).rejects.toThrow(named);
      expect(EstablishmentModel.submitForModeration).not.toHaveBeenCalled();
    });

    // Without a single working day the card is not sent (Coordinator,
    // 06.11.2026): the model stores {} for «no hours», so a null check never
    // fired, and a week of days off reads «Закрыто» to every guest.
    test.each([
      ['empty object', {}],
      ['a week of days off', { monday: { is_open: false }, sunday: { is_open: false } }],
    ])('should reject working hours without a working day: %s', async (_case, workingHours) => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'draft',
        working_hours: workingHours,
      });

      const refusal = submitEstablishmentForModeration(establishmentId, partnerId);
      await expect(refusal).rejects.toMatchObject({
        statusCode: 400,
        code: 'INCOMPLETE_ESTABLISHMENT',
      });
      await expect(refusal).rejects.toThrow('часы работы');
      expect(EstablishmentModel.submitForModeration).not.toHaveBeenCalled();
    });

    // A working day elsewhere in the week does not excuse the day without
    // times; the refusal names every such day, in week order.
    test('should reject a day marked open without its times and name it', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'draft',
        working_hours: {
          sunday: { is_open: true, open: '', close: '' },
          monday: '10:00-22:00',
          wednesday: { is_open: true, open: '10:00', close: '25:99' },
          friday: { is_open: false },
        },
      });

      const refusal = submitEstablishmentForModeration(establishmentId, partnerId);
      await expect(refusal).rejects.toMatchObject({
        statusCode: 422,
        code: 'WORKING_HOURS_INCOMPLETE',
      });
      await expect(refusal).rejects.toThrow('на среду, воскресенье или отметьте эти дни выходными');
      expect(EstablishmentModel.submitForModeration).not.toHaveBeenCalled();
    });

    // Another field missing comes first: the partner fixes the list, then the day.
    test('names missing fields before a day without times', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'draft',
        name: null,
        working_hours: { monday: { is_open: true, open: '', close: '' } },
      });

      await expect(submitEstablishmentForModeration(establishmentId, partnerId))
        .rejects.toMatchObject({ statusCode: 400, code: 'INCOMPLETE_ESTABLISHMENT' });
    });

    test('a day marked open without times is the only gap: its refusal, not «заполните часы»', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'rejected',
        working_hours: { monday: { is_open: true, open: '', close: '' } },
      });

      const refusal = submitEstablishmentForModeration(establishmentId, partnerId);
      await expect(refusal).rejects.toMatchObject({ statusCode: 422, code: 'WORKING_HOURS_INCOMPLETE' });
      await expect(refusal).rejects.toThrow('на понедельник или отметьте этот день выходным');
    });

    test('should submit draft and return pending status', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValue(true);
      EstablishmentModel.findEstablishmentById.mockResolvedValue({
        ...mockEstablishment,
        status: 'draft',
      });
      const submitted = { id: establishmentId, status: 'pending', updated_at: new Date() };
      EstablishmentModel.submitForModeration.mockResolvedValue(submitted);

      const result = await submitEstablishmentForModeration(establishmentId, partnerId);

      expect(EstablishmentModel.submitForModeration).toHaveBeenCalledWith(establishmentId);
      expect(result).toEqual(submitted);
    });
  });

  // Правило «удалить можно только черновик или отклонённую карточку, которой
  // не было на сайте» живёт в самом DELETE (модель) и проверено на живой базе
  // в integration/partner-establishment-delete.test.js. Здесь — выбор ответа,
  // когда модель ничего не удалила: гонку «карточка исчезла между проверкой
  // владения и удалением» на живой базе не поставить.
  describe('deleteEstablishment — ответ, когда ничего не удалено', () => {
    const establishmentId = 'est-to-delete';

    test('карточка на месте, но удалить её нельзя — 403 ESTABLISHMENT_NOT_DELETABLE, текст решения', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      EstablishmentModel.deleteEstablishment.mockResolvedValue(null);

      await expect(deleteEstablishment(establishmentId, partnerId)).rejects.toMatchObject({
        statusCode: 403,
        code: 'ESTABLISHMENT_NOT_DELETABLE',
        message: 'Удалить можно только черновик или отклонённую карточку, которая ещё не была на сайте. Чтобы убрать эту карточку, напишите в поддержку.',
      });
    });

    test('карточка исчезла между проверкой владения и удалением — 404', async () => {
      EstablishmentModel.checkOwnership.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      EstablishmentModel.deleteEstablishment.mockResolvedValue(null);

      await expect(deleteEstablishment(establishmentId, partnerId)).rejects.toMatchObject({
        statusCode: 404,
        code: 'ESTABLISHMENT_NOT_FOUND',
      });
    });
  });
});

describe('validateCityCoordinates — текст по-русски', () => {
  // Текст уходит в журнал отказа партнёру (cityMismatchRefusal) и читается
  // поддержкой; прежде был английским («Coordinates (…) are outside … city bounds»).
  test('точка вне рамки города: русский текст с точкой и рамкой, без латиницы', () => {
    const result = validateCityCoordinates('Минск', 53.9, 23.8);

    expect(result.valid).toBe(false);
    expect(result.message).toBe(
      'Точка (53.9, 23.8) вне рамки города Минск: широта 53.75–54.1, долгота 27.3–27.85. '
      + 'Проверьте, что адрес и точка на карте относятся к выбранному городу.',
    );
    expect(result.message).not.toMatch(/[A-Za-z]/);
  });

  test('точка в рамке — без текста', () => {
    expect(validateCityCoordinates('Минск', 53.9, 27.56)).toEqual({ valid: true });
  });
});
