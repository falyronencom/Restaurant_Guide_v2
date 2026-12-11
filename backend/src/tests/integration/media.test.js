/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * Media Management System Integration Tests
 *
 * Tests all media management endpoints and business logic:
 * - Upload media with Cloudinary integration (mocked)
 * - Unified upload limits (30 venue photos, 20 menu photos, tier-independent)
 * - Media listing and filtering
 * - Primary photo management
 * - Media update and deletion
 * - Ownership verification
 * - File validation
 */

import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { jest } from '@jest/globals';
import { clearAllData } from '../utils/database.js';
import { createPartnerAndGetToken, createTestEstablishment } from '../utils/auth.js';
// Module-relative temp dir every multer destination writes to (backend/tmp/uploads).
// Importing it does not touch cloudinary.js, so it is safe ahead of the mock below.
import { TEMP_UPLOAD_DIR } from '../../middleware/upload.js';

// Mock Cloudinary for ES modules — all 7 exports + default
let app;
let pool;
let cloudinary;

jest.unstable_mockModule('../../config/cloudinary.js', () => ({
  // Named-imported by services/avatarDeletionLoop.js, which server.js loads.
  deleteAvatarFolder: jest.fn(),
  // Named-imported by services/avatarFiles.js (the queue of single avatar files, migration 041).
  deleteAvatarFile: jest.fn(),
  // Named-imported by services/uploadAllowance.js (the daily upload allowance):
  // the cloud never refuses here.
  cloudRefusedUpload: jest.fn(() => false),
  uploadImage: jest.fn(async () => ({
    public_id: 'test-public-id',
    secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/interior/test.jpg',
    width: 800,
    height: 600,
    format: 'jpg',
  })),
  uploadAvatar: jest.fn(async () => ({
    public_id: 'avatars/test-user-id/test-avatar',
    secure_url: 'https://res.cloudinary.com/test/image/upload/w_256,h_256,c_fill/avatars/test-user-id/test-avatar.jpg',
  })),
  uploadPdf: jest.fn(async () => ({
    public_id: 'test-pdf-public-id',
    secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/menu_pdf/test.pdf',
    bytes: 1024,
    pages: 1,
  })),
  generateAllResolutions: jest.fn(() => ({
    url: 'https://res.cloudinary.com/test/image/upload/w_1920,h_1080,c_limit/test-public-id.jpg',
    thumbnail_url: 'https://res.cloudinary.com/test/image/upload/w_200,h_150,c_fill/test-public-id.jpg',
    preview_url: 'https://res.cloudinary.com/test/image/upload/w_800,h_600,c_fit/test-public-id.jpg',
  })),
  generateImageUrl: jest.fn(() => 'https://res.cloudinary.com/test/image/upload/test-public-id.jpg'),
  generatePdfThumbnailUrl: jest.fn(() => 'https://res.cloudinary.com/test/image/upload/pg_1,w_200,h_150,c_fill,f_jpg/test-pdf-public-id.jpg'),
  generatePdfPreviewUrl: jest.fn(() => 'https://res.cloudinary.com/test/image/upload/pg_1,w_800,h_600,c_fit,f_jpg/test-pdf-public-id.jpg'),
  generatePdfPageImageUrl: jest.fn((url, page) => url.replace('/upload/', `/upload/pg_${page}/`).replace(/\.pdf$/i, '.jpg')),
  deleteImage: jest.fn(async () => ({ result: 'ok' })),
  extractPublicIdFromUrl: jest.fn(() => 'test-public-id'),
  ownCloudPublicId: jest.fn(() => 'test-public-id'),
  // Named-imported by services/establishmentService.js: null keeps a saved
  // photo link in all three fields, as these suites expect.
  photoVariantsOf: jest.fn(() => null),
  isOwnedAsset: jest.fn(() => false),
  assetHolder: jest.fn(() => null),
  // Named-imported by establishmentService and authController (loaded via server.js) — must exist
  // in the module mock or ESM linking fails.
  hasPlainTransformations: jest.fn(() => false),
  // Plain functions, not jest.fn: resetMocks would wipe them before every test.
  // Same folder layout as the real builders.
  ownedFolders: {
    avatars: (userId) => `avatars/${userId}/`,
    establishment: (establishmentId) => `establishments/${establishmentId}/`,
    partnerUploads: (userId) => `establishments/temp/${userId}/`,
  },
  isValidImageType: jest.fn(() => true),
  isValidImageSize: jest.fn(() => true),
  isValidPdfType: jest.fn(() => true),
  isValidPdfSize: jest.fn(() => true),
  // The cloud's file limit (config/cloudinary.js): passes unless a test says
  // otherwise; the number is the real default.
  fitsCloudFileLimit: jest.fn(() => true),
  CLOUD_MAX_FILE_MB: 10,
  // Extension gates mirror the real logic — the format-rejection tests below
  // exercise real semantics, not a stub.
  hasValidImageExtension: jest.fn((name) => /\.(jpe?g|png|webp|heic|jfif)$/i.test(String(name || '').split('?')[0])),
  hasValidPdfExtension: jest.fn((name) => /\.pdf$/i.test(String(name || '').split('?')[0])),
  fileExtension: jest.fn((name) => {
    const base = String(name || '').split('?')[0];
    const seg = base.slice(base.lastIndexOf('/') + 1);
    const dot = seg.lastIndexOf('.');
    return dot === -1 ? '' : seg.slice(dot + 1).toLowerCase();
  }),
  default: {},
}));

