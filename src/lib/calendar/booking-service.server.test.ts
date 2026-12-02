import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  createBooking,
  rescheduleBooking,
  cancelBooking,
  getBooking,
  createPaymentRequiredBooking,
  BookingError,
  type CreateBookingInput,
  type CreatePaymentRequiredBookingInput,
} from "./booking-service.server.ts";
import { CalendarProviderError, type CalendarProvider } from "./calendar-provider.ts";

/**
 * Generic scripted fake Supabase client: every terminal call (maybeSingle/
 * single/the bare promise from a filter chain like .limit()) consumes the
 * next entry from `script`, in call order. Good enough for these
 * sequential, single-threaded service functions.
 */
function makeFakeSupabase(script: { result: unknown }[]) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  let i = 0;

  function consume(table: string, method: string, ...args: unknown[]) {
    calls.push({ table, method, args });
    const entry = script[i];
    i++;
    if (!entry)
      throw new Error(`test bug: no scripted response for call #${i} (${table}.${method})`);
    return entry.result;
  }

  function chain(table: string) {
    const self = {
      select: (...a: unknown[]) => {
        calls.push({ table, method: "select", args: a });
        return self;
      },
      eq: (...a: unknown[]) => {
        calls.push({ table, method: "eq", args: a });
        return self;
      },
      neq: (...a: unknown[]) => {
        calls.push({ table, method: "neq", args: a });
        return self;
      },
      is: (...a: unknown[]) => {
        calls.push({ table, method: "is", args: a });
        return self;
      },
      not: (...a: unknown[]) => {
        calls.push({ table, method: "not", args: a });
        return self;
      },
      lt: (...a: unknown[]) => {
        calls.push({ table, method: "lt", args: a });
        return self;
      },
      gt: (...a: unknown[]) => {
        calls.push({ table, method: "gt", args: a });
        return self;
      },
      limit: (...a: unknown[]) => Promise.resolve(consume(table, "limit", ...a)),
      maybeSingle: () => Promise.resolve(consume(table, "maybeSingle")),
      single: () => Promise.resolve(consume(table, "single")),
      // The real supabase-js builder is itself awaitable at any point, no
      // terminal .single()/.maybeSingle()/.limit() required — e.g. a
      // guarded confirm UPDATE in this codebase is written as
      // `.update(p).eq("id", x).eq("status", y).select("id, ...")` and
      // then destructured directly with `await`. This makes the fake the
      // same way, consuming the next scripted response.
      then: (onFulfilled: (v: unknown) => unknown, onRejected?: (r: unknown) => unknown) =>
        Promise.resolve(consume(table, "then")).then(onFulfilled, onRejected),
    };
    return self;
  }

  const client = {
    from(table: string) {
      return {
        select: (...a: unknown[]) => {
          calls.push({ table, method: "select", args: a });
          return chain(table);
        },
        insert: (payload: unknown) => {
          calls.push({ table, method: "insert", args: [payload] });
          return chain(table);
        },
        upsert: (payload: unknown, opts: unknown) => {
          calls.push({ table, method: "upsert", args: [payload, opts] });
          return chain(table);
        },
        update: (payload: unknown) => {
          calls.push({ table, method: "update", args: [payload] });
          return chain(table);
        },
      };
    },
    rpc: (fnName: string, args: unknown) => Promise.resolve(consume(fnName, "rpc", args)),
  };
  return { client: client as never, calls };
}

function fakeProvider(overrides: Partial<CalendarProvider> = {}): CalendarProvider {
  return {
    listCalendars: async () => [],
    getBusyPeriods: async () => [],
    createEvent: async (input) => ({
      id: "google-event-1",
      title: input.title,
      description: input.description,
      start: input.startIso,
      end: input.endIso,
      status: "confirmed",
    }),
    updateEvent: async (_c, _e, input) => ({
      id: "google-event-1",
      title: input.title ?? "",
      description: input.description,
      start: input.startIso ?? "",
      end: input.endIso ?? "",
      status: "confirmed",
    }),
    deleteEvent: async () => {},
    getEvent: async () => null,
    ...overrides,
  };
}

const BASE_INPUT: CreateBookingInput = {
  organizationId: "org-1",
  businessId: "biz-1",
  calendarConnectionId: "conn-1",
  calendarId: "clinic-cal",
  customerName: "Rahul",
  customerPhone: "+911234567890",
  startIso: "2026-09-25T10:30:00.000Z",
  endIso: "2026-09-25T11:00:00.000Z",
  timezone: "Asia/Kolkata",
  source: "voice",
  businessName: "ABC Dental Clinic",
};

