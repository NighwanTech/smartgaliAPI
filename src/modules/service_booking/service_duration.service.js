import { Op } from 'sequelize';
import sequelize from '../../config/db.js';
import {
  ServiceDurationOption,
  ServiceBufferOption,
  ServiceExecutionMethod,
  ServiceBookingCapacity,
  ServiceSlotDuration,
} from '../service_config/service_config.models.js';
import ServiceListing from '../service_listing/service_listing.model.js';

export const BUSINESS_TIMEZONE = 'Asia/Kolkata';
const IST_OFFSET_MINUTES = 330; // +05:30
const ACTIVE_OCCUPANCY_STATUSES = [
  'requested',
  'pending',
  'accepted',
  'confirmed',
  'scheduled',
  'on_the_way',
  'started',
  'in_progress',
];

let listingSlotSchemaPromise = null;

/**
 * Ensures `service_listings.slot_config` exists on MySQL deployments where
 * sequelize.sync({ alter: false }) is used. Safe no-op in mocked or SQLite runs.
 */
export const ensureServiceListingSlotSchemaReady = async () => {
  if (!listingSlotSchemaPromise) {
    listingSlotSchemaPromise = (async () => {
      try {
        if (!sequelize.getDialect || sequelize.getDialect() !== 'mysql') return;
        const [cols] = await sequelize.query(
          "SHOW COLUMNS FROM service_listings LIKE 'slot_config'",
        );
        if (!Array.isArray(cols) || cols.length === 0) {
          await sequelize.query(
            'ALTER TABLE service_listings ADD COLUMN slot_config LONGTEXT NULL',
          );
        }
      } catch (_) {
        // Safe skip when running against mocked Sequelize or uninitialized test DB
      }
    })();
  }
  return listingSlotSchemaPromise;
};

const pad2 = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');

export const formatMinutesTo24h = (totalMinutes) => {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
};

