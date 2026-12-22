import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActivityNote,
  AppNotification,
  AuthUser,
  Booking,
  BookingStatus,
  EquipmentItem,
  PanelRole,
  PersonalScheduleItem,
  PersonalScheduleType,
  RoomMaintenanceMap,
  Venue,
  VenueCategory,
} from './src/types/campus.ts';
import { CAMPUS_VENUES } from './src/data/seedData.ts';
import {
  DAY_END_MIN,
  DAY_START_MIN,
  buildWeeklyDates,
  findConflicts,
  timeToMinutes,
} from './src/utils/scheduling.ts';
import {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  generateOtp,
  generateSessionToken,
  hashOtp,
  hashPassword,
  hashToken,
  getSmtpIssue,
  isSmtpConfigured,
  isValidEmail,
  normalizeEmail,
  sendBookingNotificationEmails,
  sendOtpEmail,
  validatePasswordStrength,
  verifyOtpHash,
  verifyPassword,
} from './serverAuth.ts';

interface StoredUser extends AuthUser {
  passwordHash: string;
}

interface StoredSession {
  tokenHash: string;
  userId: string;
  expiresTs: number;
}

interface StoredOtp {
  id: string;
  email: string;
  purpose: 'verify' | 'reset' | 'admin_login';
  saltHex: string;
  codeHash: string;
  attempts: number;
  expiresTs: number;
  createdTs: number;
}

interface StoredBooking extends Booking {
  createdByUserId?: string;
}

interface PersistedState {
  users: StoredUser[];
  sessions: StoredSession[];
  otps: StoredOtp[];
  venues: Venue[];
  bookings: StoredBooking[];
  closedRooms: RoomMaintenanceMap;
  activityNotes: ActivityNote[];
  notifications: AppNotification[];
  reminderKeys: string[];
  personalSchedules: PersonalScheduleItem[];
}

const ALLOWED_PERSONAL_TYPES = new Set<PersonalScheduleType>([
  'Period',
  'Lab',
  'Library',
  'Event',
]);

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'univenue_store.json');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_STATUSES = new Set<BookingStatus>(['Confirmed', 'Pending', 'Cancelled']);
const ALLOWED_CATEGORIES = new Set<VenueCategory>([
  'Auditorium',
  'Seminar Hall',
  'Meeting Room',
  'Lab & Studio',
]);
const ALLOWED_EQUIPMENT = new Set<EquipmentItem>([
  '4K Projector',
  'Dual Screens',
  'Video Conferencing',
  'Wireless Mics',
  'Acoustic Paneling',
  'Smart Whiteboard',
  'Stage Lighting',
  'Lecture Recording',
  'High-Speed Wi-Fi',
]);

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

function isDocHelperEnabled(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function getLocalDateKey(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatReadableTime(hhmm: string): string {
  const mins = timeToMinutes(hhmm);
  if (Number.isNaN(mins)) return hhmm;
  const h24 = Math.floor(mins / 60);
  const m = String(mins % 60).padStart(2, '0');
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m} ${suffix}`;
}

function createInitialState(): PersistedState {
  return {
    users: [],
    sessions: [],
    otps: [],
    venues: CAMPUS_VENUES,
    bookings: [], // Zero demo bookings
    closedRooms: {},
    activityNotes: [], // Zero fake activity entries
    notifications: [],
    reminderKeys: [],
    personalSchedules: [],
  };
}

function readState(): PersistedState {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) as Partial<PersistedState>;
      if (Array.isArray(parsed.venues)) {
        return {
          users: Array.isArray(parsed.users) ? parsed.users : [],
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
          otps: Array.isArray(parsed.otps) ? parsed.otps : [],
          venues: parsed.venues,
          bookings: Array.isArray(parsed.bookings) ? parsed.bookings : [],
          closedRooms: parsed.closedRooms && typeof parsed.closedRooms === 'object' ? parsed.closedRooms : {},
          activityNotes: Array.isArray(parsed.activityNotes) ? parsed.activityNotes : [],
          notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
          reminderKeys: Array.isArray(parsed.reminderKeys) ? parsed.reminderKeys : [],
          personalSchedules: Array.isArray(parsed.personalSchedules) ? parsed.personalSchedules : [],
        };
      }
    }
  } catch {
    // Re-initialize below if unreadable
  }
  const initial = createInitialState();
  writeState(initial);
  return initial;
}

function writeState(state: PersistedState): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpPath = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function toPublicUser(u: StoredUser): AuthUser {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    department: u.department,
    role: u.role,
    emailVerified: u.emailVerified,
    notifyEmail: u.notifyEmail !== false,
    createdAt: u.createdAt,
  };
}

function pushActivity(state: PersistedState, action: string, details: string, byRole: PanelRole): void {
  const note: ActivityNote = {
    id: `act-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    action: action.slice(0, 120),
    details: details.slice(0, 400),
    time: nowTimeLabel(),
    byRole,
  };
  state.activityNotes = [note, ...state.activityNotes].slice(0, 100);
}

function filterNotificationsForUser(notifications: AppNotification[], user: AuthUser): AppNotification[] {
  return notifications.filter((n) => !n.targetUserId || n.targetUserId === user.id);
}

function sortPersonalSchedules(items: PersonalScheduleItem[]): PersonalScheduleItem[] {
  return [...items].sort((a, b) => {
    const dc = a.date.localeCompare(b.date);
    return dc !== 0 ? dc : a.startTime.localeCompare(b.startTime);
  });
}