describe("createBooking", () => {
  test("happy path: no idempotency key, no conflict -> atomic RPC create, create event, confirm", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      {
        result: {
          data: {
            id: "booking-1",
            status: "PENDING_CONFIRMATION",
            start_at: BASE_INPUT.startIso,
            end_at: BASE_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
          },
          error: null,
        },
      }, // create_booking_atomic RPC
      {
        result: {
          data: [
            {
              id: "booking-1",
              status: "CONFIRMED",
              start_at: BASE_INPUT.startIso,
              end_at: BASE_INPUT.endIso,
              timezone: "Asia/Kolkata",
              google_event_id: "google-event-1",
              contact_id: "contact-1",
            },
          ],
          error: null,
        },
      }, // confirm update
    ]);
    const provider = fakeProvider();

    const result = await createBooking(client, provider, BASE_INPUT);
    assert.equal(result.status, "CONFIRMED");
    assert.equal(result.googleEventId, "google-event-1");

    const rpcCall = calls.find((c) => c.table === "create_booking_atomic" && c.method === "rpc");
    const payload = rpcCall!.args[0] as Record<string, unknown>;
    assert.equal(payload["p_status"], "PENDING_CONFIRMATION");
    assert.equal(
      calls.filter((c) => c.table === "bookings" && c.method === "insert").length,
      0,
      "the direct .insert() path must no longer be used — creation goes through the atomic RPC",
    );
  });

  test("idempotent retry: an existing booking with the same key is returned, no new insert/event", async () => {
    const { client, calls } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-existing",
            status: "CONFIRMED",
            start_at: BASE_INPUT.startIso,
            end_at: BASE_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: "google-event-1",
            contact_id: "contact-1",
          },
          error: null,
        },
      },
    ]);
    let eventCreated = false;
    const provider = fakeProvider({
      createEvent: async () => {
        eventCreated = true;
        throw new Error("must not be called");
      },
    });

    const result = await createBooking(client, provider, {
      ...BASE_INPUT,
      idempotencyKey: "retry-key-1",
    });
    assert.equal(result.id, "booking-existing");
    assert.equal(eventCreated, false);
    assert.equal(calls.filter((c) => c.table === "bookings" && c.method === "insert").length, 0);
  });

  test("rejects a slot the atomic RPC's own overlap check finds already booked, before any event is created", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      { result: { data: null, error: { message: "SLOT_NO_LONGER_AVAILABLE" } } }, // RPC conflict
    ]);
    let eventCreated = false;
    const provider = fakeProvider({
      createEvent: async () => {
        eventCreated = true;
        throw new Error("must not be called");
      },
    });
    await assert.rejects(
      () => createBooking(client, provider, BASE_INPUT),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_NO_LONGER_AVAILABLE");
        return true;
      },
    );
    assert.equal(eventCreated, false);
    assert.equal(calls.filter((c) => c.table === "bookings" && c.method === "insert").length, 0);
  });

  test("rejects a slot the EXTERNAL calendar's own busy periods show as taken, before the atomic RPC is even called", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
    ]);
    const provider = fakeProvider({
      getBusyPeriods: async () => [{ start: BASE_INPUT.startIso, end: BASE_INPUT.endIso }],
    });
    await assert.rejects(
      () => createBooking(client, provider, BASE_INPUT),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_NO_LONGER_AVAILABLE");
        return true;
      },
    );
    assert.equal(
      calls.filter((c) => c.method === "rpc").length,
      0,
      "an external conflict is caught before the atomic RPC is ever called",
    );
  });

  test("rejects end time before or equal to start time without touching the database", async () => {
    const { client, calls } = makeFakeSupabase([]);
    const provider = fakeProvider();
    await assert.rejects(
      () => createBooking(client, provider, { ...BASE_INPUT, endIso: BASE_INPUT.startIso }),
      BookingError,
    );
    assert.equal(calls.length, 0);
  });

  test("a duplicate-key DB error from the atomic RPC (should be rare given its own advisory lock, but any other insert path could still hit the exact-start index) is reported as SLOT_NO_LONGER_AVAILABLE, not a raw DB error", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      { result: { data: null, error: { code: "23505", message: "duplicate key" } } }, // RPC races and loses
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () => createBooking(client, provider, BASE_INPUT),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_NO_LONGER_AVAILABLE");
        return true;
      },
    );
  });

  test("reconciliation: booking is inserted but the Google event fails -> marked CALENDAR_SYNC_FAILED, never silently lost", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      {
        result: {
          data: {
            id: "booking-1",
            status: "PENDING_CONFIRMATION",
            start_at: BASE_INPUT.startIso,
            end_at: BASE_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
          },
          error: null,
        },
      }, // create_booking_atomic RPC
      {
        result: {
          data: [
            {
              id: "booking-1",
              status: "CALENDAR_SYNC_FAILED",
              start_at: BASE_INPUT.startIso,
              end_at: BASE_INPUT.endIso,
              timezone: "Asia/Kolkata",
              google_event_id: null,
              contact_id: "contact-1",
            },
          ],
          error: null,
        },
      }, // reconciliation update
    ]);
    const provider = fakeProvider({
      createEvent: async () => {
        throw new CalendarProviderError(
          "CALENDAR_UNAVAILABLE",
          "Google Calendar is temporarily unavailable.",
          true,
        );
      },
    });

    // The booking is saved and holds the slot — it is returned with its real
    // CALENDAR_SYNC_FAILED status (never reported as a failed booking, and
    // never as CONFIRMED).
    const result = await createBooking(client, provider, BASE_INPUT);
    assert.equal(result.id, "booking-1");
    assert.equal(result.status, "CALENDAR_SYNC_FAILED");
    assert.equal(result.googleEventId, null);

    const reconcileUpdate = calls.find(
      (c) =>
        c.table === "bookings" &&
        c.method === "update" &&
        (c.args[0] as Record<string, unknown>)["status"] === "CALENDAR_SYNC_FAILED",
    );
    assert.ok(reconcileUpdate, "expected a CALENDAR_SYNC_FAILED reconciliation update");
    const metadata = (reconcileUpdate!.args[0] as Record<string, unknown>)["metadata"] as Record<
      string,
      unknown
    >;
    const { calendar_sync_next_attempt_at: nextAttemptAt, ...recorded } = metadata;
    assert.deepEqual(
      recorded,
      {
        calendar_sync_error: "Google Calendar is temporarily unavailable.",
        calendar_sync_attempts: 0,
      },
      "the sync failure is recorded for staff, with no automatic retry made yet",
    );
    // The first automatic retry is scheduled ~5 minutes out (backoff).
    const delayMs = new Date(String(nextAttemptAt)).getTime() - Date.now();
    assert.ok(delayMs > 4 * 60_000 && delayMs <= 5 * 60_000, `retry scheduled ${delayMs}ms out`);
  });

  test("reconciliation lost to a concurrent cancellation: the Google failure still propagates — nothing is reported as saved", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      {
        result: {
          data: {
            id: "booking-1",
            status: "PENDING_CONFIRMATION",
            start_at: BASE_INPUT.startIso,
            end_at: BASE_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
          },
          error: null,
        },
      },
      { result: { data: [], error: null } }, // guarded update matched nothing
    ]);
    const provider = fakeProvider({
      createEvent: async () => {
        throw new CalendarProviderError("CALENDAR_UNAVAILABLE", "Unavailable.", true);
      },
    });
    await assert.rejects(() => createBooking(client, provider, BASE_INPUT), CalendarProviderError);
  });
});

