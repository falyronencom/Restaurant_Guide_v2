/**
 * Establishment Validation Rules
 * 
 * This module defines express-validator validation chains for establishment endpoints.
 * Validation middleware executes before controllers, ensuring only valid data
 * reaches business logic. This is the first line of defense against invalid input.
 * 
 * Architecture note: Validation serves multiple purposes:
 * 1. Security - Prevents malformed data from reaching database
 * 2. User experience - Provides clear error messages for invalid input
 * 3. Performance - Rejects bad requests early without wasting resources
 * 4. Data integrity - Ensures consistent data formats across the system
 * 
 * By catching problems early with clear error messages, we prevent wasted
 * processing and provide better user experience than letting database constraint
 * violations bubble up as generic errors.
 */

import { body, param, query } from 'express-validator';
import { VALID_CATEGORIES, VALID_CUISINES, isCuisineRequired } from '../constants/establishmentVocab.js';
import { BELARUS_PHONE_REGEX } from '../constants/belarusPhone.js';
import { ESTABLISHMENT_REFUSALS } from '../constants/establishmentRefusals.js';
import { fitsVarchar } from '../utils/textLength.js';

// Field messages here stay in English where the app translates them itself
// (mobile api_client.dart, _validationMessages — keyed on these very strings,
// in builds already installed). The three it has no translation for — the
// city list, an unknown category, an unknown cuisine — are the partner's
// Russian texts (ESTABLISHMENT_REFUSALS; decision of the Coordinator,
// 13.10.2026); the app shows them after the field name.

/**
 * Valid city enum values for Belarus
 */
const VALID_CITIES = ['Минск', 'Гродно', 'Брест', 'Гомель', 'Витебск', 'Могилев', 'Могилёв', 'Бобруйск'];

// VALID_CATEGORIES (15) / VALID_CUISINES (12) now imported from the shared
// canon (constants/establishmentVocab.js) — see CAT-C-2.9 consolidation.

/**
 * Valid price range values
 */
const VALID_PRICE_RANGES = ['$', '$$', '$$$'];

/**
 * Valid status values
 */
const VALID_STATUSES = ['draft', 'pending', 'active', 'suspended'];

/**
 * The name and the address go to varchar columns — establishments.name
 * varchar(255), .address varchar(500) — and are counted as the database counts
 * them (utils/textLength.js): isLength skipped the variation selectors, so 255
 * × «❤️» passed as 255 and reached the database as 510 characters — 22001, a
 * 500. The description is text: isLength stays there. The messages are the
 * same strings — the app translates them by these very words.
 */
const nameFits = fitsVarchar(255, { min: 1 });
const addressFits = fitsVarchar(500, { min: 1 });

/**
 * establishments.website is varchar(255), and isURL admits 2084 characters: a
 * link with long tracking parameters passed and came back as 22001, a 500
 * (review of 20.10.2026). The message is the one of a wrong link — the app
 * translates that string; there is no text of a too-long link to translate.
 */
const websiteFits = fitsVarchar(255);

/**
 * The photo lists of a save and the files its form has seen (V5; what they
 * mean — establishmentService.js, planPhotoList): each an array of links. Until
 * V5 a `null` list erased the whole bucket and a string answered 500; a wrong
 * `…_seen` must not pass for an absent one, which deletes by the list alone.
 *
 * The length is bounded because the save reads every menu link as a URL, and a
 * string that is not one costs about 18 µs: the ten megabytes a body may weigh
 * (errorHandler.js, BODY_LIMIT_MB) would hold the server for most of a minute.
 * A card holds about fifty files.
 */
const MAX_LINKS_IN_LIST = 200;
const isListOfLinks = (value) => Array.isArray(value)
  && value.length <= MAX_LINKS_IN_LIST
  && value.every((link) => typeof link === 'string');

// BELARUS_PHONE_REGEX (mobile operator codes + city/region area codes) is
// imported from constants/belarusPhone.js — shared with the seed bulk-import.

/**
 * Validation for creating a new establishment
 * 
 * POST /api/v1/partner/establishments
 * 
 * Required fields:
 * - name: 1-255 characters
 * - city: Valid Belarus city
 * - address: 1-500 characters
 * - latitude: Valid decimal between 51.0-56.0
 * - longitude: Valid decimal between 23.0-33.0
 * - categories: Array of 1-2 valid categories
 * - cuisines: Array of 1-3 valid cuisines (0-3, or absent, for a cuisine-optional category)
 * - working_hours: Valid JSON object
 * 
 * Optional fields:
 * - description: Max 2000 characters
 * - phone: Valid Belarus phone format
 * - email: Valid email format
 * - website: Valid URL format
 * - price_range: '$', '$$', or '$$$'
 * - special_hours: Valid JSON object
 * - attributes: Valid JSON object
 */