export const formatMinutesTo12h = (totalMinutes) => {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  let hours = Math.floor(clamped / 60);
  const minutes = clamped % 60;
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${pad2(hours)}:${pad2(minutes)} ${ampm}`;
};

export const formatSlotRangeLabel = (startMin, endMin) =>
  `${formatMinutesTo12h(startMin)} - ${formatMinutesTo12h(endMin)}`;

/**
 * Parses clock string ("09:00 AM", "9:30 pm", "14:00") into minutes since midnight [0..1439].
 */
export const parseClockMinutes = (clockStr) => {
  if (!clockStr || typeof clockStr !== 'string') return null;
  const clean = clockStr.trim().toUpperCase();
  if (!clean) return null;
  const amPm = clean.includes('PM') ? 'PM' : clean.includes('AM') ? 'AM' : null;
  const timePart = clean.replace(/AM|PM/g, '').trim();
  const [hStr, mStr] = timePart.split(':');
  let hours = parseInt(hStr, 10);
  const minutes = parseInt(mStr || '0', 10);
  if (isNaN(hours) || isNaN(minutes) || minutes < 0 || minutes > 59) return null;
  if (amPm === 'PM' && hours < 12) hours += 12;
  if (amPm === 'AM' && hours === 12) hours = 0;
  if (hours < 0 || hours > 23) return null;
  return hours * 60 + minutes;
};

export const parseYmdParts = (ymd) => {
  if (typeof ymd !== 'string') return null;
  const m = ymd.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  const utcDay = probe.getUTCDay(); // 0=Sun..6=Sat
  const weekday = utcDay === 0 ? 7 : utcDay; // 1=Mon..7=Sun
  return {
    year,
    month,
    day,
    weekday,
    ymd: `${m[1]}-${m[2]}-${m[3]}`,
  };
};

/**
 * Formats an instant (Date) to YYYY-MM-DD in Asia/Kolkata (+05:30).
 */
export const formatInstantToBusinessYmd = (dateObj) => {
  const ms = dateObj instanceof Date ? dateObj.getTime() : new Date(dateObj).getTime();
  if (!Number.isFinite(ms)) return null;
  const istShifted = new Date(ms + IST_OFFSET_MINUTES * 60000);
  return `${istShifted.getUTCFullYear()}-${pad2(istShifted.getUTCMonth() + 1)}-${pad2(istShifted.getUTCDate())}`;
};

/**
 * Extracts canonical calendar date YYYY-MM-DD without server-local timezone drift.
 * Bare date/local-ISO strings without offset preserve their calendar date;
 * explicit Z/offset timestamps convert cleanly to IST (+05:30).
 */
export const extractBusinessYmd = (input) => {
  if (!input) return null;
  if (input instanceof Date) return formatInstantToBusinessYmd(input);
  const raw = String(input).trim();
  const ymdOnly = raw.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (ymdOnly && parseYmdParts(ymdOnly[1])) return ymdOnly[1];
  const bareIso = raw.match(/^(\d{4}-\d{2}-\d{2})[T\s]/);
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  if (bareIso && !hasExplicitTz && parseYmdParts(bareIso[1])) {
    return bareIso[1];
  }
  const parsed = new Date(raw);
  if (isNaN(parsed.getTime())) return null;
  return formatInstantToBusinessYmd(parsed);
};

export const buildBusinessDateFromYmdMinutes = (ymd, minutesOfDay = 0) => {
  const parts = parseYmdParts(ymd);
  if (!parts) return null;
  const utcMidnightMs = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0);
  return new Date(utcMidnightMs + (minutesOfDay - IST_OFFSET_MINUTES) * 60000);
};

export const getBusinessNowParts = (nowDate = new Date()) => {
  const nowMs = nowDate.getTime();
  const istShifted = new Date(nowMs + IST_OFFSET_MINUTES * 60000);
  const year = istShifted.getUTCFullYear();
  const month = istShifted.getUTCMonth() + 1;
  const day = istShifted.getUTCDate();
  const utcDay = istShifted.getUTCDay();
  const weekday = utcDay === 0 ? 7 : utcDay;
  const minutesOfDay = istShifted.getUTCHours() * 60 + istShifted.getUTCMinutes();
  return {
    nowMs,
    year,
    month,
    day,
    weekday,
    minutesOfDay,
    ymd: `${year}-${pad2(month)}-${pad2(day)}`,
  };
};

export const diffYmdDays = (fromYmd, toYmd) => {
  const a = parseYmdParts(fromYmd);
  const b = parseYmdParts(toYmd);
  if (!a || !b) return null;
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((bMs - aMs) / 86400000);
};

const safeParseJson = (val, fallback = null) => {
  if (!val) return fallback;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
};

const parseLegacyDurationStringToMinutesInternal = (str) => {
  if (!str || typeof str !== 'string') return 60;
  const s = str.trim().toLowerCase();
  const numMatch = s.match(/(\d+(\.\d+)?)/);
  if (!numMatch) return 60;
  const val = parseFloat(numMatch[1]);
  if (s.includes('hour') || s.includes('hr')) return Math.round(val * 60);
  if (s.includes('day')) return Math.round(val * 1440);
  return Math.round(val);
};

export const parseLegacyDurationStringToMinutes = parseLegacyDurationStringToMinutesInternal;

const splitSlotRange = (timeSlotStr) => {
  if (!timeSlotStr || typeof timeSlotStr !== 'string') {
    return { startClock: null, endClock: null };
  }
  const slot = timeSlotStr.trim();
  const arrowMatch = slot.match(/^(.+?)\s*(?:\u2192|->|to)\s*(.+)$/i);
  const dashMatch = !arrowMatch && slot.match(/^(.+?)\s*-\s*(.+)$/);
  if (arrowMatch) {
    return { startClock: arrowMatch[1].trim(), endClock: arrowMatch[2].trim() };
  }
  if (dashMatch && /\d/.test(dashMatch[1]) && /\d/.test(dashMatch[2])) {
    return { startClock: dashMatch[1].trim(), endClock: dashMatch[2].trim() };
  }
  return { startClock: slot, endClock: null };
};

/**
 * Parses a scheduled_at date and time_slot string into canonical UTC Date instants
 * anchored in IST (+05:30). Supports 12h AM/PM and 24h strings.
 */
export const parseTimeSlotInterval = (scheduledAt, timeSlotStr, totalOccupancyMinutes = 60) => {
  const ymd = extractBusinessYmd(scheduledAt);
  if (!ymd) {
    return { start: null, serviceEnd: null, occupiedUntil: null, ymd: null, startMinutes: null, endMinutes: null };
  }

  const { startClock, endClock } = splitSlotRange(timeSlotStr);
  const startMin = startClock ? parseClockMinutes(startClock) : null;
  let endMin = endClock ? parseClockMinutes(endClock) : null;

  let startTime;
  if (startMin != null) {
    startTime = buildBusinessDateFromYmdMinutes(ymd, startMin);
  } else {
    const rawDate = new Date(scheduledAt);
    startTime = isNaN(rawDate.getTime()) ? buildBusinessDateFromYmdMinutes(ymd, 540) : rawDate;
  }

  let serviceEndTime = null;
  if (endMin != null && startMin != null && endMin > startMin) {
    serviceEndTime = buildBusinessDateFromYmdMinutes(ymd, endMin);
  } else {
    serviceEndTime = new Date(startTime.getTime() + totalOccupancyMinutes * 60000);
    if (startMin != null) endMin = startMin + totalOccupancyMinutes;
  }

  const slotSpanMs = serviceEndTime.getTime() - startTime.getTime();
  const effectiveOccMs = Math.max(slotSpanMs, totalOccupancyMinutes * 60000);
  const occupiedUntil = new Date(startTime.getTime() + effectiveOccMs);

  return {
    start: startTime,
    serviceEnd: serviceEndTime,
    occupiedUntil,
    ymd,
    startMinutes: startMin,
    endMinutes: endMin,
  };
};

/**
 * Resolves Step 3/6 Duration, Buffer, Execution & Capacity configuration for a listing.
 */
export const resolveServiceDurationConfig = async (listingOrId) => {
  await ensureServiceListingSlotSchemaReady();

  let listing = listingOrId;
  if (typeof listingOrId === 'number' || typeof listingOrId === 'string') {
    listing = await ServiceListing.findOne({
      where: { id: listingOrId, is_deleted: false },
      include: [
        { model: ServiceDurationOption, as: 'duration_option' },
        { model: ServiceDurationOption, as: 'min_duration_option' },
        { model: ServiceBufferOption, as: 'buffer_option' },
        { model: ServiceExecutionMethod, as: 'execution_method' },
        { model: ServiceBookingCapacity, as: 'booking_capacity' },
        { model: ServiceSlotDuration, as: 'slot_duration' },
      ],
    });
  }

  if (!listing) {
    const err = new Error('Service listing not found');
    err.statusCode = 404;
    throw err;
  }

  const slotConfig = safeParseJson(listing.slot_config, null);

  let durationMinutes = 60;
  let durationOption = listing.duration_option;
  if (!durationOption && listing.duration_option_id) {
    durationOption = await ServiceDurationOption.findOne({
      where: { id: listing.duration_option_id, is_deleted: false },
    });
  }
  if (durationOption) {
    if (!durationOption.is_active) {
      const err = new Error('Inactive duration option: ID ' + durationOption.id + ' is inactive');
      err.statusCode = 400;
      throw err;
    }
    durationMinutes = Number(durationOption.minutes);
  } else if (listing.duration) {
    durationMinutes = parseLegacyDurationStringToMinutesInternal(listing.duration);
  }

  let bufferMinutes = 0;
  let bufferOption = listing.buffer_option;
  if (!bufferOption && listing.buffer_option_id) {
    bufferOption = await ServiceBufferOption.findOne({
      where: { id: listing.buffer_option_id, is_deleted: false },
    });
  }
  if (bufferOption) {
    if (!bufferOption.is_active) {
      const err = new Error('Inactive buffer option: ID ' + bufferOption.id + ' is inactive');
      err.statusCode = 400;
      throw err;
    }
    bufferMinutes = Number(bufferOption.minutes);
  } else if (slotConfig?.bufferDurationMinutes != null && Number(slotConfig.bufferDurationMinutes) >= 0) {
    bufferMinutes = Number(slotConfig.bufferDurationMinutes);
  }

  let executionMethod = listing.execution_method;
  if (!executionMethod && listing.execution_method_id) {
    executionMethod = await ServiceExecutionMethod.findOne({
      where: { id: listing.execution_method_id, is_deleted: false },
    });
  }
  if (executionMethod && !executionMethod.is_active) {
    const err = new Error('Inactive execution method: ID ' + executionMethod.id + ' is inactive');
    err.statusCode = 400;
    throw err;
  }

  let capacity = 1;
  let bookingCapacity = listing.booking_capacity;
  if (!bookingCapacity && listing.booking_capacity_id) {
    bookingCapacity = await ServiceBookingCapacity.findOne({
      where: { id: listing.booking_capacity_id, is_deleted: false },
    });
  }
  if (bookingCapacity && bookingCapacity.is_active) {
    capacity = Number(bookingCapacity.capacity) || 1;
  }
  if (slotConfig?.capacity != null && Number(slotConfig.capacity) >= 1) {
    capacity = Number(slotConfig.capacity);
  }

  let slotDurationMinutes = null;
  let slotDuration = listing.slot_duration;
  if (!slotDuration && listing.slot_duration_id) {
    slotDuration = await ServiceSlotDuration.findOne({
      where: { id: listing.slot_duration_id, is_deleted: false },
    });
  }
  if (slotDuration && slotDuration.is_active) {
    slotDurationMinutes = Number(slotDuration.minutes) || null;
  }
  if (slotConfig?.slotDurationMinutes != null && Number(slotConfig.slotDurationMinutes) >= 15) {
    slotDurationMinutes = Number(slotConfig.slotDurationMinutes);
  }

  const totalOccupancyMinutes = durationMinutes + bufferMinutes;

  return {
    durationMinutes,
    durationLabel: durationOption?.label || (durationMinutes + ' Mins'),
    durationOptionId: durationOption?.id ? Number(durationOption.id) : null,
    bufferMinutes,
    bufferLabel: bufferOption?.label || (bufferMinutes > 0 ? (bufferMinutes + ' Mins') : 'No Buffer'),
    bufferOptionId: bufferOption?.id ? Number(bufferOption.id) : null,
    slotDurationId: slotDuration?.id ? Number(slotDuration.id) : (listing.slot_duration_id ? Number(listing.slot_duration_id) : null),
    slotDurationMinutes,
    executionMethodId: executionMethod?.id ? Number(executionMethod.id) : null,
    executionMethodCode: executionMethod?.code || 'CUSTOMER_LOCATION',
    executionMethodName: executionMethod?.name || 'At Customer Location / Home Visit',
    capacity,
    totalOccupancyMinutes,
  };
};

const normalizeCustomSlotsList = (rawList, defaultCapacity = 1) => {
  if (!Array.isArray(rawList)) return [];
  const results = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const startMin = parseClockMinutes(String(item.startTime || item.start || ''));
    const endMin = parseClockMinutes(String(item.endTime || item.end || ''));
    if (startMin == null || endMin == null || endMin <= startMin) continue;
    const weekdays = Array.isArray(item.weekdays)
      ? item.weekdays.map(Number).filter((d) => d >= 1 && d <= 7)
      : null;
    results.push({
      id: String(item.id || `custom_${i}_${startMin}_${endMin}`),
      startMin,
      endMin,
      start24: formatMinutesTo24h(startMin),
      end24: formatMinutesTo24h(endMin),
      slotLabel: formatSlotRangeLabel(startMin, endMin),
      label: item.label ? String(item.label).trim() : null,
      capacity: Math.max(1, Number(item.capacity) || defaultCapacity || 1),
      isActive: item.isActive !== false,
      weekdays: weekdays && weekdays.length > 0 ? weekdays : null,
    });
  }
  return results.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
};

/**
 * Unifies per-listing `slot_config` with provider-level `availability` JSON and master FKs.
 * Prioritizes explicit listing `slot_config` when present (and not `useProviderDefaults`).
 */
export const resolveEffectiveSlotPolicy = (listing, providerProfile, durationConfig) => {
  const avail = safeParseJson(providerProfile?.availability, null) || {};
  const sc = safeParseJson(listing?.slot_config, null);
  const useListingConfig = Boolean(sc && sc.useProviderDefaults !== true);
  const hasExplicitSchedule = Boolean(
    useListingConfig || (providerProfile?.availability && Object.keys(avail).length > 0),
  );

  const primary = useListingConfig ? sc : avail;
  const fallback = avail;

  const schedulingMode = String(primary.schedulingMode || fallback.schedulingMode || 'AUTO').toUpperCase();
  const slotStepMinutes = (durationConfig?.slotDurationMinutes && durationConfig.slotDurationMinutes > 0)
    ? durationConfig.slotDurationMinutes
    : (Number(primary.slotDurationMinutes || fallback.slotDurationMinutes) || (durationConfig?.totalOccupancyMinutes > 0 ? durationConfig.totalOccupancyMinutes : 60));

  const bufferMinutes = primary.bufferDurationMinutes != null
    ? Number(primary.bufferDurationMinutes)
    : (durationConfig?.bufferMinutes ?? Number(fallback.bufferDurationMinutes || 0));

  const occupancyMinutes = (durationConfig?.totalOccupancyMinutes > 0)
    ? durationConfig.totalOccupancyMinutes
    : (slotStepMinutes + bufferMinutes);

  const defaultCapacity = Math.max(
    1,
    Number(
      (useListingConfig ? sc.capacity : null) ??
      durationConfig?.capacity ??
      primary.maxConcurrentBookings ??
      fallback.maxConcurrentBookings ??
      1,
    ) || 1,
  );

  const maxDailyBookings = (() => {
    const raw = (useListingConfig && sc.maxBookingsPerDay !== undefined)
      ? sc.maxBookingsPerDay
      : (primary.maxBookingsPerDay ?? fallback.maxBookingsPerDay);
    return raw != null && Number(raw) > 0 ? Number(raw) : null;
  })();

  const minLeadTimeMinutes = (() => {
    const raw = (useListingConfig && sc.minLeadTimeMinutes !== undefined)
      ? sc.minLeadTimeMinutes
      : (primary.minLeadTimeMinutes ?? fallback.minLeadTimeMinutes ?? 0);
    return Math.max(0, Number(raw) || 0);
  })();

  const bookingHorizonDays = (() => {
    const raw = (useListingConfig && sc.bookingHorizonDays !== undefined)
      ? sc.bookingHorizonDays
      : (primary.bookingHorizonDays ?? fallback.bookingHorizonDays);
    return raw != null && Number(raw) > 0 ? Math.min(180, Number(raw)) : null;
  })();

  const acceptSameDayEmergency = Boolean(
    (useListingConfig && sc.acceptSameDayEmergency !== undefined)
      ? sc.acceptSameDayEmergency
      : (primary.acceptSameDayEmergency ?? fallback.acceptSameDayEmergency ?? true),
  );

  const rawWorkingDays = useListingConfig && Array.isArray(sc.workingDays)
    ? sc.workingDays.map(Number).filter((d) => d >= 1 && d <= 7)
    : (Array.isArray(avail.workingDays) ? avail.workingDays.map(Number).filter((d) => d >= 1 && d <= 7) : null);

  const weeklySchedule = useListingConfig && Array.isArray(sc.weeklySchedule) && sc.weeklySchedule.length > 0
    ? sc.weeklySchedule
    : (Array.isArray(avail.weeklySchedule) ? avail.weeklySchedule : null);

  const openingMinutes = parseClockMinutes(String(
    (useListingConfig ? sc.openingTime : null) || primary.openingTime || '',
  )) ?? 540; // 09:00

  const closingMinutes = parseClockMinutes(String(
    (useListingConfig ? sc.closingTime : null) || primary.closingTime || '',
  )) ?? 1140; // 19:00

  const rawLunch = (useListingConfig && sc.lunchBreak !== undefined)
    ? sc.lunchBreak
    : (avail.lunchBreak || null);
  let lunchStartMin = null;
  let lunchEndMin = null;
  if (rawLunch && rawLunch.enabled !== false) {
    const ls = parseClockMinutes(String(rawLunch.startTime || ''));
    const le = parseClockMinutes(String(rawLunch.endTime || ''));
    if (ls != null && le != null && le > ls) {
      lunchStartMin = ls;
      lunchEndMin = le;
    }
  }

  const customSlots = normalizeCustomSlotsList(
    useListingConfig && Array.isArray(sc.customSlots) ? sc.customSlots : avail.customSlots,
    defaultCapacity,
  );

  const disabledDefaultSlots = new Set(
    ((useListingConfig && Array.isArray(sc.disabledDefaultSlots)
      ? sc.disabledDefaultSlots
      : avail.disabledDefaultSlots) || [])
      .map((s) => String(s).trim()),
  );

  const mergedExceptions = [
    ...(Array.isArray(avail.exceptions) ? avail.exceptions : []),
    ...(useListingConfig && Array.isArray(sc.exceptions) ? sc.exceptions : []),
  ];

  const dateOverrides = (useListingConfig && sc.dateOverrides && typeof sc.dateOverrides === 'object')
    ? sc.dateOverrides
    : (avail.dateOverrides && typeof avail.dateOverrides === 'object' ? avail.dateOverrides : {});

  return {
    useListingConfig,
    hasExplicitSchedule,
    schedulingMode: ['AUTO', 'CUSTOM', 'HYBRID'].includes(schedulingMode) ? schedulingMode : 'AUTO',
    slotStepMinutes,
    bufferMinutes,
    occupancyMinutes,
    defaultCapacity,
    maxDailyBookings,
    minLeadTimeMinutes,
    bookingHorizonDays,
    acceptSameDayEmergency,
    rawWorkingDays,
    weeklySchedule,
    openingMinutes,
    closingMinutes,
    lunchStartMin,
    lunchEndMin,
    customSlots,
    disabledDefaultSlots,
    exceptions: mergedExceptions,
    dateOverrides,
  };
};

const resolveDayScheduleForYmd = (policy, ymdParts) => {
  let isWorkingDay = true;
  let workStartMin = policy.openingMinutes;
  let workEndMin = policy.closingMinutes;
  let offReason = null;

  // 1. Holiday / full-day exceptions (supports both YYYY-MM-DD and ISO strings)
  const isException = policy.exceptions.some((e) => {
    const raw = typeof e === 'string' ? e : e?.date;
    const expYmd = extractBusinessYmd(raw);
    return expYmd === ymdParts.ymd && (typeof e === 'string' || e?.isFullDay !== false);
  });
  if (isException) {
    isWorkingDay = false;
    offReason = 'PROVIDER_HOLIDAY';
  }

  // 2. Date-specific override closing
  const dayOverride = policy.dateOverrides?.[ymdParts.ymd] || null;
  if (dayOverride?.isClosed) {
    isWorkingDay = false;
    offReason = 'PROVIDER_OFF_DUTY';
  }

  // 3. Weekly schedule / explicit working days
  if (isWorkingDay) {
    if (Array.isArray(policy.weeklySchedule)) {
      const daySched = policy.weeklySchedule.find((s) => Number(s.weekday) === ymdParts.weekday);
      if (daySched) {
        if (daySched.isWorking === false) {
          isWorkingDay = false;
          offReason = 'PROVIDER_OFF_DUTY';
        } else {
          const sMin = parseClockMinutes(String(daySched.startTime || ''));
          const eMin = parseClockMinutes(String(daySched.endTime || ''));
          if (sMin != null) workStartMin = sMin;
          if (eMin != null) workEndMin = eMin;
        }
      }
    }
    if (isWorkingDay && Array.isArray(policy.rawWorkingDays) && policy.rawWorkingDays.length > 0) {
      if (!policy.rawWorkingDays.includes(ymdParts.weekday)) {
        isWorkingDay = false;
        offReason = 'PROVIDER_OFF_DUTY';
      }
    }
  }

  return {
    isWorkingDay,
    offReason,
    workStartMin,
    workEndMin,
    dayOverride,
  };
};

const generateBaseSlotsForYmd = (policy, ymdParts, dayState) => {
  const { workStartMin, workEndMin, dayOverride } = dayState;
  const slotsMap = new Map();
  const mode = policy.schedulingMode;

  const pushCandidate = (cand) => {
    const key = `${cand.startMin}_${cand.endMin}`;
    if (!slotsMap.has(key)) {
      slotsMap.set(key, cand);
    } else if (cand.source === 'DATE_EXTRA' || cand.source === 'CUSTOM') {
      slotsMap.set(key, cand);
    }
  };

  if (mode === 'AUTO' || mode === 'HYBRID') {
    if (workEndMin > workStartMin) {
      let cur = workStartMin;
      while (cur + policy.slotStepMinutes <= workEndMin) {
        const end = cur + policy.slotStepMinutes;
        const label = formatSlotRangeLabel(cur, end);
        const start24 = formatMinutesTo24h(cur);
        const end24 = formatMinutesTo24h(end);
        const isDisabledDefault =
          policy.disabledDefaultSlots.has(label) ||
          policy.disabledDefaultSlots.has(`${start24} - ${end24}`);
        if (!isDisabledDefault) {
          pushCandidate({
            id: `auto_${cur}_${end}`,
            slotLabel: label,
            startMin: cur,
            endMin: end,
            start24,
            end24,
            label: null,
            source: 'DEFAULT',
            capacity: policy.defaultCapacity,
            isActive: true,
          });
        }
        cur += policy.slotStepMinutes;
      }
    }
  }

  if (mode === 'CUSTOM' || mode === 'HYBRID') {
    for (const cs of policy.customSlots) {
      if (!cs.isActive) continue;
      if (cs.weekdays && !cs.weekdays.includes(ymdParts.weekday)) continue;
      pushCandidate({
        id: cs.id,
        slotLabel: cs.slotLabel,
        startMin: cs.startMin,
        endMin: cs.endMin,
        start24: cs.start24,
        end24: cs.end24,
        label: cs.label,
        source: 'CUSTOM',
        capacity: cs.capacity,
        isActive: true,
      });
    }
  }

  // Merge date-specific ad-hoc custom slots
  if (dayOverride && Array.isArray(dayOverride.extraSlots)) {
    const extras = normalizeCustomSlotsList(dayOverride.extraSlots, policy.defaultCapacity);
    for (const ex of extras) {
      if (!ex.isActive) continue;
      pushCandidate({
        id: ex.id,
        slotLabel: ex.slotLabel,
        startMin: ex.startMin,
        endMin: ex.endMin,
        start24: ex.start24,
        end24: ex.end24,
        label: ex.label || 'Extra Slot',
        source: 'DATE_EXTRA',
        capacity: ex.capacity,
        isActive: true,
      });
    }
  }

  return Array.from(slotsMap.values()).sort(
    (a, b) => a.startMin - b.startMin || a.endMin - b.endMin,
  );
};

const fetchProviderDayBookings = async ({ providerId, ymd, excludeBookingId = null, transaction = null, lock = undefined }) => {
  const ServiceBooking = (await import('./service_booking.model.js')).default;
  // Query wider +-12h padding around IST midnight so UTC/local legacy scheduled_at records are never missed
  const dayStartUtc = buildBusinessDateFromYmdMinutes(ymd, -12 * 60);
  const dayEndUtc = buildBusinessDateFromYmdMinutes(ymd, 36 * 60);

  const where = {
    provider_id: providerId,
    is_deleted: false,
    status: { [Op.in]: ACTIVE_OCCUPANCY_STATUSES },
    scheduled_at: { [Op.gte]: dayStartUtc, [Op.lte]: dayEndUtc },
  };
  if (excludeBookingId) {
    where.id = { [Op.ne]: excludeBookingId };
  }

  const rows = await ServiceBooking.findAll({
    where,
    attributes: ['id', 'listing_id', 'scheduled_at', 'occupied_until', 'time_slot'],
    ...(transaction ? { transaction } : {}),
    ...(lock ? { lock } : {}),
  });

  // Filter strictly to those whose IST business calendar date matches `ymd`
  return rows.filter((b) => extractBusinessYmd(b.scheduled_at) === ymd);
};

const computeBookingBoundsMs = (bookingRow, fallbackOccupancyMinutes) => {
  const bStart = new Date(bookingRow.scheduled_at);
  let bStartMs = bStart.getTime();
  let bEndMs = bookingRow.occupied_until ? new Date(bookingRow.occupied_until).getTime() : NaN;
  if (!Number.isFinite(bEndMs) || bEndMs <= bStartMs) {
    const parsed = parseTimeSlotInterval(bookingRow.scheduled_at, bookingRow.time_slot, fallbackOccupancyMinutes);
    if (parsed.start && parsed.occupiedUntil) {
      bStartMs = parsed.start.getTime();
      bEndMs = parsed.occupiedUntil.getTime();
    } else {
      bEndMs = bStartMs + fallbackOccupancyMinutes * 60000;
    }
  }
  return { bStartMs, bEndMs };
};

/**
 * Computes authoritative available time slots + remaining capacity inventory for a listing on `targetDateStr` (YYYY-MM-DD).
 */
export const getAvailableSlotsForDate = async (listingId, targetDateStr) => {
  await ensureServiceListingSlotSchemaReady();

  const listing = await ServiceListing.findOne({
    where: { id: listingId, is_deleted: false },
    include: [
      { model: ServiceDurationOption, as: 'duration_option' },
      { model: ServiceBufferOption, as: 'buffer_option' },
      { model: ServiceBookingCapacity, as: 'booking_capacity' },
      { model: ServiceSlotDuration, as: 'slot_duration' },
    ],
  });

  if (!listing) {
    const err = new Error('Service listing not found');
    err.statusCode = 404;
    throw err;
  }

  const ymdParts = parseYmdParts(targetDateStr);
  if (!ymdParts) {
    const err = new Error('Invalid target date format. Expected YYYY-MM-DD');
    err.statusCode = 400;
    throw err;
  }

  const durationConfig = await resolveServiceDurationConfig(listing);
  const ServiceProviderProfile = (await import('../service_provider_profile/service_provider_profile.model.js')).default;
  const providerId = listing.provider_id;

  let providerProfile = null;
  if (providerId) {
    providerProfile = await ServiceProviderProfile.findOne({
      where: { [Op.or]: [{ id: providerId }, { user_id: providerId }], is_deleted: false },
    });
  }

  const policy = resolveEffectiveSlotPolicy(listing, providerProfile, durationConfig);
  const nowParts = getBusinessNowParts();
  const dayOffset = diffYmdDays(nowParts.ymd, ymdParts.ymd);

  const makeClosedResponse = (reason, extra = {}) => ({
    date: ymdParts.ymd,
    serverTimezone: BUSINESS_TIMEZONE,
    schedulingMode: policy.schedulingMode,
    durationMinutes: durationConfig.durationMinutes,
    bufferMinutes: durationConfig.bufferMinutes,
    totalOccupancyMinutes: policy.occupancyMinutes,
    slotDurationMinutes: policy.slotStepMinutes,
    capacity: policy.defaultCapacity,
    maxDailyBookings: policy.maxDailyBookings,
    dailyBookedCount: 0,
    dailyRemainingBookings: policy.maxDailyBookings,
    bookingHorizonDays: policy.bookingHorizonDays,
    minLeadTimeMinutes: policy.minLeadTimeMinutes,
    totalSlots: 0,
    availableSlotsCount: 0,
    totalRemainingSpots: 0,
    isListingAvailable: false,
    reason,
    slots: [],
    ...extra,
  });

  if (providerProfile && (providerProfile.vacation_mode === true || providerProfile.vacation_mode === 1)) {
    return makeClosedResponse('PROVIDER_ON_VACATION');
  }

  if (providerProfile && (providerProfile.is_online === false || providerProfile.is_online === 0)) {
    return makeClosedResponse('PROVIDER_OFFLINE');
  }

  if (dayOffset != null && dayOffset < 0) {
    return makeClosedResponse('PAST_DATE');
  }

  if (policy.bookingHorizonDays != null && dayOffset != null && dayOffset > policy.bookingHorizonDays) {
    return makeClosedResponse('OUTSIDE_BOOKING_HORIZON');
  }

  const dayState = resolveDayScheduleForYmd(policy, ymdParts);
  if (!dayState.isWorkingDay) {
    return makeClosedResponse(dayState.offReason || 'PROVIDER_OFF_DUTY');
  }

  const dayBookings = await fetchProviderDayBookings({ providerId, ymd: ymdParts.ymd });
  const dailyBookedCount = dayBookings.length;
  const dailyCapacityReached = policy.maxDailyBookings != null && dailyBookedCount >= policy.maxDailyBookings;
  const dailyRemainingBookings = policy.maxDailyBookings != null
    ? Math.max(0, policy.maxDailyBookings - dailyBookedCount)
    : null;

  const baseCandidates = generateBaseSlotsForYmd(policy, ymdParts, dayState);
  const cutoffMs = nowParts.nowMs + policy.minLeadTimeMinutes * 60000;
  const blockedSet = new Set(
    (Array.isArray(dayState.dayOverride?.blockedSlots) ? dayState.dayOverride.blockedSlots : [])
      .map((s) => String(s).trim()),
  );
  const capOverrides = dayState.dayOverride?.slotCapacityOverrides && typeof dayState.dayOverride.slotCapacityOverrides === 'object'
    ? dayState.dayOverride.slotCapacityOverrides
    : {};

  const slots = [];
  let availableSlotsCount = 0;
  let totalRemainingSpots = 0;

  for (const cand of baseCandidates) {
    const slotStartDate = buildBusinessDateFromYmdMinutes(ymdParts.ymd, cand.startMin);
    const slotEndDate = buildBusinessDateFromYmdMinutes(ymdParts.ymd, cand.endMin);
    const spanMinutes = cand.endMin - cand.startMin;
    const effectiveOccupancyMs = Math.max(spanMinutes, policy.occupancyMinutes) * 60000;
    const overlapEndMs = slotStartDate.getTime() + effectiveOccupancyMs;

    const inLunchBreak = policy.lunchStartMin != null && policy.lunchEndMin != null &&
      cand.startMin < policy.lunchEndMin && cand.endMin > policy.lunchStartMin;

    const isPast = slotStartDate.getTime() <= cutoffMs;
    const rangeKey24 = `${cand.start24} - ${cand.end24}`;
    const isManuallyBlocked = blockedSet.has(cand.slotLabel) || blockedSet.has(rangeKey24);

    let effectiveSlotCap = cand.capacity;
    if (capOverrides[cand.slotLabel] !== undefined) {
      effectiveSlotCap = Math.max(0, Number(capOverrides[cand.slotLabel]) || 0);
    } else if (capOverrides[rangeKey24] !== undefined) {
      effectiveSlotCap = Math.max(0, Number(capOverrides[rangeKey24]) || 0);
    }

    const overlapCount = dayBookings.filter((b) => {
      const { bStartMs, bEndMs } = computeBookingBoundsMs(b, policy.occupancyMinutes);
      return bStartMs < overlapEndMs && bEndMs > slotStartDate.getTime();
    }).length;

    const remainingCapacity = (dailyCapacityReached || isManuallyBlocked || effectiveSlotCap <= 0)
      ? 0
      : Math.max(0, effectiveSlotCap - overlapCount);

    const isAvailable =
      Boolean(listing.is_available) &&
      !inLunchBreak &&
      !isPast &&
      !dailyCapacityReached &&
      !isManuallyBlocked &&
      remainingCapacity > 0;

    let slotReason = 'AVAILABLE';
    if (!listing.is_available) slotReason = 'LISTING_PAUSED';
    else if (isManuallyBlocked) slotReason = 'BLOCKED_BY_PROVIDER';
    else if (inLunchBreak) slotReason = 'LUNCH_BREAK';
    else if (isPast) slotReason = 'PAST_TIME';
    else if (dailyCapacityReached) slotReason = 'DAILY_CAPACITY_REACHED';
    else if (remainingCapacity <= 0) slotReason = 'ALREADY_BOOKED';

    if (isAvailable) {
      availableSlotsCount += 1;
      totalRemainingSpots += remainingCapacity;
    }

    slots.push({
      id: cand.id,
      slot: cand.slotLabel,
      startTime: slotStartDate.toISOString(),
      endTime: slotEndDate.toISOString(),
      start24: cand.start24,
      end24: cand.end24,
      label: cand.label,
      source: cand.source,
      capacity: effectiveSlotCap,
      bookedCount: overlapCount,
      remainingCapacity,
      isBlockedByProvider: isManuallyBlocked,
      isAvailable,
      reason: slotReason,
    });
  }

  return {
    date: ymdParts.ymd,
    serverTimezone: BUSINESS_TIMEZONE,
    schedulingMode: policy.schedulingMode,
    durationMinutes: durationConfig.durationMinutes,
    bufferMinutes: durationConfig.bufferMinutes,
    totalOccupancyMinutes: policy.occupancyMinutes,
    slotDurationMinutes: policy.slotStepMinutes,
    capacity: policy.defaultCapacity,
    maxDailyBookings: policy.maxDailyBookings,
    dailyBookedCount,
    dailyRemainingBookings,
    bookingHorizonDays: policy.bookingHorizonDays,
    minLeadTimeMinutes: policy.minLeadTimeMinutes,
    totalSlots: slots.length,
    availableSlotsCount,
    totalRemainingSpots,
    isListingAvailable: Boolean(listing.is_available),
    reason: !listing.is_available
      ? 'LISTING_PAUSED'
      : dailyCapacityReached
        ? 'DAILY_CAPACITY_REACHED'
        : null,
    slots,
  };
};

/**
 * Authoritative booking & reschedule validation guard executed INSIDE DB transaction
 * after locking parent provider row. Enforces all working hours, holidays, lunch,
 * custom slots, lead time, booking horizon, daily cap, and concurrency limits.
 */
export const validateBookingSlotEligibility = async ({
  listing,
  providerProfile,
  scheduledAt,
  timeSlot,
  durationConfig,
  isEmergency = false,
  excludeBookingId = null,
  enforceScheduleWindow = true,
  transaction = null,
}) => {
  const interval = parseTimeSlotInterval(
    scheduledAt,
    timeSlot,
    durationConfig?.totalOccupancyMinutes || 60,
  );
  const ymdParts = parseYmdParts(interval.ymd || '');
  if (!ymdParts || !interval.start) {
    const err = new Error('Invalid booking date or time slot.');
    err.statusCode = 400;
    err.code = 'INVALID_SLOT';
    throw err;
  }

  const policy = resolveEffectiveSlotPolicy(listing, providerProfile, durationConfig);
  const nowParts = getBusinessNowParts();
  const dayOffset = diffYmdDays(nowParts.ymd, ymdParts.ymd);

  if (dayOffset != null && dayOffset < 0) {
    const err = new Error('Cannot book or reschedule to a past date.');
    err.statusCode = 400;
    err.code = 'PAST_DATE';
    throw err;
  }

  if (enforceScheduleWindow && policy.bookingHorizonDays != null && dayOffset != null && dayOffset > policy.bookingHorizonDays) {
    const err = new Error(`Bookings are only open up to ${policy.bookingHorizonDays} days in advance.`);
    err.statusCode = 400;
    err.code = 'OUTSIDE_BOOKING_HORIZON';
    throw err;
  }

  const dayState = resolveDayScheduleForYmd(policy, ymdParts);
  if (enforceScheduleWindow && !dayState.isWorkingDay) {
    const err = new Error(
      dayState.offReason === 'PROVIDER_HOLIDAY'
        ? 'The provider is on a scheduled holiday for this date.'
        : 'The service provider does not operate on this day.',
    );
    err.statusCode = 409;
    err.code = dayState.offReason || 'PROVIDER_OFF_DUTY';
    throw err;
  }

  const startMin = interval.startMinutes;
  const endMin = interval.endMinutes ?? (startMin != null ? startMin + policy.slotStepMinutes : null);
  const slotLabelNorm = startMin != null && endMin != null ? formatSlotRangeLabel(startMin, endMin) : String(timeSlot || '').trim();
  const range24Norm = startMin != null && endMin != null ? `${formatMinutesTo24h(startMin)} - ${formatMinutesTo24h(endMin)}` : '';

  const blockedSet = new Set(
    (Array.isArray(dayState.dayOverride?.blockedSlots) ? dayState.dayOverride.blockedSlots : [])
      .map((s) => String(s).trim()),
  );
  if (
    enforceScheduleWindow &&
    (blockedSet.has(String(timeSlot || '').trim()) || blockedSet.has(slotLabelNorm) || (range24Norm && blockedSet.has(range24Norm)))
  ) {
    const err = new Error('This time slot has been manually paused or blocked by the provider for this date.');
    err.statusCode = 409;
    err.code = 'BLOCKED_BY_PROVIDER';
    throw err;
  }

  const baseCandidates = generateBaseSlotsForYmd(policy, ymdParts, dayState);
  const matchedCandidate = baseCandidates.find((c) => {
    if (c.slotLabel === slotLabelNorm || c.slotLabel === String(timeSlot || '').trim()) return true;
    return startMin != null && c.startMin === startMin && endMin != null && c.endMin === endMin;
  });

  if (enforceScheduleWindow && policy.hasExplicitSchedule) {
    if (policy.schedulingMode === 'CUSTOM' && !matchedCandidate) {
      const err = new Error('Please choose one of the provider’s configured custom time slots.');
      err.statusCode = 409;
      err.code = 'SLOT_UNAVAILABLE';
      throw err;
    }

    if (!matchedCandidate && startMin != null) {
      if (startMin < dayState.workStartMin || (endMin != null && endMin > dayState.workEndMin) || startMin >= dayState.workEndMin) {
        const err = new Error('Requested slot is outside the provider’s operational working hours.');
        err.statusCode = 409;
        err.code = 'OUTSIDE_WORKING_HOURS';
        throw err;
      }
    }

    if (
      policy.lunchStartMin != null &&
      policy.lunchEndMin != null &&
      startMin != null &&
      endMin != null &&
      startMin < policy.lunchEndMin &&
      endMin > policy.lunchStartMin
    ) {
      const err = new Error('Requested slot falls during the provider’s lunch break window.');
      err.statusCode = 409;
      err.code = 'LUNCH_BREAK';
      throw err;
    }

    const bypassLeadTime = isEmergency && policy.acceptSameDayEmergency;
    const cutoffMs = nowParts.nowMs + policy.minLeadTimeMinutes * 60000;
    if (!bypassLeadTime && interval.start.getTime() <= cutoffMs) {
      const err = new Error(
        policy.minLeadTimeMinutes > 0
          ? `This slot requires at least ${policy.minLeadTimeMinutes} minutes advance notice.`
          : 'This time slot has already passed.',
      );
      err.statusCode = 400;
      err.code = 'PAST_OR_LEAD_TIME_VIOLATION';
      throw err;
    }
  }

  const dayBookings = await fetchProviderDayBookings({
    providerId: listing.provider_id || providerProfile?.id,
    ymd: ymdParts.ymd,
    excludeBookingId,
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });

  if (enforceScheduleWindow && policy.maxDailyBookings != null && dayBookings.length >= policy.maxDailyBookings) {
    const err = new Error(`Provider has reached the maximum daily booking cap (${policy.maxDailyBookings}/day) for ${ymdParts.ymd}.`);
    err.statusCode = 409;
    err.code = 'DAILY_CAPACITY_REACHED';
    throw err;
  }

  let effectiveCapacity = matchedCandidate ? matchedCandidate.capacity : policy.defaultCapacity;
  const capOverrides = dayState.dayOverride?.slotCapacityOverrides || {};
  if (capOverrides[slotLabelNorm] !== undefined) {
    effectiveCapacity = Math.max(0, Number(capOverrides[slotLabelNorm]) || 0);
  } else if (range24Norm && capOverrides[range24Norm] !== undefined) {
    effectiveCapacity = Math.max(0, Number(capOverrides[range24Norm]) || 0);
  } else if (capOverrides[String(timeSlot || '').trim()] !== undefined) {
    effectiveCapacity = Math.max(0, Number(capOverrides[String(timeSlot || '').trim()]) || 0);
  }

  const newStartMs = interval.start.getTime();
  const newEndMs = interval.occupiedUntil.getTime();
  const conflictingCount = dayBookings.filter((b) => {
    if (b.time_slot && b.time_slot === timeSlot && extractBusinessYmd(b.scheduled_at) === ymdParts.ymd) {
      return true;
    }
    const { bStartMs, bEndMs } = computeBookingBoundsMs(b, policy.occupancyMinutes);
    return bStartMs < newEndMs && bEndMs > newStartMs;
  }).length;

  if (effectiveCapacity <= 0 || conflictingCount >= effectiveCapacity) {
    const err = new Error('This time slot is no longer available due to existing booking occupancy. Please choose another time slot.');
    err.statusCode = 409;
    err.code = 'SLOT_CAPACITY_FULL';
    throw err;
  }

  return {
    scheduledStart: interval.start,
    occupiedUntil: interval.occupiedUntil,
    ymd: ymdParts.ymd,
    normalizedTimeSlot: matchedCandidate ? matchedCandidate.slotLabel : String(timeSlot).trim(),
    effectiveCapacity,
    bookedBefore: conflictingCount,
    remainingAfter: Math.max(0, effectiveCapacity - conflictingCount - 1),
  };
};