/** Polls (microtask/macrotask ticks only, no real delay) until `predicate()` is true. */
async function waitUntil(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("test bug: waitUntil exceeded maxTicks without predicate becoming true");
}

describe("createBooking — the confirmation race (regression)", () => {
  test(
    "a concurrent cancellation that lands while the Google Calendar event is still being created: " +
      "the booking is never revived to CONFIRMED and the now-orphaned event is deleted",
    async () => {
      const { client, calls } = makeFakeSupabase([
        { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
        {
          result: {
            data: {
              id: "booking-1",
              status: "PENDING_CONFIRMATION",
              start_at: BASE_INPUT.startIso,
              end_at: BASE_INPUT.endIso,
              timezone: "Asia/Kolkata",
              google_event_id: null,
              contact_id: "contact-1",
            },
            error: null,
          },
        }, // create_booking_atomic RPC
        // The confirm UPDATE's own `.eq("status", "PENDING_CONFIRMATION")`
        // guard matches zero rows — standing in for a concurrent
        // cancel_booking_atomic call having already cancelled this exact
        // booking while the paused createEvent() call below was in flight.
        { result: { data: [], error: null } },
      ]);

      let createEventCalled = false;
      let resolveGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      const deleteEventCalls: { calendarId: string; eventId: string }[] = [];
      const provider = fakeProvider({
        createEvent: async (input) => {
          createEventCalled = true;
          await gate;
          return {
            id: "google-event-99",
            title: input.title,
            description: input.description,
            start: input.startIso,
            end: input.endIso,
            status: "confirmed",
          };
        },
        deleteEvent: async (calendarId, eventId) => {
          deleteEventCalls.push({ calendarId, eventId });
        },
      });

      const resultPromise = createBooking(client, provider, BASE_INPUT);
      await waitUntil(() => createEventCalled);
      resolveGate();

      await assert.rejects(
        resultPromise,
        /cancelled before its calendar event could be confirmed/i,
      );

      assert.deepEqual(deleteEventCalls, [
        { calendarId: BASE_INPUT.calendarId, eventId: "google-event-99" },
      ]);

      const bookingUpdateCalls = calls.filter(
        (c) => c.table === "bookings" && c.method === "update",
      );
      assert.equal(
        bookingUpdateCalls.length,
        1,
        "exactly one guarded confirm UPDATE must have been attempted — never a second write reviving the booking",
      );
      const eqCalls = calls.filter((c) => c.table === "bookings" && c.method === "eq");
      assert.ok(
        eqCalls.some((c) => c.args[0] === "status" && c.args[1] === "PENDING_CONFIRMATION"),
        'expected the confirm UPDATE to include .eq("status", "PENDING_CONFIRMATION")',
      );
    },
  );

  test(
    "a concurrent race combined with a cleanup failure: the error is surfaced for reconciliation " +
      "and the booking is never revived",
    async () => {
      const { client, calls } = makeFakeSupabase([
        { result: { data: { id: "contact-1" }, error: null } },
        {
          result: {
            data: {
              id: "booking-1",
              status: "PENDING_CONFIRMATION",
              start_at: BASE_INPUT.startIso,
              end_at: BASE_INPUT.endIso,
              timezone: "Asia/Kolkata",
              google_event_id: null,
              contact_id: "contact-1",
            },
            error: null,
          },
        },
        { result: { data: [], error: null } },
      ]);

      const provider = fakeProvider({
        createEvent: async (input) => ({
          id: "google-event-99",
          title: input.title,
          description: input.description,
          start: input.startIso,
          end: input.endIso,
          status: "confirmed",
        }),
        deleteEvent: async () => {
          throw new CalendarProviderError(
            "CALENDAR_ACCESS_DENIED",
            "ClickAI no longer has permission to access this Google Calendar.",
          );
        },
      });

      await assert.rejects(createBooking(client, provider, BASE_INPUT), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /lost the confirmation race/i);
        assert.match(err.message, /manual.*reconciliation/i);
        return true;
      });

      const bookingUpdateCalls = calls.filter(
        (c) => c.table === "bookings" && c.method === "update",
      );
      assert.equal(
        bookingUpdateCalls.length,
        1,
        "the failed cleanup must never fall back to writing anything else onto the booking row",
      );
    },
  );
});

