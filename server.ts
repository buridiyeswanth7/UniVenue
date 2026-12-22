import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { uniVenueStore } from './serverStore.ts';
import { analyzePersonalScheduleInput } from './serverScheduleAnalyzer.ts';
import type { AuthUser } from './src/types/campus.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

const ALLOWED_MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil((MAX_FILE_BYTES * 4) / 3) + 128;
const ALLOWED_MIME_SET = new Set(Object.values(ALLOWED_MIME_TYPES));

function extractBearerToken(req: Request): string {
  const header = String(req.headers.authorization ?? '').trim();
  if (header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  return '';
}

function requireAuth(req: Request, res: Response): AuthUser | null {
  const user = uniVenueStore.getSessionUser(extractBearerToken(req));
  if (!user) {
    res.status(401).json({ error: 'Please sign in to continue.' });
    return null;
  }
  return user;
}

function requireAdmin(req: Request, res: Response): AuthUser | null {
  const user = requireAuth(req, res);
  if (!user) return null;
  if (user.role !== 'admin') {
    res.status(403).json({ error: 'Admin access is required for this action.' });
    return null;
  }
  return user;
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'univenue-campus' } },
  });
}

function resolveValidatedMime(fileName: string, rawMime: string): string | null {
  const ext = path.extname(fileName).toLowerCase();
  const mappedMime = ALLOWED_MIME_TYPES[ext];
  if (!mappedMime) return null;
  const normalizedRaw = rawMime.trim().toLowerCase();
  if (normalizedRaw && ALLOWED_MIME_SET.has(normalizedRaw) && normalizedRaw !== mappedMime) {
    return null;
  }
  return mappedMime;
}

function formatApiError(err: unknown): { status: number; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const lower = rawMessage.toLowerCase();

  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      message: 'The Gemini API key could not authorize this request. Please verify it in Settings > Secrets.',
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return {
      status: 429,
      message: 'API quota limit reached for document analysis. Please wait a moment or check your billing tier.',
    };
  }
  if (lower.includes('unsupported') && (lower.includes('mime') || lower.includes('type') || lower.includes('format'))) {
    return {
      status: 400,
      message: `This file format was rejected by the document processor: ${rawMessage}`,
    };
  }
  if (lower.includes('400') || lower.includes('invalid_argument')) {
    return {
      status: 400,
      message: `The uploaded document could not be processed: ${rawMessage}`,
    };
  }
  return {
    status: 500,
    message: `Document analysis failed: ${rawMessage}`,
  };
}

function parseJsonSafely<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(unfenced) as T;
}

interface AnalyzeRequestBody {
  fileName?: unknown;
  mimeType?: unknown;
  dataBase64?: unknown;
  mode?: unknown;
  question?: unknown;
  venueNames?: unknown;
  defaultDate?: unknown;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '24mb' }));

// ======================== HEALTH & AUTH ========================

app.get('/api/health', (_req: Request, res: Response) => {
  res.json(uniVenueStore.getHealth());
});

app.get('/api/auth/status', (_req: Request, res: Response) => {
  res.json(uniVenueStore.getAuthStatus());
});