/**
 * Entries that appeared in TEMP_UPLOAD_DIR since `before` (a Set snapshot of
 * the listing). On rejection paths the Cloudinary stub is never reached, so
 * the temp file is tracked through the directory instead of the upload call.
 */
const newEntriesSince = (before) =>
  fs.readdirSync(TEMP_UPLOAD_DIR).filter((name) => !before.has(name));

/**
 * Poll `predicate` until it holds or `timeoutMs` passes. Used where the temp
 * file is discarded right after the response is sent (express-validator
 * rejections in `validate`): the client can see the 422 before the unlink lands.
 */
const waitUntil = async (predicate, timeoutMs = 2000, stepMs = 20) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
};

// Setup and teardown
beforeAll(async () => {
  // Ensure multer's temp directory exists — the module-relative one the routes
  // actually write to, never a cwd-relative string (cwd differs local vs Railway).
  fs.mkdirSync(TEMP_UPLOAD_DIR, { recursive: true });

  const appModule = await import('../../server.js');
  app = appModule.default || appModule.app;
  const poolModule = await import('../../config/database.js');
  pool = poolModule.default;
  cloudinary = await import('../../config/cloudinary.js');
});

beforeEach(async () => {
  await clearAllData();

  if (cloudinary) {
    cloudinary.uploadImage.mockResolvedValue({
      public_id: 'test-public-id',
      secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/interior/test.jpg',
      width: 800,
      height: 600,
      format: 'jpg',
    });
    cloudinary.generateAllResolutions.mockReturnValue({
      url: 'https://res.cloudinary.com/test/image/upload/w_1920,h_1080,c_limit/test-public-id.jpg',
      thumbnail_url: 'https://res.cloudinary.com/test/image/upload/w_200,h_150,c_fill/test-public-id.jpg',
      preview_url: 'https://res.cloudinary.com/test/image/upload/w_800,h_600,c_fit/test-public-id.jpg',
    });
    cloudinary.generateImageUrl.mockReturnValue('https://res.cloudinary.com/test/image/upload/test-public-id.jpg');
    cloudinary.deleteImage.mockResolvedValue({ result: 'ok' });
    cloudinary.extractPublicIdFromUrl.mockReturnValue('test-public-id');
    cloudinary.ownCloudPublicId.mockReturnValue('test-public-id');
    cloudinary.isValidImageType.mockReturnValue(true);
    cloudinary.isValidImageSize.mockReturnValue(true);
    cloudinary.isValidPdfType.mockReturnValue(true);
    cloudinary.isValidPdfSize.mockReturnValue(true);
    cloudinary.fitsCloudFileLimit.mockReturnValue(true);
    cloudinary.hasValidImageExtension.mockImplementation((name) => /\.(jpe?g|png|webp|heic|jfif)$/i.test(String(name || '').split('?')[0]));
    cloudinary.hasValidPdfExtension.mockImplementation((name) => /\.pdf$/i.test(String(name || '').split('?')[0]));
    cloudinary.fileExtension.mockImplementation((name) => {
      const base = String(name || '').split('?')[0];
      const seg = base.slice(base.lastIndexOf('/') + 1);
      const dot = seg.lastIndexOf('.');
      return dot === -1 ? '' : seg.slice(dot + 1).toLowerCase();
    });
    cloudinary.uploadPdf.mockResolvedValue({
      public_id: 'test-pdf-public-id',
      secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/menu_pdf/test.pdf',
      bytes: 1024,
      pages: 1,
    });
    cloudinary.generatePdfThumbnailUrl.mockReturnValue('https://res.cloudinary.com/test/image/upload/pg_1,w_200,h_150,c_fill,f_jpg/test-pdf-public-id.jpg');
    cloudinary.generatePdfPreviewUrl.mockReturnValue('https://res.cloudinary.com/test/image/upload/pg_1,w_800,h_600,c_fit,f_jpg/test-pdf-public-id.jpg');
  }
});

afterAll(async () => {
  await clearAllData();
  if (pool) {
    await pool.end();
  }
});