/**
 * Server-side schedule/override enforcement at booking time (spec section
 * 5: "the backend must reject... a slot outside the hospital's working
 * schedule... a closed slot or full-day closure... a slot not approved by
 * an applicable daily override" — "client-side validation is
 * insufficient"). As of
 * 20261009120000_atomic_schedule_validation_and_locking.sql, this
 * validation runs INSIDE create_booking_atomic's own transaction
 * (validate_booking_schedule) — closing the race where a staff member
 * could close the slot in the window between a separate JS-level check
 * and the atomic insert. createBooking() itself no longer does its own
 * schedule check at all; its only remaining job is mapping the RPC's
 * SLOT_OUTSIDE_SCHEDULE exception to a BookingError, same as it already
 * does for SLOT_NO_LONGER_AVAILABLE. The precedence rules THEMSELVES
 * (full-day closure, override open/close, weekly hours) are exercised
 * against real PostgreSQL in this session's own concurrency verification
 * (see the final report) and by business_effective_open_ranges's own
 * migration test — this describe block only verifies the JS-side mapping.
 */
describe("createBooking — maps the RPC's authoritative schedule rejection", () => {
  test("SLOT_OUTSIDE_SCHEDULE from create_booking_atomic is mapped to a BookingError with that code, never a raw Postgres error", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      { result: { data: null, error: { message: "SLOT_OUTSIDE_SCHEDULE" } } }, // RPC: schedule rejection
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () => createBooking(client, provider, BASE_INPUT),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_OUTSIDE_SCHEDULE");
        return true;
      },
    );
  });
});

describe("createBooking — Google Calendar optional: no provider/calendarId given", () => {
  test("confirms directly (CONFIRMED, no google_event_id), never calls provider.createEvent or provider.getBusyPeriods", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      {
        result: {
          data: {
            id: "booking-1",
            status: "CONFIRMED", // the RPC itself inserts CONFIRMED when p_status asked for it
            start_at: BASE_INPUT.startIso,
            end_at: BASE_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
          },
          error: null,
        },
      }, // create_booking_atomic RPC
    ]);
    let getBusyPeriodsCalled = false;
    let createEventCalled = false;
    const provider = fakeProvider({
      getBusyPeriods: async () => {
        getBusyPeriodsCalled = true;
        return [];
      },
      createEvent: async () => {
        createEventCalled = true;
        throw new Error("must not be called — no calendar connection was given");
      },
    });

    const result = await createBooking(client, null, {
      ...BASE_INPUT,
      calendarConnectionId: undefined,
      calendarId: undefined,
    });

    assert.equal(result.status, "CONFIRMED");
    assert.equal(result.googleEventId, null);
    assert.equal(
      getBusyPeriodsCalled,
      false,
      "no external calendar to recheck busy periods against",
    );
    assert.equal(createEventCalled, false, "no event should ever be created");
    void provider; // confirms the function works even when a provider IS supplied but no connection id is (not exercised above — see the next test)

    const rpcCall = calls.find((c) => c.table === "create_booking_atomic" && c.method === "rpc");
    const payload = rpcCall!.args[0] as Record<string, unknown>;
    assert.equal(
      payload["p_status"],
      "CONFIRMED",
      "no calendar to wait on -> insert directly as CONFIRMED",
    );
    assert.equal(payload["p_calendar_connection_id"], null);
  });

  test("a provider IS supplied but calendarId is not: still confirms directly, never calls the provider", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      {
        result: {
          data: {
            id: "booking-2",
            status: "CONFIRMED",
            start_at: BASE_INPUT.startIso,
            end_at: BASE_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
          },
          error: null,
        },
      },
    ]);
    const provider = fakeProvider({
      getBusyPeriods: async () => {
        throw new Error("must not be called — no calendarId was given");
      },
    });

    const result = await createBooking(client, provider, {
      ...BASE_INPUT,
      calendarConnectionId: undefined,
      calendarId: undefined,
    });
    assert.equal(result.status, "CONFIRMED");
  });
});

describe("rescheduleBooking — Google Calendar optional", () => {
  test("a booking with no google_event_id succeeds with provider=null, no calendar call attempted", async () => {
    const { client, calls } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            organization_id: "org-1",
            business_id: "biz-1",
            calendar_connection_id: null,
            service_id: null,
            agent_config_id: null,
            contact_id: null,
            status: "RESCHEDULED",
            start_at: "2026-09-26T10:30:00.000Z",
            end_at: "2026-09-26T11:00:00.000Z",
            timezone: "Asia/Kolkata",
            customer_name: null,
            customer_phone: null,
            customer_email: null,
            google_event_id: null,
            source: "voice",
            idempotency_key: null,
            notes: null,
            metadata: {},
            hold_expires_at: null,
            call_id: null,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
          error: null,
        },
      },
    ]);

    const result = await rescheduleBooking(client, null, {
      organizationId: "org-1",
      bookingId: "booking-1",
      calendarId: undefined,
      newStartIso: "2026-09-26T10:30:00.000Z",
      newEndIso: "2026-09-26T11:00:00.000Z",
    });
    assert.equal(result.status, "RESCHEDULED");
    assert.equal(
      calls.filter((c) => c.table === "bookings" && c.method === "update").length,
      0,
      "no reconciliation write should happen when there was never a calendar event to update",
    );
  });
});

describe("cancelBooking — Google Calendar optional", () => {
  test("a booking with no google_event_id succeeds with provider=null, no calendar call attempted", async () => {
    const { client } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            status: "CANCELLED",
            start_at: "2026-09-25T10:30:00.000Z",
            end_at: "2026-09-25T11:00:00.000Z",
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: null,
          },
          error: null,
        },
      },
    ]);
    const result = await cancelBooking(client, null, {
      organizationId: "org-1",
      bookingId: "booking-1",
      calendarId: undefined,
    });
    assert.equal(result.status, "CANCELLED");
  });
});