export const validateCreate = [
  // Name validation
  body('name')
    .trim()
    .notEmpty()
    .withMessage('Establishment name is required')
    .custom(nameFits)
    .withMessage('Establishment name must be between 1 and 255 characters'),

  // Description validation (optional)
  body('description')
    .optional()
    .trim()
    .isLength({ max: 2000 })
    .withMessage('Description must not exceed 2000 characters'),

  // City validation
  body('city')
    .trim()
    .notEmpty()
    .withMessage('City is required')
    .isIn(VALID_CITIES)
    .withMessage(ESTABLISHMENT_REFUSALS.invalidCity),

  // Address validation
  body('address')
    .trim()
    .notEmpty()
    .withMessage('Address is required')
    .custom(addressFits)
    .withMessage('Address must be between 1 and 500 characters'),

  // Latitude validation
  body('latitude')
    .notEmpty()
    .withMessage('Latitude is required')
    .isFloat({ min: 51.0, max: 56.0 })
    .withMessage('Latitude must be a valid number between 51.0 and 56.0 (Belarus bounds)'),

  // Longitude validation
  body('longitude')
    .notEmpty()
    .withMessage('Longitude is required')
    .isFloat({ min: 23.0, max: 33.0 })
    .withMessage('Longitude must be a valid number between 23.0 and 33.0 (Belarus bounds)'),

  // Phone validation (optional)
  body('phone')
    .optional()
    .trim()
    .matches(BELARUS_PHONE_REGEX)
    .withMessage('Phone must be in format +375XXXXXXXXX (Belarus number)'),

  // Email validation (optional)
  body('email')
    .optional()
    .trim()
    .isEmail()
    .withMessage('Email must be a valid email address')
    .normalizeEmail(),

  // Website validation (optional)
  body('website')
    .optional()
    .trim()
    .isURL()
    .withMessage('Website must be a valid URL')
    .custom(websiteFits)
    .withMessage('Website must be a valid URL'),

  // Categories validation
  body('categories')
    .isArray({ min: 1, max: 2 })
    .withMessage('Categories must be an array with 1-2 items')
    .custom((categories) => {
      const invalidCategories = categories.filter(cat => !VALID_CATEGORIES.includes(cat));
      if (invalidCategories.length > 0) {
        throw new Error(ESTABLISHMENT_REFUSALS.unknownCategory);
      }
      return true;
    }),

  // Cuisines validation: 1-3, or 0-3 for a cuisine-optional category (decision
  // В5, 17.10.2026; widened 19.10.2026, Ш17 — isCuisineRequired). Such a card
  // may leave the field out.
  body('cuisines')
    .custom((cuisines, { req }) => {
      if (cuisines === undefined && !isCuisineRequired(req.body.categories)) return true;
      const minimum = isCuisineRequired(req.body.categories) ? 1 : 0;
      if (!Array.isArray(cuisines) || cuisines.length < minimum || cuisines.length > 3) {
        throw new Error('Cuisines must be an array with 1-3 items');
      }
      return true;
    })
    .bail()
    .custom((cuisines) => {
      if (cuisines === undefined) return true;
      const invalidCuisines = cuisines.filter(cuisine => !VALID_CUISINES.includes(cuisine));
      if (invalidCuisines.length > 0) {
        throw new Error(ESTABLISHMENT_REFUSALS.unknownCuisine);
      }
      return true;
    }),

  // Price range validation (optional)
  body('price_range')
    .optional()
    .isIn(VALID_PRICE_RANGES)
    .withMessage('Price range must be one of: $, $$, $$$'),

  // Working hours validation (must be valid JSON object)
  body('working_hours')
    .notEmpty()
    .withMessage('Working hours are required')
    .isObject()
    .withMessage('Working hours must be a valid JSON object'),

  // Special hours validation (optional, must be valid JSON object)
  body('special_hours')
    .optional()
    .isObject()
    .withMessage('Special hours must be a valid JSON object'),

  // Attributes validation (optional, must be valid JSON object)
  body('attributes')
    .optional()
    .isObject()
    .withMessage('Attributes must be a valid JSON object'),
];

/**
 * Validation for updating an establishment
 * 
 * PUT /api/v1/partner/establishments/:id
 * 
 * All fields are optional for updates. Only provided fields are validated.
 * ID parameter must be a valid UUID.
 */