describe('Media System - Upload Operations', () => {
  let partner;
  let partnerToken;
  let establishment;

  beforeEach(async () => {
    const partnerData = await createPartnerAndGetToken();
    partner = partnerData.partner;
    partnerToken = partnerData.token;

    establishment = await createTestEstablishment(partner.id);
  });

  describe('POST /api/v1/partner/establishments/:id/media - Upload Media', () => {
    test('should upload interior photo successfully', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('caption', 'Main dining area')
        .attach('file', Buffer.from('fake image'), 'test.jpg')
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.data).toHaveProperty('id');
      expect(response.body.data.type).toBe('interior');
      expect(response.body.data.caption).toBe('Main dining area');
      expect(response.body.data.url).toContain('cloudinary.com');
      expect(response.body.data.thumbnail_url).toBeDefined();
      expect(response.body.data.preview_url).toBeDefined();
    });

    test('should upload menu photo successfully', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .field('caption', 'Main menu page 1')
        .attach('file', Buffer.from('fake image'), 'menu.jpg')
        .expect(201);

      expect(response.body.data.type).toBe('menu');
    });

    // Since PR 2 of the thread «Фото людей» (amendments of CAT-E-2.1 and
    // CAT-E-2.3) a facade or a dish photo is a photo of the venue: accepted,
    // stored as `interior`.
    test('should upload exterior photo successfully — stored as a photo of the venue', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'exterior')
        .attach('file', Buffer.from('fake image'), 'exterior.jpg')
        .expect(201);

      expect(response.body.data.type).toBe('interior');
    });

    test('should upload dishes photo successfully — stored as a photo of the venue', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'dishes')
        .attach('file', Buffer.from('fake image'), 'dish.jpg')
        .expect(201);

      expect(response.body.data.type).toBe('interior');
    });

    test('should reject invalid media type', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'invalid-type')
        .attach('file', Buffer.from('fake image'), 'test.jpg')
        .expect(422);

      // Caught by express-validator before reaching service
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    });

    test('should reject upload without authentication', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image'), 'test.jpg')
        .expect(401);
    });

    test('should reject upload to other partner\'s establishment', async () => {
      const otherPartner = await createPartnerAndGetToken();

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${otherPartner.token}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image'), 'test.jpg')
        .expect(404);
    });

    test('should reject invalid file type', async () => {
      // Multer fileFilter rejects non-image, non-PDF MIME types
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake video'), 'clip.mp4')
        .expect(422);

      expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
    });

    test('should reject PDF upload with non-menu type', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('%PDF-1.4 fake'), 'menu.pdf')
        .expect(422);

      expect(response.body.error.code).toBe('PDF_TYPE_MISMATCH');
    });

    test('should upload PDF menu successfully with type=menu', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('%PDF-1.4 fake'), { filename: 'menu.pdf', contentType: 'application/pdf' })
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.data.file_type).toBe('pdf');
      expect(response.body.data.type).toBe('menu');
      expect(response.body.data.is_primary).toBe(false);
    });

    // Постановка распознавания идёт до ответа, и её сбой ответ не портит (нитка
    // «Хвосты записи», Директива 2). Остальные места — writes-before-answer.test.js;
    // эти здесь, потому что загрузке нужно подменённое облако.
    describe('menu recognition is queued before the answer', () => {
      const SILENCE_MS = 250;
      const isOcrInsert = (text) => typeof text === 'string' && text.includes('INSERT INTO ocr_jobs');

      // На пуле и на соединении транзакции: вставка задания идёт в транзакции
      // постановки под замком файла (нитка Н8, находка 1), через pool.connect.
      const interceptOcrInsert = (onWrite) => {
        const realQuery = pool.query.bind(pool);
        const handle = (run, text, rest) => (
          isOcrInsert(text) ? onWrite(() => run(text, ...rest)) : run(text, ...rest)
        );
        const connect = pool.connect.bind(pool);
        jest.spyOn(pool, 'connect').mockImplementation(async (...args) => {
          // pool.query берёт соединение сам, с обратным вызовом: его не трогаем.
          if (typeof args[args.length - 1] === 'function') return connect(...args);
          const client = await connect(...args);
          if (!jest.isMockFunction(client.query)) {
            const clientQuery = client.query.bind(client);
            // С обратным вызовом соединение зовёт сам pool.query: тот уже перехвачен.
            jest.spyOn(client, 'query').mockImplementation((text, ...rest) => (
              typeof rest[rest.length - 1] === 'function' ? clientQuery(text, ...rest) : handle(clientQuery, text, rest)
            ));
          }
          return client;
        });
        return jest.spyOn(pool, 'query').mockImplementation((text, ...rest) => handle(realQuery, text, rest));
      };

      const uploadPhoto = () => request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('fake image'), 'menu.jpg');

      const uploadPdfFile = () => request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('%PDF-1.4 fake'), { filename: 'menu.pdf', contentType: 'application/pdf' });

      const jobs = async () => (await pool.query(
        'SELECT count(*)::int AS n FROM ocr_jobs WHERE establishment_id = $1',
        [establishment.id],
      )).rows[0].n;

      test.each([
        ['menu photo', uploadPhoto],
        ['PDF menu', uploadPdfFile],
      ])('%s: the answer waits for the job', async (_, upload) => {
        let release;
        const released = new Promise((resolve) => { release = resolve; });
        let markReached;
        const reached = new Promise((resolve) => { markReached = resolve; });
        interceptOcrInsert(async (write) => {
          markReached();
          await released;
          return write();
        });

        let answered = false;
        const pending = upload().then((response) => {
          answered = true;
          return response;
        });

        try {
          await Promise.race([reached, pending]);
          await new Promise((resolve) => { setTimeout(resolve, SILENCE_MS); });
          expect(answered).toBe(false);
        } finally {
          release();
        }

        expect((await pending).status).toBe(201);
        expect(await jobs()).toBe(1);
      });

      test.each([
        ['menu photo', uploadPhoto, 'Failed to enqueue OCR job after menu photo upload'],
        ['PDF menu', uploadPdfFile, 'Failed to enqueue OCR job after PDF upload'],
      ])('%s: a failed job leaves the answer as it was and goes to the log', async (_, upload, line) => {
        const { default: logger } = await import('../../utils/logger.js');
        const errorLine = jest.spyOn(logger, 'error').mockImplementation(() => logger);
        interceptOcrInsert(async () => { throw new Error('write failed'); });

        const response = await upload();

        expect(response.status).toBe(201);
        expect(response.body.data.type).toBe('menu');
        expect(errorLine).toHaveBeenCalledWith(
          line,
          expect.objectContaining({ establishmentId: establishment.id, error: 'write failed' }),
        );
      });
    });

    // Regression (MARKS, 2026-07-20): a PDF-compatible .ai file arrives with
    // mimetype application/pdf on machines where Acrobat owns the extension.
    // The mimetype gate alone passes it; the extension gate must reject it.
    test('should reject .ai spoofed as application/pdf (menu)', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('%PDF-1.4 illustrator'), { filename: 'menu.ai', contentType: 'application/pdf' })
        .expect(422);

      expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
    });

    test('should reject .ai spoofed as image/jpeg (interior)', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake'), { filename: 'photo.ai', contentType: 'image/jpeg' })
        .expect(422);

      expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
    });

    test('should reject 3rd PDF upload (max 2 per establishment)', async () => {
      // Upload first 2 PDFs successfully
      for (let i = 0; i < 2; i++) {
        await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'menu')
          .attach('file', Buffer.from(`%PDF-1.4 fake ${i}`), `menu-${i}.pdf`)
          .expect(201);
      }

      // 3rd should fail
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('%PDF-1.4 fake 3'), 'menu-3.pdf')
        .expect(403);

      expect(response.body.error.code).toBe('PDF_LIMIT_EXCEEDED');
    });

    test('should reject file exceeding size limit', async () => {
      // Mock service-level size check to reject (use small buffer to avoid multer limit)
      cloudinary.isValidImageSize.mockReturnValueOnce(false);

      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image'), 'huge.jpg')
        .expect(422);

      expect(response.body.error.code).toBe('FILE_TOO_LARGE');
    });

    // Regression (2026-09-06): multer's destination used to be the cwd-relative
    // string 'backend/tmp/uploads'. Resolved against process.cwd() — backend/
    // locally, /app on Railway — it landed in backend/backend/tmp/uploads and
    // /app/backend/tmp/uploads. The path multer hands to the service must sit
    // inside the module-relative TEMP_UPLOAD_DIR whatever the cwd is.
    test('writes the temp file into the module-relative TEMP_UPLOAD_DIR, not a cwd-relative path', async () => {
      // Existence is sampled inside the stub, at transfer time: the service may
      // one day unlink the temp file after the upload, and that must not turn
      // this cwd guard red.
      let seenOnDisk = null;
      cloudinary.uploadImage.mockImplementation(async (filePath) => {
        seenOnDisk = fs.existsSync(filePath);
        return {
          public_id: 'test-public-id',
          secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/interior/test.jpg',
          width: 800,
          height: 600,
          format: 'jpg',
        };
      });

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image'), 'test.jpg')
        .expect(201);

      expect(cloudinary.uploadImage).toHaveBeenCalledTimes(1);
      const [tempFilePath] = cloudinary.uploadImage.mock.calls[0];
      expect(path.isAbsolute(tempFilePath)).toBe(true);
      expect(path.dirname(tempFilePath)).toBe(TEMP_UPLOAD_DIR);
      expect(seenOnDisk).toBe(true);
      fs.rmSync(tempFilePath, { force: true });
    });

    // Regression (2026-09-06): the controller removes the temp file multer
    // wrote into TEMP_UPLOAD_DIR on every outcome. Until then nothing did —
    // uploads through this route leaked one file each (tempMediaRoutes and
    // uploadAvatar unlinked theirs, mediaService never did): on Railway the
    // ephemeral disk grew until the next deploy, locally 16.7k files / 24 MB.
    describe('temp file cleanup', () => {
      test('removes the temp file after a successful image upload (201)', async () => {
        let seenOnDisk = null;
        cloudinary.uploadImage.mockImplementation(async (filePath) => {
          seenOnDisk = fs.existsSync(filePath);
          return {
            public_id: 'test-public-id',
            secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/interior/test.jpg',
          };
        });

        await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'interior')
          .attach('file', Buffer.from('fake image'), 'test.jpg')
          .expect(201);

        expect(cloudinary.uploadImage).toHaveBeenCalledTimes(1);
        const [tempFilePath] = cloudinary.uploadImage.mock.calls[0];
        // Present for the transfer — gone once the response is out.
        expect(seenOnDisk).toBe(true);
        expect(fs.existsSync(tempFilePath)).toBe(false);
      });

      test('removes the temp file after a successful PDF menu upload (201)', async () => {
        let seenOnDisk = null;
        cloudinary.uploadPdf.mockImplementation(async (filePath) => {
          seenOnDisk = fs.existsSync(filePath);
          return {
            public_id: 'test-pdf-public-id',
            secure_url: 'https://res.cloudinary.com/test/image/upload/v1/establishments/test/menu_pdf/test.pdf',
            bytes: 1024,
            pages: 1,
          };
        });

        await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'menu')
          .attach('file', Buffer.from('%PDF-1.4 fake'), { filename: 'menu.pdf', contentType: 'application/pdf' })
          .expect(201);

        expect(cloudinary.uploadPdf).toHaveBeenCalledTimes(1);
        const [tempFilePath] = cloudinary.uploadPdf.mock.calls[0];
        expect(seenOnDisk).toBe(true);
        expect(fs.existsSync(tempFilePath)).toBe(false);
      });

      test('removes the temp file when the service rejects the file (FILE_TOO_LARGE, 422)', async () => {
        cloudinary.isValidImageSize.mockReturnValueOnce(false);
        const before = new Set(fs.readdirSync(TEMP_UPLOAD_DIR));

        const response = await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'interior')
          .attach('file', Buffer.from('fake image'), 'huge.jpg')
          .expect(422);

        expect(response.body.error.code).toBe('FILE_TOO_LARGE');
        expect(cloudinary.uploadImage).not.toHaveBeenCalled();
        expect(newEntriesSince(before)).toEqual([]);
      });

      test('removes the temp file when a PDF comes with a non-menu type (PDF_TYPE_MISMATCH, 422)', async () => {
        const before = new Set(fs.readdirSync(TEMP_UPLOAD_DIR));

        const response = await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'interior')
          .attach('file', Buffer.from('%PDF-1.4 fake'), 'menu.pdf')
          .expect(422);

        expect(response.body.error.code).toBe('PDF_TYPE_MISMATCH');
        expect(cloudinary.uploadPdf).not.toHaveBeenCalled();
        expect(newEntriesSince(before)).toEqual([]);
      });

      test('removes the temp file when the Cloudinary transfer fails (500)', async () => {
        cloudinary.uploadImage.mockRejectedValueOnce(new Error('cloudinary unavailable'));

        const response = await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'interior')
          .attach('file', Buffer.from('fake image'), 'test.jpg')
          .expect(500);

        expect(response.body.error.code).toBe('MEDIA_UPLOAD_FAILED');
        expect(cloudinary.uploadImage).toHaveBeenCalledTimes(1);
        const [tempFilePath] = cloudinary.uploadImage.mock.calls[0];
        expect(fs.existsSync(tempFilePath)).toBe(false);
      });

      // express-validator runs after multer (it needs the parsed fields), so a
      // request it rejects is already on disk and never reaches the controller.
      // The shared `validate` middleware discards it right after answering —
      // the 422 does not wait for the disk — hence the poll.
      test('removes the temp file when express-validator rejects the request (VALIDATION_ERROR, 422)', async () => {
        const before = new Set(fs.readdirSync(TEMP_UPLOAD_DIR));

        const response = await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'invalid-type')
          .attach('file', Buffer.from('fake image'), 'test.jpg')
          .expect(422);

        expect(response.body.error.code).toBe('VALIDATION_ERROR');
        await waitUntil(() => newEntriesSince(before).length === 0);
        expect(newEntriesSince(before)).toEqual([]);
      });
    });
  });

  describe('POST /api/v1/partner/media/upload - Temp Upload Format Gate', () => {
    // The cabinet wizard uploads through this temp endpoint BEFORE the
    // establishment exists; the .ai that broke MARKS entered here.
    test('accepts a real PDF menu', async () => {
      const response = await request(app)
        .post('/api/v1/partner/media/upload')
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('%PDF-1.4 fake'), { filename: 'menu.pdf', contentType: 'application/pdf' })
        .expect(201);

      expect(response.body.data.file_type).toBe('pdf');
    });

    test('accepts a JPG photo', async () => {
      const response = await request(app)
        .post('/api/v1/partner/media/upload')
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image'), { filename: 'photo.jpg', contentType: 'image/jpeg' })
        .expect(201);

      expect(response.body.data.file_type).toBe('image');
    });

    // Same regression guard as the establishment media route above: the
    // pre-registration route had its own cwd-relative 'backend/tmp/uploads'.
    // This route unlinks the temp file right after the transfer, so only the
    // path handed to Cloudinary is checked here.
    test('writes the temp file into the module-relative TEMP_UPLOAD_DIR', async () => {
      await request(app)
        .post('/api/v1/partner/media/upload')
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image'), { filename: 'photo.jpg', contentType: 'image/jpeg' })
        .expect(201);

      expect(cloudinary.uploadImage).toHaveBeenCalledTimes(1);
      const [tempFilePath] = cloudinary.uploadImage.mock.calls[0];
      expect(path.isAbsolute(tempFilePath)).toBe(true);
      expect(path.dirname(tempFilePath)).toBe(TEMP_UPLOAD_DIR);
    });

    // This route validates `type` after multer as well; the file a rejected
    // request left behind is discarded by the shared `validate` middleware
    // (poll: the 422 does not wait for the disk).
    test('removes the temp file when express-validator rejects the request (VALIDATION_ERROR, 422)', async () => {
      const before = new Set(fs.readdirSync(TEMP_UPLOAD_DIR));

      const response = await request(app)
        .post('/api/v1/partner/media/upload')
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'invalid-type')
        .attach('file', Buffer.from('fake image'), { filename: 'photo.jpg', contentType: 'image/jpeg' })
        .expect(422);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      await waitUntil(() => newEntriesSince(before).length === 0);
      expect(newEntriesSince(before)).toEqual([]);
    });

    test('rejects .ai spoofed as application/pdf', async () => {
      const response = await request(app)
        .post('/api/v1/partner/media/upload')
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('%PDF-1.4 illustrator'), { filename: 'menu.ai', contentType: 'application/pdf' })
        .expect(422);

      expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
    });

    test('rejects .ai spoofed as image/jpeg', async () => {
      const response = await request(app)
        .post('/api/v1/partner/media/upload')
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('fake'), { filename: 'scan.ai', contentType: 'image/jpeg' })
        .expect(422);

      expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
    });
  });

  describe('Upload Limits (unified, tier-independent)', () => {
    test('allows 30 interior photos on default (free) tier', async () => {
      // No subscription_tier update — limits no longer depend on tier.
      for (let i = 0; i < 30; i++) {
        await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'interior')
          .attach('file', Buffer.from(`fake image ${i}`), `test-${i}.jpg`)
          .expect(201);
      }

      const mediaList = await request(app)
        .get(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      expect(mediaList.body.data).toHaveLength(30);
    });

    test('rejects 31st venue photo, whatever kind it is sent as', async () => {
      for (let i = 0; i < 30; i++) {
        await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'interior')
          .attach('file', Buffer.from(`fake image ${i}`), `test-${i}.jpg`)
          .expect(201);
      }

      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('fake image 31'), 'test-31.jpg')
        .expect(403);

      expect(response.body.error.code).toBe('MEDIA_LIMIT_EXCEEDED');

      // The facade and the dishes are photos of the venue (PR 2 of the thread
      // «Фото людей»): they share the one limit, so they are refused too.
      for (const type of ['exterior', 'dishes']) {
        const refused = await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', type)
          .attach('file', Buffer.from(`${type} 1`), `${type}-1.jpg`)
          .expect(403);
        expect(refused.body.error.code).toBe('MEDIA_LIMIT_EXCEEDED');
      }
    });

    test('rejects 21st menu photo, and the next one of a menu filled before the limit was 20; interior bucket unaffected', async () => {
      for (let i = 0; i < 20; i++) {
        await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'menu')
          .attach('file', Buffer.from(`menu ${i}`), `menu-${i}.jpg`)
          .expect(201);
      }

      const expectRefusal = async () => {
        const response = await request(app)
          .post(`/api/v1/partner/establishments/${establishment.id}/media`)
          .set('Authorization', `Bearer ${partnerToken}`)
          .field('type', 'menu')
          .attach('file', Buffer.from('one more menu'), 'menu-more.jpg')
          .expect(403);

        expect(response.body.error.code).toBe('MEDIA_LIMIT_EXCEEDED');
        expect(response.body.message).toBe('Можно добавить не больше 20 фото меню.');
      };
      await expectRefusal();

      // Five more from when the limit was 30: the refusal still speaks of the menu.
      await pool.query(
        `INSERT INTO establishment_media (establishment_id, type, url, position)
         SELECT $1, 'menu', 'https://res.cloudinary.com/test/image/upload/v1/old-menu-' || n, 20 + n
         FROM generate_series(1, 5) AS n`,
        [establishment.id],
      );
      await expectRefusal();

      // Menu bucket is independent from the interior bucket.
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('interior 1'), 'interior-1.jpg')
        .expect(201);
    });
  });

  describe('Menu photo OCR enqueue (vision_image parity)', () => {
    // Enqueue is fire-and-forget after the upload response — poll briefly
    // instead of asserting immediately (avoids missing-await flakiness).
    // Бюджет 8000, а не 2000 — см. тот же приём в establishments.test.js.
    async function pollJobs(establishmentId, expected, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const res = await pool.query(
          'SELECT media_id, status FROM ocr_jobs WHERE establishment_id = $1',
          [establishmentId],
        );
        if (res.rows.length >= expected) return res.rows;
        if (Date.now() > deadline) {
          throw new Error(
            `OCR-задачи не появились за ${timeoutMs} мс: ожидалось ${expected}, получено ${res.rows.length}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    test('menu photo upload enqueues a pending OCR job for that media', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('menu photo'), 'menu-photo.jpg')
        .expect(201);

      const jobs = await pollJobs(establishment.id, 1);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].status).toBe('pending');

      const media = await pool.query(
        "SELECT id FROM establishment_media WHERE establishment_id = $1 AND type = 'menu' AND file_type = 'image'",
        [establishment.id],
      );
      expect(jobs[0].media_id).toBe(media.rows[0].id);
    });

    test('interior photo upload does NOT enqueue an OCR job', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('interior photo'), 'interior-photo.jpg')
        .expect(201);

      // Fixed grace period — polling for absence is not possible.
      await new Promise((resolve) => setTimeout(resolve, 150));

      const jobs = await pool.query(
        'SELECT id FROM ocr_jobs WHERE establishment_id = $1',
        [establishment.id],
      );
      expect(jobs.rows).toHaveLength(0);
    });
  });

  describe('GET /api/v1/partner/establishments/:id/media - List Media', () => {
    test('should list all media for establishment', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('photo 1'), 'photo1.jpg')
        .expect(201);

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('photo 2'), 'photo2.jpg')
        .expect(201);

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('menu 1'), 'menu1.jpg')
        .expect(201);

      const response = await request(app)
        .get(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      expect(response.body.data).toHaveLength(3);
    });

    test('should filter media by type', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('interior'), 'interior.jpg')
        .expect(201);

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'menu')
        .attach('file', Buffer.from('menu'), 'menu.jpg')
        .expect(201);

      const interiorResponse = await request(app)
        .get(`/api/v1/partner/establishments/${establishment.id}/media?type=interior`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      expect(interiorResponse.body.data).toHaveLength(1);
      expect(interiorResponse.body.data[0].type).toBe('interior');

      const menuResponse = await request(app)
        .get(`/api/v1/partner/establishments/${establishment.id}/media?type=menu`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      expect(menuResponse.body.data).toHaveLength(1);
      expect(menuResponse.body.data[0].type).toBe('menu');
    });

    test('should return empty array for establishment with no media', async () => {
      const response = await request(app)
        .get(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      expect(response.body.data).toHaveLength(0);
    });

    test('should reject access to other partner\'s media', async () => {
      const otherPartner = await createPartnerAndGetToken();

      await request(app)
        .get(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${otherPartner.token}`)
        .expect(404);
    });
  });

  describe('Primary Photo Management', () => {
    test('should set photo as primary on upload', async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('primary photo'), 'primary.jpg')
        .expect(201);

      expect(response.body.data.is_primary).toBe(true);
    });

    test('should have only one primary photo', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('first primary'), 'first.jpg')
        .expect(201);

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('second primary'), 'second.jpg')
        .expect(201);

      const result = await pool.query(
        'SELECT COUNT(*) as count FROM establishment_media WHERE establishment_id = $1 AND is_primary = true',
        [establishment.id]
      );

      expect(parseInt(result.rows[0].count)).toBe(1);
    });

    test('should update primary photo when existing primary is deleted', async () => {
      const first = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('first'), 'first.jpg')
        .expect(201);

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('second'), 'second.jpg')
        .expect(201);

      await request(app)
        .delete(`/api/v1/partner/establishments/${establishment.id}/media/${first.body.data.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      const result = await pool.query(
        'SELECT COUNT(*) as count FROM establishment_media WHERE establishment_id = $1 AND is_primary = true',
        [establishment.id]
      );

      expect(parseInt(result.rows[0].count)).toBe(1);
    });

    test('should sync primary_image_url on upload with is_primary=true', async () => {
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('primary photo'), 'primary.jpg')
        .expect(201);

      const estResult = await pool.query(
        'SELECT primary_image_url FROM establishments WHERE id = $1',
        [establishment.id]
      );

      expect(estResult.rows[0].primary_image_url).toBeTruthy();
      expect(estResult.rows[0].primary_image_url).toContain('cloudinary.com');
    });

    test('should update primary_image_url when primary changes via update', async () => {
      // Upload first as primary
      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('first'), 'first.jpg')
        .expect(201);

      // Upload second (not primary)
      const second = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('second'), 'second.jpg')
        .expect(201);

      // Set second as primary via update
      await request(app)
        .put(`/api/v1/partner/establishments/${establishment.id}/media/${second.body.data.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .send({ is_primary: true })
        .expect(200);

      const estAfter = await pool.query(
        'SELECT primary_image_url FROM establishments WHERE id = $1',
        [establishment.id]
      );

      // primary_image_url should still be set (synced to new primary)
      expect(estAfter.rows[0].primary_image_url).toBeTruthy();
      expect(estAfter.rows[0].primary_image_url).toContain('cloudinary.com');
    });

    test('should update primary_image_url when primary is deleted and auto-promoted', async () => {
      // Upload first as primary, second as non-primary
      const first = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('first'), 'first.jpg')
        .expect(201);

      await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('second'), 'second.jpg')
        .expect(201);

      // Delete primary
      await request(app)
        .delete(`/api/v1/partner/establishments/${establishment.id}/media/${first.body.data.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      // primary_image_url should be synced to the auto-promoted photo
      const estResult = await pool.query(
        'SELECT primary_image_url FROM establishments WHERE id = $1',
        [establishment.id]
      );

      expect(estResult.rows[0].primary_image_url).toBeTruthy();
      expect(estResult.rows[0].primary_image_url).toContain('cloudinary.com');
    });

    test('should clear primary_image_url when last photo is deleted', async () => {
      // Upload single primary photo
      const photo = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('is_primary', 'true')
        .attach('file', Buffer.from('only photo'), 'only.jpg')
        .expect(201);

      // Delete it
      await request(app)
        .delete(`/api/v1/partner/establishments/${establishment.id}/media/${photo.body.data.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      // primary_image_url should be null
      const estResult = await pool.query(
        'SELECT primary_image_url FROM establishments WHERE id = $1',
        [establishment.id]
      );

      expect(estResult.rows[0].primary_image_url).toBeNull();
    });
  });

  describe('PUT /api/v1/partner/establishments/:id/media/:mediaId - Update Media', () => {
    let media;

    beforeEach(async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .field('caption', 'Original caption')
        .attach('file', Buffer.from('test'), 'test.jpg')
        .expect(201);

      media = response.body.data;
    });

    test('should update caption', async () => {
      const response = await request(app)
        .put(`/api/v1/partner/establishments/${establishment.id}/media/${media.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .send({ caption: 'Updated caption' })
        .expect(200);

      expect(response.body.data.caption).toBe('Updated caption');
    });

    test('should update position for reordering', async () => {
      const response = await request(app)
        .put(`/api/v1/partner/establishments/${establishment.id}/media/${media.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .send({ position: 5 })
        .expect(200);

      expect(response.body.data.position).toBe(5);
    });

    test('should update is_primary flag', async () => {
      const response = await request(app)
        .put(`/api/v1/partner/establishments/${establishment.id}/media/${media.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .send({ is_primary: true })
        .expect(200);

      expect(response.body.data.is_primary).toBe(true);
    });

    test('should reject update to other partner\'s media — through their card and through one\'s own', async () => {
      // Two doors to another partner's photo: name their card (the card
      // ownership check refuses), or name one's own card with their media id
      // (only the media-belongs-to-this-card check refuses).
      const otherPartner = await createPartnerAndGetToken();
      const ownCard = await createTestEstablishment(otherPartner.partner.id);

      const statuses = {};
      for (const [door, cardId] of [['their card', establishment.id], ['own card', ownCard.id]]) {
        statuses[door] = (await request(app)
          .put(`/api/v1/partner/establishments/${cardId}/media/${media.id}`)
          .set('Authorization', `Bearer ${otherPartner.token}`)
          .send({ caption: 'Hacked' })).status;
      }
      expect(statuses).toEqual({ 'their card': 404, 'own card': 404 });

      const result = await pool.query('SELECT caption FROM establishment_media WHERE id = $1', [media.id]);
      expect(result.rows[0].caption).toBe('Original caption');
    });
  });

  describe('DELETE /api/v1/partner/establishments/:id/media/:mediaId - Delete Media', () => {
    let media;

    beforeEach(async () => {
      const response = await request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('test'), 'test.jpg')
        .expect(201);

      media = response.body.data;
    });

    test('should delete media successfully', async () => {
      // The service destroys the file only when the asset lies in a folder the
      // card holds (the mock says so here) and nothing else references it; the
      // real check runs unmocked in cloudinary-asset-ownership.test.js and
      // media-ownership-after-transfer.test.js.
      cloudinary.isOwnedAsset.mockReturnValue(true);

      await request(app)
        .delete(`/api/v1/partner/establishments/${establishment.id}/media/${media.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      const result = await pool.query(
        'SELECT * FROM establishment_media WHERE id = $1',
        [media.id]
      );
      expect(result.rows).toHaveLength(0);

      // The service names the folders the asset may lie in — this card's and the
      // partner's own uploads; the real deleteImage refuses anything outside them
      // (cloudinary-asset-ownership.test.js exercises it unmocked).
      expect(cloudinary.deleteImage).toHaveBeenCalledTimes(1);
      expect(cloudinary.deleteImage).toHaveBeenCalledWith('test-public-id', [
        `establishments/${establishment.id}/`,
        `establishments/temp/${partner.id}/`,
      ]);
    });

    test('should delete from database even if Cloudinary fails', async () => {
      // The failure must be on the path: without an owned asset the service
      // never calls deleteImage, and the rejection below would never fire.
      cloudinary.isOwnedAsset.mockReturnValue(true);
      cloudinary.deleteImage.mockRejectedValueOnce(new Error('Cloudinary error'));

      await request(app)
        .delete(`/api/v1/partner/establishments/${establishment.id}/media/${media.id}`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(200);

      expect(cloudinary.deleteImage).toHaveBeenCalledTimes(1);
      const result = await pool.query(
        'SELECT * FROM establishment_media WHERE id = $1',
        [media.id]
      );
      expect(result.rows).toHaveLength(0);
    });

    test('should reject deletion of other partner\'s media — through their card and through one\'s own', async () => {
      // Same two doors as for the update: the second is held only by the
      // media-belongs-to-this-card check (the row is deleted by id alone).
      const otherPartner = await createPartnerAndGetToken();
      const ownCard = await createTestEstablishment(otherPartner.partner.id);

      const statuses = {};
      for (const [door, cardId] of [['their card', establishment.id], ['own card', ownCard.id]]) {
        statuses[door] = (await request(app)
          .delete(`/api/v1/partner/establishments/${cardId}/media/${media.id}`)
          .set('Authorization', `Bearer ${otherPartner.token}`)).status;
      }
      expect(statuses).toEqual({ 'their card': 404, 'own card': 404 });

      const result = await pool.query(
        'SELECT * FROM establishment_media WHERE id = $1',
        [media.id]
      );
      expect(result.rows).toHaveLength(1);
    });

    test('should return 404 for non-existent media', async () => {
      await request(app)
        .delete(`/api/v1/partner/establishments/${establishment.id}/media/00000000-0000-0000-0000-000000000000`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .expect(404);
    });
  });
});

describe('Media System - Edge Cases', () => {
  let partner;
  let partnerToken;
  let establishment;

  beforeEach(async () => {
    const partnerData = await createPartnerAndGetToken();
    partner = partnerData.partner;
    partnerToken = partnerData.token;

    establishment = await createTestEstablishment(partner.id);
  });

  test('should handle concurrent uploads correctly', async () => {
    const uploads = [
      request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('photo 1'), 'photo1.jpg'),

      request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('photo 2'), 'photo2.jpg'),

      request(app)
        .post(`/api/v1/partner/establishments/${establishment.id}/media`)
        .set('Authorization', `Bearer ${partnerToken}`)
        .field('type', 'interior')
        .attach('file', Buffer.from('photo 3'), 'photo3.jpg'),
    ];

    const results = await Promise.all(uploads);

    results.forEach(response => {
      expect(response.status).toBe(201);
    });

    const mediaList = await request(app)
      .get(`/api/v1/partner/establishments/${establishment.id}/media`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .expect(200);

    expect(mediaList.body.data).toHaveLength(3);
  });

  test('should handle rapid upload and delete', async () => {
    const upload = await request(app)
      .post(`/api/v1/partner/establishments/${establishment.id}/media`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .field('type', 'interior')
      .attach('file', Buffer.from('test'), 'test.jpg')
      .expect(201);

    const mediaId = upload.body.data.id;

    await request(app)
      .delete(`/api/v1/partner/establishments/${establishment.id}/media/${mediaId}`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .expect(200);

    const result = await pool.query(
      'SELECT * FROM establishment_media WHERE id = $1',
      [mediaId]
    );
    expect(result.rows).toHaveLength(0);
  });

  test('should handle caption with special characters', async () => {
    const response = await request(app)
      .post(`/api/v1/partner/establishments/${establishment.id}/media`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .field('type', 'interior')
      .field('caption', 'Интерьер ресторана: главный зал! @#$%^&*()')
      .attach('file', Buffer.from('test'), 'test.jpg')
      .expect(201);

    expect(response.body.data.caption).toBe('Интерьер ресторана: главный зал! @#$%^&*()');
  });

  test('should handle maximum length caption', async () => {
    const maxCaption = 'А'.repeat(255);

    const response = await request(app)
      .post(`/api/v1/partner/establishments/${establishment.id}/media`)
      .set('Authorization', `Bearer ${partnerToken}`)
      .field('type', 'interior')
      .field('caption', maxCaption)
      .attach('file', Buffer.from('test'), 'test.jpg')
      .expect(201);

    expect(response.body.data.caption).toBe(maxCaption);
  });
});