describe("rescheduleBooking", () => {
  test("happy path: calls the atomic RPC, updates the Google event, returns RESCHEDULED", async () => {
    const { client, calls } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            organization_id: "org-1",
            business_id: "biz-1",
            calendar_connection_id: "conn-1",
            service_id: null,
            agent_config_id: null,
            contact_id: null,
            status: "RESCHEDULED",
            start_at: "2026-09-26T10:30:00.000Z",
            end_at: "2026-09-26T11:00:00.000Z",
            timezone: "Asia/Kolkata",
            customer_name: null,
            customer_phone: null,
            customer_email: null,
            google_event_id: "google-event-1",
            source: "voice",
            idempotency_key: null,
            notes: null,
            metadata: {},
            hold_expires_at: null,
            call_id: null,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
          error: null,
        },
      }, // reschedule_booking_atomic RPC
    ]);
    let updatedEvent = false;
    const provider = fakeProvider({
      updateEvent: async () => {
        updatedEvent = true;
        return {
          id: "google-event-1",
          title: "",
          description: undefined,
          start: "",
          end: "",
          status: "confirmed",
        };
      },
    });

    const result = await rescheduleBooking(client, provider, {
      organizationId: "org-1",
      bookingId: "booking-1",
      calendarId: "clinic-cal",
      newStartIso: "2026-09-26T10:30:00.000Z",
      newEndIso: "2026-09-26T11:00:00.000Z",
    });
    assert.equal(result.status, "RESCHEDULED");
    assert.equal(updatedEvent, true);
    // Exactly one DB call (the atomic RPC) — no separate JS-level reads or
    // checks remain; the whole thing is one database round trip.
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.table, "reschedule_booking_atomic");
    assert.deepEqual(calls[0]!.args[0], {
      p_organization_id: "org-1",
      p_booking_id: "booking-1",
      p_new_start_at: "2026-09-26T10:30:00.000Z",
      p_new_end_at: "2026-09-26T11:00:00.000Z",
    });
  });

  test("maps the RPC's BOOKING_NOT_FOUND (nonexistent id or cross-org access) to a BookingError NOT_FOUND", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: null, error: new Error("BOOKING_NOT_FOUND") } },
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        rescheduleBooking(client, provider, {
          organizationId: "org-1",
          bookingId: "booking-1",
          calendarId: "c",
          newStartIso: "2026-09-26T10:30:00.000Z",
          newEndIso: "2026-09-26T11:00:00.000Z",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "NOT_FOUND");
        return true;
      },
    );
  });

  test("maps the RPC's BOOKING_NOT_RESCHEDULABLE (e.g. already cancelled) to a BookingError NOT_RESCHEDULABLE", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: null, error: new Error("BOOKING_NOT_RESCHEDULABLE") } },
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        rescheduleBooking(client, provider, {
          organizationId: "org-1",
          bookingId: "booking-1",
          calendarId: "c",
          newStartIso: "2026-09-26T10:30:00.000Z",
          newEndIso: "2026-09-26T11:00:00.000Z",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "NOT_RESCHEDULABLE");
        return true;
      },
    );
  });

  test("maps the RPC's SLOT_NO_LONGER_AVAILABLE (destination conflicts with another active booking) to the same error as before", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: null, error: new Error("SLOT_NO_LONGER_AVAILABLE") } },
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        rescheduleBooking(client, provider, {
          organizationId: "org-1",
          bookingId: "booking-1",
          calendarId: "c",
          newStartIso: "2026-09-26T10:30:00.000Z",
          newEndIso: "2026-09-26T11:00:00.000Z",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_NO_LONGER_AVAILABLE");
        return true;
      },
    );
  });

  test("maps the RPC's SLOT_OUTSIDE_SCHEDULE (destination outside hours, or inside a closure) to the same error as before", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: null, error: new Error("SLOT_OUTSIDE_SCHEDULE") } },
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        rescheduleBooking(client, provider, {
          organizationId: "org-1",
          bookingId: "booking-1",
          calendarId: "c",
          newStartIso: "2026-09-26T10:30:00.000Z",
          newEndIso: "2026-09-26T11:00:00.000Z",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_OUTSIDE_SCHEDULE");
        return true;
      },
    );
  });

  test("reconciliation: the DB reschedule succeeds but the Google update fails -> marked CALENDAR_SYNC_FAILED, error still propagates", async () => {
    const { client, calls } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            status: "RESCHEDULED",
            start_at: "2026-09-26T10:30:00.000Z",
            end_at: "2026-09-26T11:00:00.000Z",
            timezone: "Asia/Kolkata",
            google_event_id: "google-event-1",
            contact_id: null,
          },
          error: null,
        },
      }, // reschedule_booking_atomic RPC (already committed in the DB)
      { result: { data: [{ id: "booking-1" }], error: null } }, // the reconciling .update() to CALENDAR_SYNC_FAILED
    ]);
    const provider = fakeProvider({
      updateEvent: async () => {
        throw new CalendarProviderError("CALENDAR_UNAVAILABLE", "Google is temporarily down.");
      },
    });

    await assert.rejects(() =>
      rescheduleBooking(client, provider, {
        organizationId: "org-1",
        bookingId: "booking-1",
        calendarId: "clinic-cal",
        newStartIso: "2026-09-26T10:30:00.000Z",
        newEndIso: "2026-09-26T11:00:00.000Z",
      }),
    );
    const reconcileCall = calls.find((c) => c.table === "bookings" && c.method === "update");
    assert.ok(reconcileCall, "expected a reconciling update() call to CALENDAR_SYNC_FAILED");
    assert.deepEqual(reconcileCall!.args[0], {
      status: "CALENDAR_SYNC_FAILED",
      metadata: { calendar_sync_error: "Google is temporarily down." },
    });
    const eqCalls = calls.filter((c) => c.table === "bookings" && c.method === "eq");
    assert.ok(
      eqCalls.some((c) => c.args[0] === "status" && c.args[1] === "RESCHEDULED"),
      'expected the reconciling CALENDAR_SYNC_FAILED update to include .eq("status", "RESCHEDULED")',
    );
  });

  test(
    "a concurrent cancellation that lands while the Google Calendar updateEvent() call is in flight: " +
      "the booking is left CANCELLED, not overwritten to CALENDAR_SYNC_FAILED",
    async () => {
      const { client, calls } = makeFakeSupabase([
        {
          result: {
            data: {
              id: "booking-1",
              status: "RESCHEDULED",
              start_at: "2026-09-26T10:30:00.000Z",
              end_at: "2026-09-26T11:00:00.000Z",
              timezone: "Asia/Kolkata",
              google_event_id: "google-event-1",
              contact_id: null,
            },
            error: null,
          },
        }, // reschedule_booking_atomic RPC (already committed in the DB)
        // The guarded CALENDAR_SYNC_FAILED write's own
        // `.eq("status", "RESCHEDULED")` matches zero rows — standing in
        // for a concurrent cancel_booking_atomic call having already
        // cancelled this exact booking while updateEvent() was in flight.
        { result: { data: [], error: null } },
      ]);
      const provider = fakeProvider({
        updateEvent: async () => {
          throw new CalendarProviderError("CALENDAR_UNAVAILABLE", "Google is temporarily down.");
        },
      });

      await assert.rejects(() =>
        rescheduleBooking(client, provider, {
          organizationId: "org-1",
          bookingId: "booking-1",
          calendarId: "clinic-cal",
          newStartIso: "2026-09-26T10:30:00.000Z",
          newEndIso: "2026-09-26T11:00:00.000Z",
        }),
      );

      const updateCalls = calls.filter((c) => c.table === "bookings" && c.method === "update");
      assert.equal(
        updateCalls.length,
        1,
        "exactly one guarded CALENDAR_SYNC_FAILED attempt must have been made — the lost race must never produce a second write",
      );
    },
  );
});