function pushNotification(
  state: PersistedState,
  payload: {
    title: string;
    message: string;
    venueName: string;
    department: string;
    date: string;
    startTime: string;
    endTime: string;
    status: string;
    eventType: 'booked' | 'approved' | 'updated' | 'cancelled' | 'reminder';
    createdByName: string;
    extraRecipients?: string[];
    targetUserId?: string;
    onlyTargetRecipients?: boolean;
  }
): AppNotification {
  const subscribedEmails = payload.onlyTargetRecipients
    ? []
    : state.users
        .filter((u) => {
          if (u.notifyEmail === false) return false;
          if (payload.eventType === 'reminder') {
            return u.role === 'viewer' || u.role === 'admin';
          }
          return u.role === 'viewer';
        })
        .map((u) => u.email);
  const allRecipients = Array.from(
    new Set(
      [...subscribedEmails, ...(payload.extraRecipients ?? [])]
        .map((e) => normalizeEmail(e))
        .filter((e) => isValidEmail(e))
    )
  );
  const smtpReady = isSmtpConfigured();
  const notif: AppNotification = {
    id: `ntf-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    title: payload.title.slice(0, 140),
    message: payload.message.slice(0, 500),
    venueName: payload.venueName.slice(0, 120),
    department: payload.department.slice(0, 100),
    date: payload.date,
    startTime: payload.startTime,
    endTime: payload.endTime,
    status: payload.status,
    eventType: payload.eventType,
    createdByName: payload.createdByName.slice(0, 100),
    recipientCount: allRecipients.length,
    emailSentCount: 0,
    createdAt: new Date().toISOString(),
    createdTs: Date.now(),
    ...(payload.targetUserId ? { targetUserId: payload.targetUserId } : {}),
  };
  state.notifications = [notif, ...state.notifications].slice(0, 100);

  if (smtpReady && allRecipients.length > 0) {
    void sendBookingNotificationEmails({
      recipients: allRecipients,
      title: notif.title,
      message: notif.message,
      venueName: notif.venueName,
      department: notif.department,
      date: notif.date,
      startTime: notif.startTime,
      endTime: notif.endTime,
      status: notif.status,
    }).then((result) => {
      if (result.ok && result.sentCount > 0) {
        try {
          const latest = readState();
          const target = latest.notifications.find((n) => n.id === notif.id);
          if (target) {
            target.emailSentCount = result.sentCount;
            writeState(latest);
          }
        } catch {
          // Ignore post-send persistence race
        }
      }
    });
  }
  return notif;
}

function runReminderCheck(state: PersistedState, now = new Date()): boolean {
  const today = getLocalDateKey(now);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const seenKeys = new Set(state.reminderKeys);
  let changed = false;

  for (const booking of state.bookings) {
    if (booking.status === 'Cancelled') continue;
    if (booking.date !== today) continue;

    const startMin = timeToMinutes(booking.startTime);
    const endMin = timeToMinutes(booking.endTime);
    if (Number.isNaN(startMin) || Number.isNaN(endMin)) continue;

    const venueName = state.venues.find((v) => v.id === booking.venueId)?.name ?? booking.venueId;
    const creator = booking.createdByUserId
      ? state.users.find((u) => u.id === booking.createdByUserId)
      : undefined;
    const extraRecipients: string[] = [];
    if (booking.contactEmail && isValidEmail(booking.contactEmail)) {
      extraRecipients.push(booking.contactEmail);
    }
    if (creator && creator.notifyEmail !== false && isValidEmail(creator.email)) {
      extraRecipients.push(creator.email);
    }

    const minsToStart = startMin - currentMinutes;
    if (minsToStart > 0 && minsToStart <= 15) {
      const startKey = `${booking.id}:${booking.date}:${booking.startTime}:start15`;
      if (!seenKeys.has(startKey)) {
        seenKeys.add(startKey);
        state.reminderKeys.push(startKey);
        pushNotification(state, {
          title: `Starts in ${minsToStart} min: ${booking.title}`,
          message: `"${booking.title}" starts in ${minsToStart} minute${minsToStart === 1 ? '' : 's'} at ${venueName} (${formatReadableTime(booking.startTime)} – ${formatReadableTime(booking.endTime)}).`,
          venueName,
          department: booking.department,
          date: booking.date,
          startTime: booking.startTime,
          endTime: booking.endTime,
          status: booking.status,
          eventType: 'reminder',
          createdByName: 'Reminder',
          extraRecipients,
        });
        changed = true;
      }
    }

    const minsToEnd = endMin - currentMinutes;
    if (minsToEnd > 0 && minsToEnd <= 15) {
      const endKey = `${booking.id}:${booking.date}:${booking.endTime}:end15`;
      if (!seenKeys.has(endKey)) {
        seenKeys.add(endKey);
        state.reminderKeys.push(endKey);
        pushNotification(state, {
          title: `15-min alert (${minsToEnd} min left): ${booking.title}`,
          message: `Only ${minsToEnd} minute${minsToEnd === 1 ? '' : 's'} left for "${booking.title}" at ${venueName}. Ends at ${formatReadableTime(booking.endTime)}.`,
          venueName,
          department: booking.department,
          date: booking.date,
          startTime: booking.startTime,
          endTime: booking.endTime,
          status: booking.status,
          eventType: 'reminder',
          createdByName: 'Reminder',
          extraRecipients,
        });
        changed = true;
      }
    }
  }

  // Personal schedule reminders (Periods, Labs, Library, Events)
  for (const item of state.personalSchedules) {
    if (item.date !== today) continue;
    const owner = state.users.find((u) => u.id === item.userId);
    if (!owner) continue;
    const startMin = timeToMinutes(item.startTime);
    const endMin = timeToMinutes(item.endTime);
    if (Number.isNaN(startMin) || Number.isNaN(endMin)) continue;

    const placeText = [item.blockName, item.placeLabel].filter(Boolean).join(' · ') || 'Campus';
    const extraRecipients = owner.notifyEmail !== false && isValidEmail(owner.email) ? [owner.email] : [];

    const minsToStart = startMin - currentMinutes;
    if (minsToStart > 0 && minsToStart <= 15) {
      const startKey = `ps:${item.id}:${item.date}:${item.startTime}:start15`;
      if (!seenKeys.has(startKey)) {
        seenKeys.add(startKey);
        state.reminderKeys.push(startKey);
        pushNotification(state, {
          title: `${item.type} in ${minsToStart} min: ${item.title}`,
          message: `Go to ${placeText} now — "${item.title}" starts at ${formatReadableTime(item.startTime)}.`,
          venueName: placeText,
          department: owner.department,
          date: item.date,
          startTime: item.startTime,
          endTime: item.endTime,
          status: item.type,
          eventType: 'reminder',
          createdByName: 'My Schedule',
          extraRecipients,
          targetUserId: owner.id,
          onlyTargetRecipients: true,
        });
        changed = true;
      }
    }

    const minsToEnd = endMin - currentMinutes;
    if (minsToEnd > 0 && minsToEnd <= 15) {
      const endKey = `ps:${item.id}:${item.date}:${item.endTime}:end15`;
      if (!seenKeys.has(endKey)) {
        seenKeys.add(endKey);
        state.reminderKeys.push(endKey);
        pushNotification(state, {
          title: `${minsToEnd} min left: ${item.title}`,
          message: `Your ${item.type.toLowerCase()} "${item.title}" at ${placeText} ends at ${formatReadableTime(item.endTime)}.`,
          venueName: placeText,
          department: owner.department,
          date: item.date,
          startTime: item.startTime,
          endTime: item.endTime,
          status: item.type,
          eventType: 'reminder',
          createdByName: 'My Schedule',
          extraRecipients,
          targetUserId: owner.id,
          onlyTargetRecipients: true,
        });
        changed = true;
      }
    }
  }

  if (state.reminderKeys.length > 500) {
    state.reminderKeys = state.reminderKeys.slice(-500);
    changed = true;
  }
  return changed;
}

function sortBookings(bookings: Booking[]): Booking[] {
  return [...bookings].sort((a, b) => {
    const dc = a.date.localeCompare(b.date);
    return dc !== 0 ? dc : a.startTime.localeCompare(b.startTime);
  });
}

function sanitizeBookingsForUser(bookings: StoredBooking[], user: AuthUser): Booking[] {
  return sortBookings(
    bookings.map(({ createdByUserId, ...rest }) => ({
      ...rest,
      contactEmail:
        user.role === 'admin' || createdByUserId === user.id ? rest.contactEmail : '',
    }))
  );
}

function validateBooking(
  body: Record<string, unknown>,
  state: PersistedState,
  role: PanelRole,
  excludeId?: string
): {
  error?: string;
  normalized?: Omit<Booking, 'id' | 'createdAt'>;
  targetDates?: string[];
  conflicts?: Booking[];
} {
  const title = String(body.title ?? '').trim();
  if (!title) return { error: 'Event title is required.' };
  if (title.length > 100) return { error: 'Keep the event title under 100 characters.' };

  const venueId = String(body.venueId ?? '').trim();
  if (!state.venues.some((v) => v.id === venueId)) {
    return { error: 'Selected room does not exist.' };
  }

  const department = String(body.department ?? '').trim();
  if (!department || department.length > 100) return { error: 'Department name is required.' };

  const organizer = String(body.organizer ?? '').trim();
  if (!organizer || organizer.length > 100) return { error: 'Organizer name is required.' };

  const contactEmail = String(body.contactEmail ?? '').trim();
  if (contactEmail && (contactEmail.length > 150 || !EMAIL_RE.test(contactEmail))) {
    return { error: 'Enter a valid contact email address.' };
  }

  const date = String(body.date ?? '').trim();
  if (!DATE_RE.test(date)) return { error: 'Choose a valid date in YYYY-MM-DD format.' };

  const startTime = String(body.startTime ?? '').trim();
  const endTime = String(body.endTime ?? '').trim();
  const startMin = timeToMinutes(startTime);
  const endMin = timeToMinutes(endTime);
  if (Number.isNaN(startMin) || Number.isNaN(endMin)) {
    return { error: 'Start and end times must use HH:MM (24-hour) format.' };
  }
  if (endMin <= startMin) return { error: 'End time must be after start time.' };
  if (endMin - startMin < 30) return { error: 'Minimum booking duration is 30 minutes.' };
  if (startMin < DAY_START_MIN || endMin > DAY_END_MIN) {
    return { error: 'Bookings must fall between 8:00 AM and 8:00 PM.' };
  }

  const attendees = Number.parseInt(String(body.attendees ?? '0'), 10);
  if (!Number.isFinite(attendees) || attendees < 1 || attendees > 5000) {
    return { error: 'Enter at least 1 expected attendee.' };
  }

  const purpose = String(body.purpose ?? '').trim().slice(0, 600);
  const equipmentNotes = String(body.equipmentNotes ?? '').trim().slice(0, 400);
  const rawSource = String(body.source ?? 'Manual').trim();
  const source: Booking['source'] = rawSource === 'Document Import' ? 'Document Import' : 'Manual';

  const rawStatus = String(body.status ?? 'Pending').trim() as BookingStatus;
  const status: BookingStatus =
    role !== 'admin' ? 'Pending' : ALLOWED_STATUSES.has(rawStatus) ? rawStatus : 'Confirmed';

  if (status !== 'Cancelled' && state.closedRooms[venueId]) {
    return { error: `This room is currently on hold: ${state.closedRooms[venueId]}` };
  }

  const rawRepeat = Number.parseInt(String(body.repeatWeeks ?? '1'), 10);
  const repeatWeeks = Number.isFinite(rawRepeat) ? Math.max(1, Math.min(12, rawRepeat)) : 1;
  const targetDates = excludeId ? [date] : buildWeeklyDates(date, repeatWeeks);

  const conflicts: Booking[] = [];
  if (status !== 'Cancelled') {
    for (const d of targetDates) {
      conflicts.push(
        ...findConflicts({ id: excludeId, venueId, date: d, startTime, endTime }, state.bookings)
      );
    }
  }

  return {
    normalized: {
      title,
      venueId,
      department,
      organizer,
      contactEmail,
      date,
      startTime,
      endTime,
      attendees,
      status,
      purpose,
      ...(equipmentNotes ? { equipmentNotes } : {}),
      source,
    },
    targetDates,
    conflicts,
  };
}

export const uniVenueStore = {
  getHealth() {
    const state = readState();
    return {
      ok: true,
      app: 'UniVenue',
      backend: 'express-store',
      venues: state.venues.length,
      bookings: state.bookings.length,
      hasAdmin: state.users.some((u) => u.role === 'admin'),
      smtpConfigured: isSmtpConfigured(),
      docHelperEnabled: isDocHelperEnabled(),
    };
  },

  getAuthStatus() {
    const state = readState();
    return {
      hasAdmin: state.users.some((u) => u.role === 'admin'),
      smtpConfigured: isSmtpConfigured(),
      smtpIssue: getSmtpIssue(),
      docHelperEnabled: isDocHelperEnabled(),
    };
  },

  checkUpcomingReminders() {
    const state = readState();
    const changed = runReminderCheck(state);
    if (changed) writeState(state);
    return changed;
  },

  getSessionUser(rawToken: string): AuthUser | null {
    if (!rawToken) return null;
    const state = readState();
    const tokenHash = hashToken(rawToken);
    const current = nowSec();
    const session = state.sessions.find((s) => s.tokenHash === tokenHash && s.expiresTs > current);
    if (!session) return null;
    const user = state.users.find((u) => u.id === session.userId);
    return user ? toPublicUser(user) : null;
  },

  setupAdmin(body: Record<string, unknown>) {
    const name = String(body.name ?? '').trim();
    const email = normalizeEmail(body.email);
    const department = String(body.department ?? 'Academic Administration').trim() || 'Academic Administration';
    const password = String(body.password ?? '');

    if (!name || name.length > 100) return { status: 400, body: { error: 'Full name is required.' } };
    if (!isValidEmail(email)) return { status: 400, body: { error: 'Enter a valid email address.' } };
    const pwErr = validatePasswordStrength(password);
    if (pwErr) return { status: 400, body: { error: pwErr } };

    const state = readState();
    if (state.users.some((u) => u.role === 'admin')) {
      return { status: 403, body: { error: 'Admin account is already set up. Please sign in.' } };
    }
    if (state.users.some((u) => u.email === email)) {
      return { status: 409, body: { error: 'An account with this email already exists.' } };
    }

    const user: StoredUser = {
      id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      name,
      email,
      department,
      passwordHash: hashPassword(password),
      role: 'admin',
      emailVerified: true,
      createdAt: new Date().toISOString(),
    };
    state.users.push(user);

    const { rawToken, tokenHash } = generateSessionToken();
    state.sessions.push({ tokenHash, userId: user.id, expiresTs: nowSec() + SESSION_TTL_SECONDS });
    pushActivity(state, 'Admin Account Created', `Primary admin initialized (${email}).`, 'admin');
    writeState(state);
    return { status: 201, body: { token: rawToken, user: toPublicUser(user) } };
  },

  async register(body: Record<string, unknown>) {
    const name = String(body.name ?? '').trim();
    const email = normalizeEmail(body.email);
    const department = String(body.department ?? '').trim();
    const password = String(body.password ?? '');

    if (!name || name.length > 100) return { status: 400, body: { error: 'Full name is required.' } };
    if (!isValidEmail(email)) return { status: 400, body: { error: 'Enter a valid email address.' } };
    if (!department || department.length > 100) return { status: 400, body: { error: 'Select your department.' } };
    const pwErr = validatePasswordStrength(password);
    if (pwErr) return { status: 400, body: { error: pwErr } };

    const state = readState();
    if (state.users.some((u) => u.email === email)) {
      return { status: 409, body: { error: 'An account with this email already exists. Please sign in.' } };
    }

    const user: StoredUser = {
      id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      name,
      email,
      department,
      passwordHash: hashPassword(password),
      role: 'booker',
      emailVerified: false,
      notifyEmail: true,
      createdAt: new Date().toISOString(),
    };
    state.users.push(user);

    const code = generateOtp();
    const { saltHex, codeHash } = hashOtp(email, 'verify', code);
    const current = nowSec();
    state.otps = state.otps.filter((o) => !(o.email === email && o.purpose === 'verify'));
    state.otps.push({
      id: `otp-${crypto.randomBytes(5).toString('hex')}`,
      email,
      purpose: 'verify',
      saltHex,
      codeHash,
      attempts: 0,
      expiresTs: current + OTP_TTL_SECONDS,
      createdTs: current,
    });
    pushActivity(state, 'Venue Booker Registered', `${name} (${email}, ${department}) registered as Venue Booker.`, 'booker');
    writeState(state);

    const sent = await sendOtpEmail(email, code, 'verify', name);
    if (sent.ok) {
      return {
        status: 201,
        body: {
          email,
          otpSent: true,
          smtpConfigured: true,
          message: `A 6-digit verification code has been sent to ${email}.`,
        },
      };
    }

    return {
      status: 201,
      body: {
        email,
        otpSent: false,
        smtpConfigured: isSmtpConfigured(),
        message:
          sent.error ||
          'Account created. Ask your campus admin to verify your account, or configure SMTP email settings.',
      },
    };
  },

  verifyOtp(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    const code = String(body.code ?? '').trim();
    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return { status: 400, body: { error: 'Enter your email and the 6-digit verification code.' } };
    }

    const state = readState();
    const user = state.users.find((u) => u.email === email);
    if (!user) return { status: 404, body: { error: 'Account not found.' } };

    if (!user.emailVerified) {
      const otp = state.otps.find((o) => o.email === email && o.purpose === 'verify');
      if (!otp) return { status: 400, body: { error: 'No active verification code. Request a new code.' } };
      if (nowSec() > otp.expiresTs) {
        state.otps = state.otps.filter((o) => o.id !== otp.id);
        writeState(state);
        return { status: 400, body: { error: 'Verification code expired. Please request a new code.' } };
      }
      if (otp.attempts >= OTP_MAX_ATTEMPTS) {
        state.otps = state.otps.filter((o) => o.id !== otp.id);
        writeState(state);
        return { status: 429, body: { error: 'Too many failed attempts. Request a new code.' } };
      }
      if (!verifyOtpHash(email, 'verify', code, otp.saltHex, otp.codeHash)) {
        otp.attempts += 1;
        writeState(state);
        return { status: 400, body: { error: 'Invalid verification code. Please check and try again.' } };
      }
      user.emailVerified = true;
      state.otps = state.otps.filter((o) => !(o.email === email && o.purpose === 'verify'));
      pushActivity(state, 'Email Verified', `${user.name} (${email}) verified their email.`, 'viewer');
    }

    const { rawToken, tokenHash } = generateSessionToken();
    state.sessions.push({ tokenHash, userId: user.id, expiresTs: nowSec() + SESSION_TTL_SECONDS });
    writeState(state);
    return { status: 200, body: { token: rawToken, user: toPublicUser(user) } };
  },

  async resendOtp(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) return { status: 400, body: { error: 'Enter a valid email address.' } };
    if (!isSmtpConfigured()) {
      return {
        status: 503,
        body: {
          error:
            'Email OTP delivery is not configured on this server. Add SMTP settings in Settings > Secrets or ask the admin to verify your account.',
        },
      };
    }

    const state = readState();
    const user = state.users.find((u) => u.email === email);
    if (!user) return { status: 200, body: { message: 'If this account exists and is unverified, a code was sent.' } };
    if (user.emailVerified) return { status: 400, body: { error: 'This email is already verified. Please sign in.' } };

    const existing = state.otps.find((o) => o.email === email && o.purpose === 'verify');
    const current = nowSec();
    if (existing && current - existing.createdTs < OTP_RESEND_COOLDOWN_SECONDS) {
      return { status: 429, body: { error: 'Please wait 30 seconds before requesting another code.' } };
    }

    const code = generateOtp();
    const { saltHex, codeHash } = hashOtp(email, 'verify', code);
    state.otps = state.otps.filter((o) => !(o.email === email && o.purpose === 'verify'));
    state.otps.push({
      id: `otp-${crypto.randomBytes(5).toString('hex')}`,
      email,
      purpose: 'verify',
      saltHex,
      codeHash,
      attempts: 0,
      expiresTs: current + OTP_TTL_SECONDS,
      createdTs: current,
    });
    writeState(state);

    const sent = await sendOtpEmail(email, code, 'verify', user.name);
    if (!sent.ok) return { status: 500, body: { error: sent.error || 'Failed to send verification email.' } };
    return { status: 200, body: { otpSent: true, message: `New verification code sent to ${email}.` } };
  },

  async login(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    const password = String(body.password ?? '');
    const expectedPortal = String(body.portal ?? '').trim().toLowerCase();
    if (!isValidEmail(email) || !password) {
      return { status: 400, body: { error: 'Enter your email and password.' } };
    }

    const state = readState();
    const user = state.users.find((u) => u.email === email);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return { status: 401, body: { error: 'Incorrect email or password.' } };
    }
    if (expectedPortal === 'admin' && user.role !== 'admin') {
      return { status: 403, body: { error: 'This account does not have Admin privileges.' } };
    }
    if (expectedPortal === 'booker' && user.role !== 'booker' && user.role !== 'admin') {
      return { status: 403, body: { error: 'Use the Viewer tab to sign in with your email.' } };
    }
    if (!user.emailVerified) {
      return {
        status: 403,
        body: {
          error: 'Your email is not verified yet. Enter your OTP code or ask your campus admin to verify your account.',
          needsVerification: true,
          email: user.email,
          smtpConfigured: isSmtpConfigured(),
        },
      };
    }

    if (user.role === 'admin') {
      if (isSmtpConfigured()) {
        const code = generateOtp();
        const { saltHex, codeHash } = hashOtp(email, 'admin_login', code);
        const current = nowSec();
        state.otps = state.otps.filter((o) => !(o.email === email && o.purpose === 'admin_login'));
        state.otps.push({
          id: `otp-${crypto.randomBytes(5).toString('hex')}`,
          email,
          purpose: 'admin_login',
          saltHex,
          codeHash,
          attempts: 0,
          expiresTs: current + OTP_TTL_SECONDS,
          createdTs: current,
        });
        writeState(state);
        const sent = await sendOtpEmail(email, code, 'admin_login', user.name);
        if (!sent.ok) {
          return { status: 500, body: { error: sent.error || 'Failed to send Admin login OTP.' } };
        }
        return {
          status: 200,
          body: {
            requiresAdminOtp: true,
            email: user.email,
            smtpConfigured: true,
            message: `A 6-digit Admin login OTP has been sent to ${user.email}.`,
          },
        };
      }

      const current = nowSec();
      state.sessions = state.sessions.filter((s) => s.expiresTs > current);
      const { rawToken, tokenHash } = generateSessionToken();
      state.sessions.push({ tokenHash, userId: user.id, expiresTs: current + SESSION_TTL_SECONDS });
      writeState(state);
      return { status: 200, body: { token: rawToken, user: toPublicUser(user), otpSkippedSmtpMissing: true } };
    }

    const current = nowSec();
    state.sessions = state.sessions.filter((s) => s.expiresTs > current);
    const { rawToken, tokenHash } = generateSessionToken();
    state.sessions.push({ tokenHash, userId: user.id, expiresTs: current + SESSION_TTL_SECONDS });
    writeState(state);
    return { status: 200, body: { token: rawToken, user: toPublicUser(user) } };
  },

  verifyLoginOtp(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    const code = String(body.code ?? '').trim();
    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return { status: 400, body: { error: 'Enter your email and the 6-digit login OTP.' } };
    }
    const state = readState();
    const user = state.users.find((u) => u.email === email && u.role === 'admin');
    if (!user) return { status: 404, body: { error: 'Admin account not found.' } };
    const otp = state.otps.find((o) => o.email === email && (o.purpose as string) === 'admin_login');
    if (!otp) return { status: 400, body: { error: 'No active login OTP. Please sign in again.' } };
    if (nowSec() > otp.expiresTs) {
      state.otps = state.otps.filter((o) => o.id !== otp.id);
      writeState(state);
      return { status: 400, body: { error: 'Login OTP expired. Please sign in again.' } };
    }
    if (otp.attempts >= OTP_MAX_ATTEMPTS) {
      state.otps = state.otps.filter((o) => o.id !== otp.id);
      writeState(state);
      return { status: 429, body: { error: 'Too many invalid attempts. Please sign in again.' } };
    }
    if (!verifyOtpHash(email, 'admin_login', code, otp.saltHex, otp.codeHash)) {
      otp.attempts += 1;
      writeState(state);
      return { status: 400, body: { error: 'Invalid OTP code. Please check your inbox and try again.' } };
    }
    state.otps = state.otps.filter((o) => !(o.email === email && (o.purpose as string) === 'admin_login'));
    const current = nowSec();
    state.sessions = state.sessions.filter((s) => s.expiresTs > current);
    const { rawToken, tokenHash } = generateSessionToken();
    state.sessions.push({ tokenHash, userId: user.id, expiresTs: current + SESSION_TTL_SECONDS });
    pushActivity(state, 'Admin Signed In', `${user.email} signed in with Email OTP.`, 'admin');
    writeState(state);
    return { status: 200, body: { token: rawToken, user: toPublicUser(user) } };
  },

  async resendLoginOtp(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) return { status: 400, body: { error: 'Enter a valid email address.' } };
    if (!isSmtpConfigured()) return { status: 503, body: { error: 'SMTP email is not configured on this server.' } };
    const state = readState();
    const user = state.users.find((u) => u.email === email && u.role === 'admin');
    if (!user) return { status: 200, body: { message: 'If this Admin account exists, a new OTP was sent.' } };
    const existing = state.otps.find((o) => o.email === email && (o.purpose as string) === 'admin_login');
    const current = nowSec();
    if (existing && current - existing.createdTs < OTP_RESEND_COOLDOWN_SECONDS) {
      return { status: 429, body: { error: 'Please wait 30 seconds before requesting another OTP.' } };
    }
    const code = generateOtp();
    const { saltHex, codeHash } = hashOtp(email, 'admin_login', code);
    state.otps = state.otps.filter((o) => !(o.email === email && (o.purpose as string) === 'admin_login'));
    state.otps.push({
      id: `otp-${crypto.randomBytes(5).toString('hex')}`,
      email,
      purpose: 'admin_login' as 'verify',
      saltHex,
      codeHash,
      attempts: 0,
      expiresTs: current + OTP_TTL_SECONDS,
      createdTs: current,
    });
    writeState(state);
    const sent = await sendOtpEmail(email, code, 'admin_login', user.name);
    if (!sent.ok) return { status: 500, body: { error: sent.error || 'Failed to send OTP.' } };
    return { status: 200, body: { otpSent: true, message: `New Admin login OTP sent to ${email}.` } };
  },

  viewerLogin(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    const rawName = String(body.name ?? '').trim().slice(0, 100);
    const department = String(body.department ?? '').trim().slice(0, 100) || 'General Campus';
    if (!isValidEmail(email)) return { status: 400, body: { error: 'Enter a valid campus email address.' } };

    const state = readState();
    let user = state.users.find((u) => u.email === email);
    if (user) {
      if (user.role === 'admin' || user.role === 'booker') {
        return {
          status: 403,
          body: {
            error: 'This email is an Admin or Booker account. Please sign in from the Admin or Booker tab with your password.',
          },
        };
      }
    } else {
      const derivedName =
        rawName ||
        email
          .split('@')[0]
          .replace(/[._-]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase());
      user = {
        id: `usr-${crypto.randomBytes(6).toString('hex')}`,
        name: derivedName,
        email,
        department,
        passwordHash: hashPassword(`${crypto.randomBytes(24).toString('base64url')}9`),
        role: 'viewer',
        emailVerified: true,
        notifyEmail: true,
        createdAt: new Date().toISOString(),
      };
      state.users.push(user);
      pushActivity(state, 'Viewer Joined', `${user.name} (${email}) joined Viewer panel for updates.`, 'viewer');
    }

    const current = nowSec();
    state.sessions = state.sessions.filter((s) => s.expiresTs > current);
    const { rawToken, tokenHash } = generateSessionToken();
    state.sessions.push({ tokenHash, userId: user.id, expiresTs: current + SESSION_TTL_SECONDS });
    writeState(state);
    return { status: 200, body: { token: rawToken, user: toPublicUser(user) } };
  },

  updateNotifyEmail(userId: string, enabled: boolean) {
    const state = readState();
    const user = state.users.find((u) => u.id === userId);
    if (!user) return null;
    user.notifyEmail = enabled;
    writeState(state);
    return toPublicUser(user);
  },

  logout(rawToken: string) {
    if (!rawToken) return;
    const state = readState();
    const th = hashToken(rawToken);
    state.sessions = state.sessions.filter((s) => s.tokenHash !== th);
    writeState(state);
  },

  async forgotPassword(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) return { status: 400, body: { error: 'Enter a valid email address.' } };
    if (!isSmtpConfigured()) {
      return {
        status: 503,
        body: { error: 'Password reset email is not configured on this server. Add SMTP settings in server secrets.' },
      };
    }

    const state = readState();
    const user = state.users.find((u) => u.email === email);
    if (user) {
      const code = generateOtp();
      const { saltHex, codeHash } = hashOtp(email, 'reset', code);
      const current = nowSec();
      state.otps = state.otps.filter((o) => !(o.email === email && o.purpose === 'reset'));
      state.otps.push({
        id: `otp-${crypto.randomBytes(5).toString('hex')}`,
        email,
        purpose: 'reset',
        saltHex,
        codeHash,
        attempts: 0,
        expiresTs: current + OTP_TTL_SECONDS,
        createdTs: current,
      });
      writeState(state);
      await sendOtpEmail(email, code, 'reset', user.name);
    }
    return { status: 200, body: { message: 'If an account exists for that email, a 6-digit reset code has been sent.' } };
  },

  resetPassword(body: Record<string, unknown>) {
    const email = normalizeEmail(body.email);
    const code = String(body.code ?? '').trim();
    const newPassword = String(body.newPassword ?? '');
    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return { status: 400, body: { error: 'Enter your email and the 6-digit reset code.' } };
    }
    const pwErr = validatePasswordStrength(newPassword);
    if (pwErr) return { status: 400, body: { error: pwErr } };

    const state = readState();
    const user = state.users.find((u) => u.email === email);
    const otp = state.otps.find((o) => o.email === email && o.purpose === 'reset');
    if (!user || !otp) return { status: 400, body: { error: 'Invalid or expired reset code.' } };
    if (nowSec() > otp.expiresTs) {
      state.otps = state.otps.filter((o) => o.id !== otp.id);
      writeState(state);
      return { status: 400, body: { error: 'Reset code expired. Request a new one.' } };
    }
    if (otp.attempts >= OTP_MAX_ATTEMPTS) {
      state.otps = state.otps.filter((o) => o.id !== otp.id);
      writeState(state);
      return { status: 429, body: { error: 'Too many failed attempts. Request a new code.' } };
    }
    if (!verifyOtpHash(email, 'reset', code, otp.saltHex, otp.codeHash)) {
      otp.attempts += 1;
      writeState(state);
      return { status: 400, body: { error: 'Invalid reset code.' } };
    }

    user.passwordHash = hashPassword(newPassword);
    user.emailVerified = true;
    state.sessions = state.sessions.filter((s) => s.userId !== user.id);
    state.otps = state.otps.filter((o) => !(o.email === email && o.purpose === 'reset'));
    pushActivity(state, 'Password Reset', `${user.email} reset their password via email OTP.`, user.role);
    writeState(state);
    return { status: 200, body: { message: 'Password updated. You can now sign in with your new password.' } };
  },

  // ======================== DATA ROUTES ========================

  getBootstrap(user: AuthUser) {
    const state = readState();
    if (runReminderCheck(state)) writeState(state);
    return {
      venues: state.venues,
      bookings: sanitizeBookingsForUser(state.bookings, user),
      closedRooms: state.closedRooms,
      activityNotes: user.role === 'admin' ? state.activityNotes : [],
      notifications: filterNotificationsForUser(state.notifications, user),
      personalSchedules: sortPersonalSchedules(state.personalSchedules.filter((p) => p.userId === user.id)),
      smtpConfigured: isSmtpConfigured(),
      docHelperEnabled: isDocHelperEnabled(),
    };
  },

  getNotifications(user?: AuthUser) {
    const state = readState();
    if (runReminderCheck(state)) writeState(state);
    const list = user ? filterNotificationsForUser(state.notifications, user) : state.notifications;
    return { notifications: list, smtpConfigured: isSmtpConfigured() };
  },

  getPersonalSchedules(user: AuthUser) {
    const state = readState();
    return {
      items: sortPersonalSchedules(state.personalSchedules.filter((p) => p.userId === user.id)),
    };
  },

  createPersonalSchedule(body: Record<string, unknown>, user: AuthUser) {
    const title = String(body.title ?? '').trim();
    if (!title) return { status: 400, body: { error: 'Enter a name for this period, lab, library time, or event.' } };
    if (title.length > 100) return { status: 400, body: { error: 'Keep the name under 100 characters.' } };

    const rawType = String(body.type ?? 'Period').trim() as PersonalScheduleType;
    const type: PersonalScheduleType = ALLOWED_PERSONAL_TYPES.has(rawType) ? rawType : 'Period';

    const date = String(body.date ?? '').trim();
    if (!DATE_RE.test(date)) return { status: 400, body: { error: 'Pick a valid date.' } };

    const startTime = String(body.startTime ?? '').trim();
    const endTime = String(body.endTime ?? '').trim();
    const startMin = timeToMinutes(startTime);
    const endMin = timeToMinutes(endTime);
    if (Number.isNaN(startMin) || Number.isNaN(endMin)) {
      return { status: 400, body: { error: 'Pick valid start and end times.' } };
    }
    if (endMin <= startMin) {
      return { status: 400, body: { error: 'End time must be after start time.' } };
    }
    if (endMin - startMin < 15) {
      return { status: 400, body: { error: 'Duration must be at least 15 minutes.' } };
    }

    const state = readState();
    const venueId = String(body.venueId ?? '').trim();
    const matchedVenue = venueId ? state.venues.find((v) => v.id === venueId) : undefined;
    const blockName = (String(body.blockName ?? '').trim() || matchedVenue?.building || 'Campus').slice(0, 80);
    const placeLabel = (
      String(body.placeLabel ?? '').trim() ||
      (matchedVenue ? `${matchedVenue.name} (${matchedVenue.code})` : '') ||
      (type === 'Library' ? 'Central Library' : 'General Room')
    ).slice(0, 120);
    const notes = String(body.notes ?? '').trim().slice(0, 240);

    const item: PersonalScheduleItem = {
      id: `ps-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      userId: user.id,
      title,
      type,
      date,
      startTime,
      endTime,
      ...(matchedVenue ? { venueId: matchedVenue.id } : {}),
      blockName,
      placeLabel,
      ...(notes ? { notes } : {}),
      createdAt: new Date().toISOString(),
    };
    state.personalSchedules.push(item);
    runReminderCheck(state);
    writeState(state);

    return {
      status: 201,
      body: {
        item,
        items: sortPersonalSchedules(state.personalSchedules.filter((p) => p.userId === user.id)),
        notifications: filterNotificationsForUser(state.notifications, user),
      },
    };
  },

  deletePersonalSchedule(itemId: string, user: AuthUser) {
    const state = readState();
    const target = state.personalSchedules.find((p) => p.id === itemId && p.userId === user.id);
    if (!target) return { status: 404, body: { error: 'Schedule item not found.' } };
    state.personalSchedules = state.personalSchedules.filter((p) => p.id !== itemId);
    writeState(state);
    return {
      status: 200,
      body: {
        items: sortPersonalSchedules(state.personalSchedules.filter((p) => p.userId === user.id)),
      },
    };
  },

  getVenues() {
    const state = readState();
    return { venues: state.venues, closedRooms: state.closedRooms };
  },

  createVenue(body: Record<string, unknown>) {
    const name = String(body.name ?? '').trim();
    const code = String(body.code ?? '').trim().toUpperCase();
    const category = String(body.category ?? 'Seminar Hall').trim() as VenueCategory;
    const building = String(body.building ?? '').trim();
    const floor = String(body.floor ?? 'Ground Floor').trim() || 'Ground Floor';
    const capacity = Number.parseInt(String(body.capacity ?? '0'), 10);
    const description = String(body.description ?? '').trim().slice(0, 400);
    const accessibility = String(body.accessibility ?? 'Standard access').trim().slice(0, 200) || 'Standard access';
    const managedBy = String(body.managedBy ?? 'Office of Facilities').trim().slice(0, 120) || 'Office of Facilities';
    const rawEq = Array.isArray(body.equipment) ? body.equipment : [];
    const equipment = rawEq.map((e) => String(e)).filter((e): e is EquipmentItem => ALLOWED_EQUIPMENT.has(e as EquipmentItem));

    if (!name || name.length > 100) return { status: 400, body: { error: 'Room name is required.' } };
    if (!code || code.length > 20) return { status: 400, body: { error: 'Room code is required.' } };
    if (!ALLOWED_CATEGORIES.has(category)) return { status: 400, body: { error: 'Select a valid room type.' } };
    if (!building || !Number.isFinite(capacity) || capacity < 1 || capacity > 5000) {
      return { status: 400, body: { error: 'Building and valid seat capacity are required.' } };
    }

    const state = readState();
    const venue: Venue = {
      id: `ven-${crypto.randomBytes(4).toString('hex')}`,
      name,
      code,
      category,
      building,
      floor,
      capacity,
      equipment: equipment.length > 0 ? equipment : ['High-Speed Wi-Fi'],
      blueprintVariant: category === 'Meeting Room' ? 'boardroom' : category === 'Auditorium' || category === 'Seminar Hall' ? 'tiered' : 'modular',
      description: description || `${category} in ${building}.`,
      accessibility,
      managedBy,
    };
    state.venues.push(venue);
    pushActivity(state, 'Room Added', `Added ${venue.name} (${venue.code}, ${venue.capacity} seats).`, 'admin');
    writeState(state);
    return { status: 201, body: { venue, venues: state.venues, activityNotes: state.activityNotes } };
  },

  deleteVenue(venueId: string) {
    const state = readState();
    const venue = state.venues.find((v) => v.id === venueId);
    if (!venue) return { status: 404, body: { error: 'Room not found.' } };
    if (state.bookings.some((b) => b.venueId === venueId && b.status !== 'Cancelled')) {
      return { status: 409, body: { error: 'Cancel or delete active bookings for this room before removing it.' } };
    }
    state.bookings = state.bookings.filter((b) => b.venueId !== venueId);
    state.venues = state.venues.filter((v) => v.id !== venueId);
    delete state.closedRooms[venueId];
    pushActivity(state, 'Room Removed', `Removed ${venue.name}.`, 'admin');
    writeState(state);
    return {
      status: 200,
      body: {
        venues: state.venues,
        closedRooms: state.closedRooms,
        bookings: sortBookings(state.bookings),
        activityNotes: state.activityNotes,
      },
    };
  },

  holdRoom(venueId: string, reason: string) {
    const state = readState();
    const venue = state.venues.find((v) => v.id === venueId);
    if (!venue) return { status: 404, body: { error: 'Room not found.' } };
    const cleanReason = reason.trim().slice(0, 200) || 'Closed for maintenance';
    state.closedRooms[venueId] = cleanReason;
    pushActivity(state, 'Room Put on Hold', `${venue.name}: ${cleanReason}`, 'admin');
    writeState(state);
    return { status: 200, body: { closedRooms: state.closedRooms, activityNotes: state.activityNotes } };
  },

  reopenRoom(venueId: string) {
    const state = readState();
    const venue = state.venues.find((v) => v.id === venueId);
    if (!venue) return { status: 404, body: { error: 'Room not found.' } };
    delete state.closedRooms[venueId];
    pushActivity(state, 'Room Reopened', `${venue.name} is back open for bookings.`, 'admin');
    writeState(state);
    return { status: 200, body: { closedRooms: state.closedRooms, activityNotes: state.activityNotes } };
  },

  getBookings(user: AuthUser, filters: { date?: string; status?: string; venueId?: string }) {
    const state = readState();
    let rows = sanitizeBookingsForUser(state.bookings, user);
    if (filters.date) rows = rows.filter((b) => b.date === filters.date);
    if (filters.status) rows = rows.filter((b) => b.status === filters.status);
    if (filters.venueId) rows = rows.filter((b) => b.venueId === filters.venueId);
    return { bookings: rows };
  },

  createBooking(payload: Record<string, unknown>, user: AuthUser) {
    if (user.role === 'viewer') {
      return {
        status: 403,
        body: {
          error: 'Viewers have read-only access. Sign in as a Venue Booker or Admin to book a venue.',
        },
      };
    }

    const state = readState();
    const sanitizedBody = { ...payload };
    if (user.role !== 'admin') {
      sanitizedBody.status = 'Pending';
      sanitizedBody.contactEmail = user.email;
      if (!String(sanitizedBody.organizer ?? '').trim()) sanitizedBody.organizer = user.name;
    }

    const checked = validateBooking(sanitizedBody, state, user.role);
    if (checked.error || !checked.normalized || !checked.targetDates) {
      return { status: 400, body: { error: checked.error ?? 'Invalid booking request.' } };
    }
    if (checked.conflicts && checked.conflicts.length > 0) {
      const first = checked.conflicts[0];
      return {
        status: 409,
        body: {
          error: `Time conflict with '${first.title}' on ${first.date} (${first.startTime}-${first.endTime}).`,
          conflicts: checked.conflicts,
        },
      };
    }

    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const created: StoredBooking[] = checked.targetDates.map((d, idx) => ({
      ...checked.normalized!,
      id: `bk-${now}-${idx}-${crypto.randomBytes(2).toString('hex')}`,
      date: d,
      createdAt,
      createdByUserId: user.id,
    }));
    state.bookings.push(...created);

    const venueName = state.venues.find((v) => v.id === checked.normalized!.venueId)?.name ?? checked.normalized.venueId;
    let action = user.role === 'booker' ? 'Venue Booked (Pending)' : created.length > 1 ? 'Weekly Series Booked' : 'Room Booked';
    let details =
      user.role === 'booker'
        ? created.length > 1
          ? `"${checked.normalized.title}" booked by ${user.name} (${checked.normalized.department}) for ${created.length} weekly sessions at ${venueName}.`
          : `"${checked.normalized.title}" booked by ${user.name} (${checked.normalized.department}) at ${venueName} on ${checked.normalized.date}.`
        : created.length > 1
        ? `"${checked.normalized.title}" booked for ${created.length} weeks at ${venueName}.`
        : `"${checked.normalized.title}" booked at ${venueName} on ${checked.normalized.date} (${checked.normalized.status}).`;

    if (checked.normalized.source === 'Document Import') {
      action = 'Document Request Added';
      details = `"${checked.normalized.title}" added as Pending from file by ${user.name}.`;
    }

    pushActivity(state, action, details, user.role);
    const notif = pushNotification(state, {
      title: `New Venue Booking: ${checked.normalized.title}`,
      message: `${checked.normalized.department} scheduled "${checked.normalized.title}" at ${venueName} (${checked.normalized.startTime}–${checked.normalized.endTime}) — Status: ${checked.normalized.status}.`,
      venueName,
      department: checked.normalized.department,
      date: checked.normalized.date,
      startTime: checked.normalized.startTime,
      endTime: checked.normalized.endTime,
      status: checked.normalized.status,
      eventType: 'booked',
      createdByName: user.name,
    });
    runReminderCheck(state);
    writeState(state);
    return {
      status: 201,
      body: {
        created: created.map(({ createdByUserId: _, ...rest }) => rest),
        bookings: sanitizeBookingsForUser(state.bookings, user),
        activityNotes: user.role === 'admin' ? state.activityNotes : [],
        notification: notif,
        notifications: filterNotificationsForUser(state.notifications, user),
      },
    };
  },

  updateBooking(bookingId: string, payload: Record<string, unknown>) {
    const state = readState();
    const idx = state.bookings.findIndex((b) => b.id === bookingId);
    if (idx === -1) return { status: 404, body: { error: 'Booking not found.' } };

    const checked = validateBooking(payload, state, 'admin', bookingId);
    if (checked.error || !checked.normalized) {
      return { status: 400, body: { error: checked.error ?? 'Invalid booking update.' } };
    }
    if (checked.conflicts && checked.conflicts.length > 0) {
      const first = checked.conflicts[0];
      return {
        status: 409,
        body: {
          error: `Time conflict with '${first.title}' on ${first.date} (${first.startTime}-${first.endTime}).`,
          conflicts: checked.conflicts,
        },
      };
    }

    const updated: StoredBooking = {
      ...state.bookings[idx],
      ...checked.normalized,
      id: state.bookings[idx].id,
      createdAt: state.bookings[idx].createdAt,
      createdByUserId: state.bookings[idx].createdByUserId,
    };
    state.bookings[idx] = updated;
    const venueName = state.venues.find((v) => v.id === updated.venueId)?.name ?? updated.venueId;
    pushActivity(state, 'Booking Updated', `"${updated.title}" at ${venueName} (${updated.date}).`, 'admin');
    pushNotification(state, {
      title: `Booking Updated: ${updated.title}`,
      message: `${updated.department} booking "${updated.title}" at ${venueName} is now ${updated.date}, ${updated.startTime}–${updated.endTime} (${updated.status}).`,
      venueName,
      department: updated.department,
      date: updated.date,
      startTime: updated.startTime,
      endTime: updated.endTime,
      status: updated.status,
      eventType: 'updated',
      createdByName: 'Admin',
    });
    runReminderCheck(state);
    writeState(state);
    return {
      status: 200,
      body: {
        booking: updated,
        bookings: sortBookings(state.bookings),
        activityNotes: state.activityNotes,
        notifications: state.notifications.filter((n) => !n.targetUserId),
      },
    };
  },

  updateStatus(bookingId: string, nextStatus: string) {
    if (!ALLOWED_STATUSES.has(nextStatus as BookingStatus)) {
      return { status: 400, body: { error: 'Invalid booking status.' } };
    }
    const state = readState();
    const target = state.bookings.find((b) => b.id === bookingId);
    if (!target) return { status: 404, body: { error: 'Booking not found.' } };

    if (nextStatus === 'Confirmed') {
      if (state.closedRooms[target.venueId]) {
        return {
          status: 409,
          body: { error: `Cannot approve while room is on hold: ${state.closedRooms[target.venueId]}` },
        };
      }
      const conflicts = findConflicts(
        { id: target.id, venueId: target.venueId, date: target.date, startTime: target.startTime, endTime: target.endTime },
        state.bookings.filter((b) => b.status === 'Confirmed')
      );
      if (conflicts.length > 0) {
        return { status: 409, body: { error: `Conflicts with confirmed booking '${conflicts[0].title}'.` } };
      }
    }

    target.status = nextStatus as BookingStatus;
    const action = nextStatus === 'Confirmed' ? 'Request Approved' : nextStatus === 'Cancelled' ? 'Booking Cancelled' : 'Status Changed';
    pushActivity(state, action, `"${target.title}" on ${target.date}.`, 'admin');
    const venueName = state.venues.find((v) => v.id === target.venueId)?.name ?? target.venueId;
    const eventType = nextStatus === 'Confirmed' ? 'approved' : nextStatus === 'Cancelled' ? 'cancelled' : 'updated';
    const notif = pushNotification(state, {
      title: `Booking ${nextStatus}: ${target.title}`,
      message: `Admin marked "${target.title}" (${target.department}) at ${venueName} as ${nextStatus}.`,
      venueName,
      department: target.department,
      date: target.date,
      startTime: target.startTime,
      endTime: target.endTime,
      status: nextStatus,
      eventType,
      createdByName: 'Admin',
    });
    writeState(state);
    return {
      status: 200,
      body: {
        bookings: sortBookings(state.bookings),
        activityNotes: state.activityNotes,
        notification: notif,
        notifications: state.notifications.filter((n) => !n.targetUserId),
      },
    };
  },

  approveAllPending() {
    const state = readState();
    const confirmed = state.bookings.filter((b) => b.status === 'Confirmed');
    let approved = 0;
    let skipped = 0;

    for (const item of state.bookings) {
      if (item.status !== 'Pending') continue;
      if (state.closedRooms[item.venueId]) {
        skipped += 1;
        continue;
      }
      const conflicts = findConflicts(
        { id: item.id, venueId: item.venueId, date: item.date, startTime: item.startTime, endTime: item.endTime },
        confirmed
      );
      if (conflicts.length === 0) {
        item.status = 'Confirmed';
        confirmed.push(item);
        approved += 1;
      } else {
        skipped += 1;
      }
    }

    if (approved > 0) {
      const suffix = skipped > 0 ? ` (${skipped} skipped due to conflicts or hold)` : '';
      pushActivity(state, 'Approved All Requests', `Approved ${approved} waiting request${approved === 1 ? '' : 's'}${suffix}.`, 'admin');
      pushNotification(state, {
        title: `Approved ${approved} Waiting Request${approved === 1 ? '' : 's'}`,
        message: `Admin approved ${approved} room booking request${approved === 1 ? '' : 's'}${suffix}.`,
        venueName: 'Multiple Rooms',
        department: 'All Departments',
        date: getLocalDateKey(),
        startTime: '',
        endTime: '',
        status: 'Confirmed',
        eventType: 'approved',
        createdByName: 'Admin',
      });
      writeState(state);
    }

    return {
      status: 200,
      body: {
        approved,
        skipped,
        bookings: sortBookings(state.bookings),
        activityNotes: state.activityNotes,
        notifications: state.notifications.filter((n) => !n.targetUserId),
      },
    };
  },

  deleteBooking(bookingId: string) {
    const state = readState();
    const target = state.bookings.find((b) => b.id === bookingId);
    if (!target) return { status: 404, body: { error: 'Booking not found.' } };
    state.bookings = state.bookings.filter((b) => b.id !== bookingId);
    pushActivity(state, 'Booking Deleted', `Removed "${target.title}" (${target.date}).`, 'admin');
    writeState(state);
    return {
      status: 200,
      body: { bookings: sortBookings(state.bookings), activityNotes: state.activityNotes },
    };
  },

  getActivity() {
    return { activityNotes: readState().activityNotes };
  },

  clearActivity() {
    const state = readState();
    state.activityNotes = [];
    writeState(state);
    return { activityNotes: [] };
  },

  // ======================== ADMIN USERS ========================

  listUsers() {
    const state = readState();
    return { users: state.users.map(toPublicUser).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
  },

  verifyUser(userId: string) {
    const state = readState();
    const user = state.users.find((u) => u.id === userId);
    if (!user) return { status: 404, body: { error: 'User not found.' } };
    user.emailVerified = true;
    state.otps = state.otps.filter((o) => !(o.email === user.email && o.purpose === 'verify'));
    pushActivity(state, 'User Verified', `Admin verified ${user.name} (${user.email}).`, 'admin');
    writeState(state);
    return { status: 200, body: { users: state.users.map(toPublicUser), activityNotes: state.activityNotes } };
  },

  updateUserRole(userId: string, nextRole: string, actingAdminId: string) {
    if (nextRole !== 'viewer' && nextRole !== 'booker' && nextRole !== 'admin') {
      return { status: 400, body: { error: 'Invalid role.' } };
    }
    const state = readState();
    const user = state.users.find((u) => u.id === userId);
    if (!user) return { status: 404, body: { error: 'User not found.' } };
    if (nextRole === 'viewer' && user.role === 'admin' && state.users.filter((u) => u.role === 'admin').length <= 1) {
      return { status: 400, body: { error: 'At least one Admin account is required.' } };
    }
    if (userId === actingAdminId && nextRole === 'viewer') {
      return { status: 400, body: { error: 'You cannot remove your own Admin access.' } };
    }
    if (nextRole === 'admin' && !user.emailVerified) {
      return { status: 400, body: { error: 'Verify this user email before granting Admin access.' } };
    }
    user.role = nextRole;
    pushActivity(state, 'Role Updated', `${user.name} (${user.email}) set to ${nextRole}.`, 'admin');
    writeState(state);
    return { status: 200, body: { users: state.users.map(toPublicUser), activityNotes: state.activityNotes } };
  },

  deleteUser(userId: string, actingAdminId: string) {
    if (userId === actingAdminId) {
      return { status: 400, body: { error: 'You cannot delete your own active account.' } };
    }
    const state = readState();
    const user = state.users.find((u) => u.id === userId);
    if (!user) return { status: 404, body: { error: 'User not found.' } };
    if (user.role === 'admin' && state.users.filter((u) => u.role === 'admin').length <= 1) {
      return { status: 400, body: { error: 'At least one Admin account must remain.' } };
    }
    state.users = state.users.filter((u) => u.id !== userId);
    state.sessions = state.sessions.filter((s) => s.userId !== userId);
    pushActivity(state, 'User Removed', `Removed ${user.name} (${user.email}).`, 'admin');
    writeState(state);
    return { status: 200, body: { users: state.users.map(toPublicUser), activityNotes: state.activityNotes } };
  },
};