app.post('/api/auth/setup-admin', (req: Request, res: Response) => {
  const result = uniVenueStore.setupAdmin((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/register', async (req: Request, res: Response) => {
  const result = await uniVenueStore.register((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/verify-otp', (req: Request, res: Response) => {
  const result = uniVenueStore.verifyOtp((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/resend-otp', async (req: Request, res: Response) => {
  const result = await uniVenueStore.resendOtp((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/login', async (req: Request, res: Response) => {
  const result = await uniVenueStore.login((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/verify-login-otp', (req: Request, res: Response) => {
  const result = uniVenueStore.verifyLoginOtp((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/resend-login-otp', async (req: Request, res: Response) => {
  const result = await uniVenueStore.resendLoginOtp((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/viewer-login', (req: Request, res: Response) => {
  const result = uniVenueStore.viewerLogin((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  uniVenueStore.logout(extractBearerToken(req));
  res.json({ ok: true });
});

app.get('/api/auth/me', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json({ user });
});

app.patch('/api/auth/me/notifications', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const updated = uniVenueStore.updateNotifyEmail(user.id, Boolean(body.notifyEmail));
  res.json({ user: updated });
});

app.post('/api/auth/forgot-password', async (req: Request, res: Response) => {
  const result = await uniVenueStore.forgotPassword((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.post('/api/auth/reset-password', (req: Request, res: Response) => {
  const result = uniVenueStore.resetPassword((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

// ======================== PROTECTED DATA ========================

app.get('/api/bootstrap', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(uniVenueStore.getBootstrap(user));
});

app.get('/api/notifications', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(uniVenueStore.getNotifications(user));
});

app.get('/api/my-schedule', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(uniVenueStore.getPersonalSchedules(user));
});

app.post('/api/my-schedule', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const result = uniVenueStore.createPersonalSchedule((req.body ?? {}) as Record<string, unknown>, user);
  res.status(result.status).json(result.body);
});

app.delete('/api/my-schedule/:itemId', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const result = uniVenueStore.deletePersonalSchedule(String(req.params.itemId ?? ''), user);
  res.status(result.status).json(result.body);
});

app.post('/api/my-schedule/analyze', async (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim().slice(0, 260) : '';
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().slice(0, 140) : '';
  const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
  const pastedText = typeof body.pastedText === 'string' ? body.pastedText.trim().slice(0, 20000) : '';
  const defaultDate =
    typeof body.defaultDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.defaultDate)
      ? body.defaultDate
      : new Date().toISOString().slice(0, 10);

  if (!dataBase64 && !pastedText) {
    res.status(400).json({ error: 'Upload a photo/file or type a few topics to analyze.' });
    return;
  }
  if (dataBase64 && dataBase64.length > MAX_BASE64_LENGTH) {
    res.status(400).json({ error: 'File exceeds the 15 MB upload limit.' });
    return;
  }

  try {
    const { venues } = uniVenueStore.getVenues();
    const result = await analyzePersonalScheduleInput({
      fileName,
      mimeType,
      dataBase64,
      pastedText,
      defaultDate,
      venues,
    });
    res.json(result);
  } catch (err) {
    console.error('[my-schedule/analyze]', err);
    res.status(500).json({ error: 'Could not read that file. Try pasting your topics below.' });
  }
});

app.get('/api/venues', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(uniVenueStore.getVenues());
});

app.post('/api/venues', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.createVenue((req.body ?? {}) as Record<string, unknown>);
  res.status(result.status).json(result.body);
});

app.delete('/api/venues/:venueId', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.deleteVenue(String(req.params.venueId ?? ''));
  res.status(result.status).json(result.body);
});

app.put('/api/venues/:venueId/hold', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const result = uniVenueStore.holdRoom(String(req.params.venueId ?? ''), String(body.reason ?? ''));
  res.status(result.status).json(result.body);
});

app.delete('/api/venues/:venueId/hold', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.reopenRoom(String(req.params.venueId ?? ''));
  res.status(result.status).json(result.body);
});

app.get('/api/bookings', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(
    uniVenueStore.getBookings(user, {
      date: typeof req.query.date === 'string' ? req.query.date.trim() : undefined,
      status: typeof req.query.status === 'string' ? req.query.status.trim() : undefined,
      venueId: typeof req.query.venueId === 'string' ? req.query.venueId.trim() : undefined,
    })
  );
});

app.post('/api/bookings', (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const result = uniVenueStore.createBooking((req.body ?? {}) as Record<string, unknown>, user);
  res.status(result.status).json(result.body);
});

app.post('/api/bookings/approve-all', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.approveAllPending();
  res.status(result.status).json(result.body);
});

app.put('/api/bookings/:bookingId', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.updateBooking(
    String(req.params.bookingId ?? ''),
    (req.body ?? {}) as Record<string, unknown>
  );
  res.status(result.status).json(result.body);
});

app.patch('/api/bookings/:bookingId/status', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const result = uniVenueStore.updateStatus(String(req.params.bookingId ?? ''), String(body.status ?? ''));
  res.status(result.status).json(result.body);
});

app.delete('/api/bookings/:bookingId', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.deleteBooking(String(req.params.bookingId ?? ''));
  res.status(result.status).json(result.body);
});

app.get('/api/activity', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  res.json(uniVenueStore.getActivity());
});

app.delete('/api/activity', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  res.json(uniVenueStore.clearActivity());
});

// ======================== ADMIN USERS ========================

app.get('/api/users', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  res.json(uniVenueStore.listUsers());
});

app.patch('/api/users/:userId/verify', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.verifyUser(String(req.params.userId ?? ''));
  res.status(result.status).json(result.body);
});

app.patch('/api/users/:userId/role', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const result = uniVenueStore.updateUserRole(
    String(req.params.userId ?? ''),
    String(body.role ?? ''),
    admin.id
  );
  res.status(result.status).json(result.body);
});

app.delete('/api/users/:userId', (req: Request, res: Response) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const result = uniVenueStore.deleteUser(String(req.params.userId ?? ''), admin.id);
  res.status(result.status).json(result.body);
});