describe("cancelBooking", () => {
  test("happy path: calls the atomic RPC, then deletes the Google event using the RPC's own returned id", async () => {
    const { client, calls } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            status: "CANCELLED",
            start_at: "s",
            end_at: "e",
            timezone: "Asia/Kolkata",
            google_event_id: "google-event-1",
            contact_id: null,
          },
          error: null,
        },
      }, // cancel_booking_atomic RPC
      { result: { data: [], error: null } }, // its CANCELLED payment requests: none with a link
    ]);
    let deleted = false;
    const provider = fakeProvider({
      deleteEvent: async () => {
        deleted = true;
      },
    });

    const result = await cancelBooking(client, provider, {
      organizationId: "org-1",
      bookingId: "booking-1",
      calendarId: "c",
    });
    assert.equal(result.status, "CANCELLED");
    assert.equal(deleted, true);
    assert.equal(calls[0]!.table, "cancel_booking_atomic");
    assert.deepEqual(calls[0]!.args[0], {
      p_organization_id: "org-1",
      p_booking_id: "booking-1",
      p_reason: null,
    });
    // Then: only this organization's booking's closed, never-paid requests
    // are looked up, to cancel their links at Razorpay.
    const lookup = calls.slice(1).map((c) => [c.table, c.method, ...c.args]);
    assert.deepEqual(lookup, [
      ["payment_requests", "select", "*"],
      ["payment_requests", "eq", "organization_id", "org-1"],
      ["payment_requests", "eq", "booking_id", "booking-1"],
      ["payment_requests", "eq", "status", "CANCELLED"],
      ["payment_requests", "is", "captured_at", null],
      ["payment_requests", "then"],
    ]);
  });

  test("cancelling a booking whose Google event is already gone still succeeds (idempotent)", async () => {
    const { client } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            status: "CANCELLED",
            start_at: "s",
            end_at: "e",
            timezone: "Asia/Kolkata",
            google_event_id: "google-event-1",
            contact_id: null,
          },
          error: null,
        },
      },
    ]);
    const provider = fakeProvider({
      deleteEvent: async () => {
        throw new CalendarProviderError(
          "CALENDAR_NOT_FOUND",
          "That calendar or event could not be found.",
        );
      },
    });
    const result = await cancelBooking(client, provider, {
      organizationId: "org-1",
      bookingId: "booking-1",
      calendarId: "c",
    });
    assert.equal(result.status, "CANCELLED");
  });

  test("refuses to cancel a booking belonging to a different organization (maps BOOKING_NOT_FOUND)", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: null, error: new Error("BOOKING_NOT_FOUND") } },
    ]);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        cancelBooking(client, provider, {
          organizationId: "org-1",
          bookingId: "booking-1",
          calendarId: "c",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "NOT_FOUND");
        return true;
      },
    );
  });

  test("a booking with no Google event never calls deleteEvent", async () => {
    const { client } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            status: "CANCELLED",
            start_at: "s",
            end_at: "e",
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: null,
          },
          error: null,
        },
      },
    ]);
    let deleteCalled = false;
    const provider = fakeProvider({
      deleteEvent: async () => {
        deleteCalled = true;
      },
    });
    await cancelBooking(client, provider, {
      organizationId: "org-1",
      bookingId: "booking-1",
      calendarId: "c",
    });
    assert.equal(deleteCalled, false);
  });
});