export const validateUpdate = [
  // ID parameter validation
  param('id')
    .trim()
    .notEmpty()
    .withMessage('Establishment ID is required')
    .isUUID()
    .withMessage('Establishment ID must be a valid UUID'),

  // Name validation (optional for updates)
  body('name')
    .optional()
    .trim()
    .notEmpty()
    .withMessage('Establishment name cannot be empty')
    .custom(nameFits)
    .withMessage('Establishment name must be between 1 and 255 characters'),

  // Description validation (optional)
  body('description')
    .optional()
    .trim()
    .isLength({ max: 2000 })
    .withMessage('Description must not exceed 2000 characters'),

  // Address validation (optional for updates)
  body('address')
    .optional()
    .trim()
    .notEmpty()
    .withMessage('Address cannot be empty')
    .custom(addressFits)
    .withMessage('Address must be between 1 and 500 characters'),

  // Phone, email, website, average check — optional at create and at submit.
  // On an update `null` erases the stored value (the site's cabinet sends it
  // for a field the partner cleared — сверка находок тестировщика с сайтом,
  // 18.10, пункт С7); an empty string is still refused, and an absent field is
  // left as stored. The columns are nullable; the model writes the null.
  body('phone')
    .optional({ values: 'null' })
    .trim()
    .matches(BELARUS_PHONE_REGEX)
    .withMessage('Phone must be in format +375XXXXXXXXX (Belarus number)'),

  body('email')
    .optional({ values: 'null' })
    .trim()
    .isEmail()
    .withMessage('Email must be a valid email address')
    .normalizeEmail(),

  body('website')
    .optional({ values: 'null' })
    .trim()
    .isURL()
    .withMessage('Website must be a valid URL')
    .custom(websiteFits)
    .withMessage('Website must be a valid URL'),

  // Categories validation (optional for updates)
  // CAT-C-2.9: mirror the create-path canon gate so an UPDATE can't set a
  // non-canonical category (the service backstops this, but the DB CHECK
  // makes it a hard invariant — validate here for a clear 422 over a raw 23514).
  body('categories')
    .optional()
    .isArray({ min: 1, max: 2 })
    .withMessage('Categories must be an array with 1-2 items')
    .custom((categories) => {
      const invalidCategories = categories.filter(cat => !VALID_CATEGORIES.includes(cat));
      if (invalidCategories.length > 0) {
        throw new Error(ESTABLISHMENT_REFUSALS.unknownCategory);
      }
      return true;
    }),

  // Cuisines validation (optional for updates)
  // An empty list is let through here unless the same request names categories
  // that need a cuisine: without categories in the body the stored ones decide,
  // and only the service sees them (updateEstablishment).
  body('cuisines')
    .optional()
    .custom((cuisines, { req }) => {
      const minimum = Array.isArray(req.body.categories) && isCuisineRequired(req.body.categories)
        ? 1
        : 0;
      if (!Array.isArray(cuisines) || cuisines.length < minimum || cuisines.length > 3) {
        throw new Error('Cuisines must be an array with 1-3 items');
      }
      return true;
    })
    .bail()
    .custom((cuisines) => {
      const invalidCuisines = cuisines.filter(cuisine => !VALID_CUISINES.includes(cuisine));
      if (invalidCuisines.length > 0) {
        throw new Error(ESTABLISHMENT_REFUSALS.unknownCuisine);
      }
      return true;
    }),

  body('price_range')
    .optional({ values: 'null' })
    .isIn(VALID_PRICE_RANGES)
    .withMessage('Price range must be one of: $, $$, $$$'),

  // Working hours validation (optional for updates)
  body('working_hours')
    .optional()
    .isObject()
    .withMessage('Working hours must be a valid JSON object'),

  // Special hours validation (optional)
  body('special_hours')
    .optional()
    .isObject()
    .withMessage('Special hours must be a valid JSON object'),

  // Attributes validation (optional)
  body('attributes')
    .optional()
    .isObject()
    .withMessage('Attributes must be a valid JSON object'),

  // Photo lists and the files the form has seen (optional)
  ...['interior_photos', 'interior_photos_seen', 'menu_photos', 'menu_photos_seen'].map(field =>
    body(field)
      .optional()
      .custom(isListOfLinks)
      .withMessage(`${field} must be an array of links`)),
];

/**
 * Validation for getting establishment details
 * 
 * GET /api/v1/partner/establishments/:id
 * 
 * Only validates the UUID format of the establishment ID parameter.
 */
export const validateGetDetails = [
  param('id')
    .trim()
    .notEmpty()
    .withMessage('Establishment ID is required')
    .isUUID()
    .withMessage('Establishment ID must be a valid UUID'),
];

/**
 * Validation for listing partner establishments
 * 
 * GET /api/v1/partner/establishments
 * 
 * Optional query parameters for pagination and filtering:
 * - status: Valid status value
 * - page: Positive integer (default: 1)
 * - limit: Between 1 and 50 (default: 20)
 */
export const validateList = [
  query('status')
    .optional()
    .isIn(VALID_STATUSES)
    .withMessage(`Status must be one of: ${VALID_STATUSES.join(', ')}`),

  query('page')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Page must be a positive integer')
    .toInt(),

  query('limit')
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage('Limit must be between 1 and 50')
    .toInt(),
];

/**
 * Validation for submitting establishment for moderation
 * 
 * POST /api/v1/partner/establishments/:id/submit
 * 
 * Only validates the UUID format of the establishment ID parameter.
 * Business logic validation (draft status, required fields, media) happens in service layer.
 */
export const validateSubmit = [
  param('id')
    .trim()
    .notEmpty()
    .withMessage('Establishment ID is required')
    .isUUID()
    .withMessage('Establishment ID must be a valid UUID'),
];