// ======================== DOCUMENT ANALYZER ========================

app.post('/api/analyze-document', async (req: Request, res: Response) => {
  const user = requireAuth(req, res);
  if (!user) return;

  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'File helper is turned off because no AI key is added in .env.',
    });
    return;
  }

  const body = (req.body ?? {}) as AnalyzeRequestBody;
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
  const rawMime = typeof body.mimeType === 'string' ? body.mimeType : '';
  const rawBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
  const mode = typeof body.mode === 'string' ? body.mode : '';
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  const defaultDate =
    typeof body.defaultDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.defaultDate)
      ? body.defaultDate
      : new Date().toISOString().slice(0, 10);

  const venueNames = Array.isArray(body.venueNames)
    ? body.venueNames
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .slice(0, 30)
        .map((v) => v.trim().slice(0, 120))
    : [];

  if (!fileName || fileName.length > 260) {
    res.status(400).json({ error: 'A valid file name is required.' });
    return;
  }

  const validatedMime = resolveValidatedMime(fileName, rawMime);
  if (!validatedMime) {
    res.status(400).json({
      error: 'Unsupported file type. Upload a PDF (.pdf), Word (.docx), Excel (.xlsx), or PowerPoint (.pptx) document.',
    });
    return;
  }

  if (!rawBase64 || rawBase64.length > MAX_BASE64_LENGTH) {
    res.status(400).json({ error: 'File data is missing or exceeds the 15 MB upload limit.' });
    return;
  }

  const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/, '');
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(cleanedBase64)) {
    res.status(400).json({ error: 'Uploaded file payload is not valid base64 data.' });
    return;
  }

  if (mode !== 'summary' && mode !== 'extract' && mode !== 'qa') {
    res.status(400).json({ error: 'Invalid analysis mode. Choose summary, extract, or qa.' });
    return;
  }

  if (mode === 'qa' && (!question || question.length > 2000)) {
    res.status(400).json({ error: 'Enter a question (up to 2,000 characters) grounded in the document.' });
    return;
  }

  try {
    if (mode === 'summary') {
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You are a careful university campus facilities analyst. Summarize the uploaded document accurately and concisely using only facts present in the file. Never invent dates, rooms, or counts.',
        input: [
          { type: 'document', mime_type: validatedMime, data: cleanedBase64 },
          {
            type: 'text',
            text: `Summarize the uploaded file "${fileName}" for campus venue coordinators. Extract key points, action items, any dates mentioned, and any venues/rooms/halls mentioned.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              overview: { type: 'string' },
              keyPoints: { type: 'array', items: { type: 'string' } },
              actionItems: { type: 'array', items: { type: 'string' } },
              datesMentioned: { type: 'array', items: { type: 'string' } },
              venuesMentioned: { type: 'array', items: { type: 'string' } },
            },
            required: ['overview', 'keyPoints', 'actionItems', 'datesMentioned', 'venuesMentioned'],
          },
        },
      });

      const parsed = parseJsonSafely(interaction.output_text, {
        overview: 'Summary completed, but no structured text was returned.',
        keyPoints: [],
        actionItems: [],
        datesMentioned: [],
        venuesMentioned: [],
      });
      res.json({ mode: 'summary', fileName, ...parsed });
      return;
    }

    if (mode === 'extract') {
      const venueCatalogText = venueNames.length > 0 ? `Known campus venues for matching: ${venueNames.join(', ')}.` : '';
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You extract structured campus venue booking requests from uploaded schedules, circulars, spreadsheets, or slide decks. Return only events clearly referenced in the file. Use 24-hour HH:MM times and YYYY-MM-DD dates.',
        input: [
          { type: 'document', mime_type: validatedMime, data: cleanedBase64 },
          {
            type: 'text',
            text: `Extract every scheduled event, seminar, meeting, or venue reservation found in "${fileName}". ${venueCatalogText} If a date is omitted or relative, reference ${defaultDate}.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string' },
              bookings: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    venueName: { type: 'string' },
                    department: { type: 'string' },
                    organizer: { type: 'string' },
                    date: { type: 'string' },
                    startTime: { type: 'string' },
                    endTime: { type: 'string' },
                    attendees: { type: 'integer' },
                    purpose: { type: 'string' },
                  },
                  required: ['title', 'venueName', 'department', 'organizer', 'date', 'startTime', 'endTime', 'attendees', 'purpose'],
                },
              },
            },
            required: ['summary', 'bookings'],
          },
        },
      });

      const parsed = parseJsonSafely<{ summary: string; bookings: unknown[] }>(
        interaction.output_text,
        { summary: 'No structured bookings found.', bookings: [] }
      );
      res.json({
        mode: 'extract',
        fileName,
        summary: parsed.summary ?? '',
        bookings: Array.isArray(parsed.bookings) ? parsed.bookings.slice(0, 50) : [],
      });
      return;
    }

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      store: false,
      system_instruction:
        'You answer questions strictly grounded in the uploaded campus document. If the answer is not stated in the file, say so plainly.',
      input: [
        { type: 'document', mime_type: validatedMime, data: cleanedBase64 },
        { type: 'text', text: `Question about "${fileName}": ${question}` },
      ],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
            citations: { type: 'array', items: { type: 'string' } },
          },
          required: ['answer', 'citations'],
        },
      },
    });

    const parsed = parseJsonSafely(interaction.output_text, {
      answer: 'The document did not yield an answer.',
      citations: [],
    });
    res.json({
      mode: 'qa',
      fileName,
      question,
      answer: parsed.answer,
      citations: Array.isArray(parsed.citations) ? parsed.citations.slice(0, 6) : [],
    });
  } catch (err) {
    const formatted = formatApiError(err);
    console.error('[analyze-document]', err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

async function startServer() {
  const publicDir = path.resolve(__dirname, 'public');
  const imagesDir = path.join(publicDir, 'images');

  if (fs.existsSync(imagesDir)) {
    app.use('/src/assets/images', express.static(imagesDir, { maxAge: '7d' }));
  }

  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir, { index: 'index.html' }));
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found' });
        return;
      }
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  } else {
    app.get('*', (_req: Request, res: Response) => {
      res.status(503).json({
        error: 'Frontend public directory not found. Run npm run build first.',
      });
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`UniVenue Node server running on http://localhost:${PORT}`);
    uniVenueStore.checkUpcomingReminders();
    const reminderInterval = setInterval(() => {
      try {
        uniVenueStore.checkUpcomingReminders();
      } catch (err) {
        console.error('[reminder-check]', err);
      }
    }, 20_000);
    reminderInterval.unref?.();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