describe("getBooking", () => {
  test("returns null (not another tenant's booking) when the organization does not match", async () => {
    const { client } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            organization_id: "org-OTHER",
            status: "CONFIRMED",
            start_at: "s",
            end_at: "e",
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: null,
          },
          error: null,
        },
      },
    ]);
    const result = await getBooking(client, { organizationId: "org-1", bookingId: "booking-1" });
    assert.equal(result, null);
  });

  test("returns the booking when it belongs to the caller's organization", async () => {
    const { client } = makeFakeSupabase([
      {
        result: {
          data: {
            id: "booking-1",
            organization_id: "org-1",
            status: "CONFIRMED",
            start_at: "s",
            end_at: "e",
            timezone: "Asia/Kolkata",
            google_event_id: "g1",
            contact_id: "c1",
          },
          error: null,
        },
      },
    ]);
    const result = await getBooking(client, { organizationId: "org-1", bookingId: "booking-1" });
    assert.equal(result?.id, "booking-1");
  });
});

const PAYMENT_HOLD_INPUT: CreatePaymentRequiredBookingInput = {
  organizationId: "org-1",
  businessId: "biz-1",
  calendarConnectionId: "conn-1",
  customerName: "Priya",
  customerPhone: "+919876543210",
  startIso: "2026-09-25T10:30:00.000Z",
  endIso: "2026-09-25T11:00:00.000Z",
  timezone: "Asia/Kolkata",
  source: "voice",
  idempotencyKey: "hold-key-1",
};

describe("createPaymentRequiredBooking", () => {
  test("resolves the contact, then calls the atomic RPC, and returns a PENDING_PAYMENT hold", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      {
        result: {
          data: {
            id: "booking-1",
            status: "PENDING_PAYMENT",
            start_at: PAYMENT_HOLD_INPUT.startIso,
            end_at: PAYMENT_HOLD_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
            hold_expires_at: "2026-09-25T10:45:00.000Z",
            call_id: null,
          },
          error: null,
        },
      }, // rpc
    ]);

    const result = await createPaymentRequiredBooking(client, PAYMENT_HOLD_INPUT);
    assert.equal(result.status, "PENDING_PAYMENT");
    assert.equal(result.id, "booking-1");
    assert.equal(result.googleEventId, null, "no calendar event is created at hold time");
    assert.equal(result.holdExpiresAt, "2026-09-25T10:45:00.000Z");

    const rpcCall = calls.find((c) => c.method === "rpc");
    assert.ok(rpcCall);
    assert.equal(rpcCall!.table, "create_booking_payment_hold");
    const args = rpcCall!.args[0] as Record<string, unknown>;
    assert.equal(args["p_idempotency_key"], "hold-key-1");
    assert.equal(args["p_contact_id"], "contact-1");
    assert.ok(args["p_hold_expires_at"], "a hold expiry must always be set");
  });

  test("works with no calendarConnectionId at all (Google Calendar optional) — passes p_calendar_connection_id: null", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      {
        result: {
          data: {
            id: "booking-2",
            status: "PENDING_PAYMENT",
            start_at: PAYMENT_HOLD_INPUT.startIso,
            end_at: PAYMENT_HOLD_INPUT.endIso,
            timezone: "Asia/Kolkata",
            google_event_id: null,
            contact_id: "contact-1",
            hold_expires_at: "2026-09-25T10:45:00.000Z",
            call_id: null,
          },
          error: null,
        },
      },
    ]);

    const result = await createPaymentRequiredBooking(client, {
      ...PAYMENT_HOLD_INPUT,
      calendarConnectionId: undefined,
    });
    assert.equal(result.status, "PENDING_PAYMENT");

    const rpcCall = calls.find((c) => c.method === "rpc");
    const args = rpcCall!.args[0] as Record<string, unknown>;
    assert.equal(args["p_calendar_connection_id"], null);
  });

  test("rejects a start/end where end is not after start, without calling the database at all", async () => {
    const { client, calls } = makeFakeSupabase([]);
    await assert.rejects(
      () =>
        createPaymentRequiredBooking(client, {
          ...PAYMENT_HOLD_INPUT,
          startIso: "2026-09-25T11:00:00.000Z",
          endIso: "2026-09-25T10:30:00.000Z",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "INVALID_INPUT");
        return true;
      },
    );
    assert.equal(calls.length, 0);
  });

  test("maps the RPC's SLOT_NO_LONGER_AVAILABLE exception to a BookingError, never a raw Postgres error", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      { result: { data: null, error: { message: "SLOT_NO_LONGER_AVAILABLE" } } },
    ]);
    await assert.rejects(
      () => createPaymentRequiredBooking(client, PAYMENT_HOLD_INPUT),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_NO_LONGER_AVAILABLE");
        return true;
      },
    );
  });

  test("maps the RPC's SLOT_OUTSIDE_SCHEDULE exception (create_booking_payment_hold delegates to create_booking_atomic, same authoritative schedule check) to a BookingError", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      { result: { data: null, error: { message: "SLOT_OUTSIDE_SCHEDULE" } } },
    ]);
    await assert.rejects(
      () => createPaymentRequiredBooking(client, PAYMENT_HOLD_INPUT),
      (err: unknown) => {
        assert.ok(err instanceof BookingError);
        assert.equal(err.code, "SLOT_OUTSIDE_SCHEDULE");
        return true;
      },
    );
  });

  test("propagates an unrelated database error as-is (never silently swallowed)", async () => {
    const { client } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      { result: { data: null, error: { message: "connection reset" } } },
    ]);
    await assert.rejects(() => createPaymentRequiredBooking(client, PAYMENT_HOLD_INPUT));
  });
});

/**
 * Root cause of the Smile Dental incident: the voice runtime passed the
 * caller's spoken number as raw digits ("9876543210"). resolveContactId
 * upserts it into contacts.phone, which is CHECK-constrained to E.164
 * (contacts_phone_e164), so the upsert failed and the booking RPC never ran
 * — nothing was persisted and the tool reported a generic failure.
 */
describe("phone normalization — contacts.phone's E.164 CHECK can no longer abort a booking", () => {
  const E164 = /^\+[1-9]\d{6,14}$/;
  const confirmedRow = {
    id: "booking-1",
    status: "CONFIRMED",
    start_at: "2026-10-12T13:00:00.000Z",
    end_at: "2026-10-12T13:30:00.000Z",
    timezone: "Asia/Kolkata",
    google_event_id: null,
    contact_id: "contact-1",
  };

  test("a spoken 10-digit number is upserted and booked as E.164 — exactly one RPC insert", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: null, error: null } }, // idempotency pre-check: none yet
      { result: { data: { id: "contact-1" }, error: null } }, // contact upsert
      { result: { data: confirmedRow, error: null } }, // create_booking_atomic
    ]);
    const result = await createBooking(client, null, {
      ...BASE_INPUT,
      calendarConnectionId: undefined,
      calendarId: undefined,
      customerPhone: "9876543210",
      phoneCountry: "IN",
      startIso: confirmedRow.start_at,
      endIso: confirmedRow.end_at,
      idempotencyKey: "voice:call-1:2026-10-12T13:00:00.000Z:2026-10-12T13:30:00.000Z",
    });
    assert.equal(result.id, "booking-1");
    assert.equal(result.status, "CONFIRMED");

    const upsert = calls.find((c) => c.table === "contacts" && c.method === "upsert");
    const contact = upsert!.args[0] as Record<string, unknown>;
    assert.equal(contact["phone"], "+919876543210");
    assert.match(String(contact["phone"]), E164);

    const rpcCalls = calls.filter((c) => c.method === "rpc");
    assert.equal(rpcCalls.length, 1);
    const args = rpcCalls[0]!.args[0] as Record<string, unknown>;
    assert.equal(args["p_customer_phone"], "+919876543210");
    assert.equal(args["p_status"], "CONFIRMED");
  });

  test("an un-normalizable number is rejected as INVALID_PHONE before any database call", async () => {
    const { client, calls } = makeFakeSupabase([]);
    await assert.rejects(
      createBooking(client, null, { ...BASE_INPUT, customerPhone: "12345 678" }),
      (err: unknown) => err instanceof BookingError && err.code === "INVALID_PHONE",
    );
    assert.equal(calls.length, 0);
  });

  test("a retried booking (same idempotency key) returns the existing booking — no contact upsert, no second insert", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: confirmedRow, error: null } }, // idempotency pre-check finds it
    ]);
    const result = await createBooking(client, null, {
      ...BASE_INPUT,
      calendarConnectionId: undefined,
      calendarId: undefined,
      customerPhone: "9876543210",
      phoneCountry: "IN",
      idempotencyKey: "voice:call-1:a:b",
    });
    assert.equal(result.id, "booking-1");
    assert.equal(calls.filter((c) => c.method === "rpc").length, 0);
    assert.equal(calls.filter((c) => c.method === "upsert").length, 0);
  });

  test("payment-required holds: an already-E.164 number reaches the RPC unchanged", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      {
        result: {
          data: {
            ...confirmedRow,
            status: "PENDING_PAYMENT",
            hold_expires_at: "2026-10-12T12:45:00.000Z",
            call_id: null,
          },
          error: null,
        },
      },
    ]);
    const result = await createPaymentRequiredBooking(client, PAYMENT_HOLD_INPUT);
    assert.equal(result.status, "PENDING_PAYMENT");
    const args = calls.find((c) => c.method === "rpc")!.args[0] as Record<string, unknown>;
    assert.equal(args["p_customer_phone"], PAYMENT_HOLD_INPUT.customerPhone);
    assert.equal(calls.find((c) => c.method === "rpc")!.table, "create_booking_payment_hold");
  });

  test("payment-required holds: a spoken 10-digit number no longer aborts the hold", async () => {
    const { client, calls } = makeFakeSupabase([
      { result: { data: { id: "contact-1" }, error: null } },
      {
        result: {
          data: {
            ...confirmedRow,
            status: "PENDING_PAYMENT",
            hold_expires_at: null,
            call_id: null,
          },
          error: null,
        },
      },
    ]);
    await createPaymentRequiredBooking(client, {
      ...PAYMENT_HOLD_INPUT,
      customerPhone: "9876543210",
      phoneCountry: "IN",
    });
    const contact = calls.find((c) => c.method === "upsert")!.args[0] as Record<string, unknown>;
    assert.equal(contact["phone"], "+919876543210");
  });
});
