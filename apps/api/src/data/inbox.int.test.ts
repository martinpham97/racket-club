import { randomUUID } from 'node:crypto';
import { generateSessions, parseClassTemplate } from '@racket-club/core';
import { definePlugin } from '@racket-club/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { createEventDeps } from '../events/deps';
import { handleDomainEvent } from '../events/worker';
import { localNames } from '../local-aws';
import { newClass } from '../schedule-store';
import { createDb } from './client';
import { dynamoInboxStore } from './inbox';
import { dynamoScheduleStore } from './schedule-store';
import { dynamoUserStore } from './user-store';

const { data } = createDb(localNames.table);
const inbox = dynamoInboxStore(data);
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const message = (messageId: string, sentAt: string) => ({
  messageId,
  sentAt,
  type: 'session.cancelled',
  title: 'Session cancelled',
  body: 'Beginners is cancelled.',
  url: null,
});

describe('inbox (DynamoDB)', () => {
  it('keeps each message once, newest first, and only moves the read marker forward', async () => {
    const tenantId = `test-${randomUUID()}`;
    expect(await inbox.deliver(tenantId, 'linh', message('m1', '2026-12-01T01:00:00.000Z'))).toBe(
      'delivered',
    );
    expect(await inbox.deliver(tenantId, 'linh', message('m1', '2026-12-01T01:00:00.000Z'))).toBe(
      'exists',
    );
    await inbox.deliver(tenantId, 'linh', {
      ...message('m2', '2026-12-01T02:00:00.000Z'),
      url: '/x',
    });
    await inbox.deliver(tenantId, 'sam', message('m3', '2026-12-01T03:00:00.000Z'));

    expect(await inbox.inboxOf(tenantId, 'linh')).toEqual({
      messages: [
        { ...message('m2', '2026-12-01T02:00:00.000Z'), url: '/x' },
        message('m1', '2026-12-01T01:00:00.000Z'),
      ],
      seenAt: null,
    });
    await inbox.markSeen(tenantId, 'linh', '2026-12-01T02:00:00.000Z');
    await inbox.markSeen(tenantId, 'linh', '2026-12-01T01:00:00.000Z');
    expect((await inbox.inboxOf(tenantId, 'linh')).seenAt).toBe('2026-12-01T02:00:00.000Z');
    // Expires through the table's TTL, counted from when it was sent.
    const stored = await data.entities.inboxMessage
      .get({ tenantId, userId: 'linh', sentAt: '2026-12-01T01:00:00.000Z', messageId: 'm1' })
      .go();
    expect(stored.data?.expiresAt).toBe(
      Date.parse('2026-12-01T01:00:00.000Z') / 1000 + 180 * 86400,
    );
  });

  it('delivers core and plugin messages from an event in the student language', async () => {
    const tenantId = `test-${randomUUID()}`;
    const notes = definePlugin({
      id: 'notes',
      name: { en: 'Notes', vi: 'Ghi chú' },
      description: { en: 'Test plugin', vi: 'Plugin thử' },
      version: '0.1.0',
      requiresCore: '^0.1.0',
      permissions: ['notifications:send'],
      hooks: {
        'session.cancelled': async (event, ctx) => {
          await ctx.notify(event.payload.userId, {
            type: 'notes.sorry',
            title: { key: 'sorry.title' },
            body: { key: 'sorry.body', values: { count: 2 } },
          });
        },
      },
      i18n: {
        en: async () => ({ sorry: { title: 'Sorry', body: '{count} sessions left' } }),
        vi: async () => ({ sorry: { title: 'Xin lỗi', body: 'Còn {count} buổi' } }),
      },
    });
    const base = createEventDeps({ table: localNames.table, bus: localNames.bus, env: {} });
    const deps = {
      ...base,
      plugins: [notes],
      log: quiet,
      notifier: { ...base.notifier, log: quiet },
    };
    await deps.settings.setActivePlugins(tenantId, ['notes']);
    await dynamoUserStore(data).ensure(
      tenantId,
      { userId: 'linh', email: 'linh@example.com', name: 'Linh', roles: ['student'], locale: 'vi' },
      '2026-12-01T00:00:00.000Z',
    );
    const parsed = parseClassTemplate({
      name: { en: 'Beginners', vi: 'Người mới' },
      venue: 'Sports Hall',
      weekday: 1,
      startTime: '18:00',
      durationMinutes: 90,
      capacity: 10,
      price: { cents: 2500, per: 'session' },
      term: { start: '2027-03-22', end: '2027-04-12' },
    });
    if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
    const cls = newClass(parsed.value, {
      classId: randomUUID(),
      coachId: 'coach',
      currency: 'AUD',
      timeZone: 'Australia/Sydney',
      now: '2026-12-01T00:00:00.000Z',
    });
    const schedule = dynamoScheduleStore(data);
    await schedule.createClass(tenantId, cls, generateSessions(parsed.value, cls.timeZone));
    const session = (await schedule.getClass(tenantId, cls.classId))?.sessions[0];
    const event = {
      id: `evt-${randomUUID()}`,
      name: 'session.cancelled',
      tenantId,
      occurredAt: '2026-12-02T00:00:00.000Z',
      payload: { sessionId: session?.sessionId, bookingId: 'b1', userId: 'linh' },
    };

    expect(await handleDomainEvent(event, deps)).toEqual([]);
    expect(await handleDomainEvent(event, deps)).toEqual([]); // redelivered

    const { messages } = await inbox.inboxOf(tenantId, 'linh');
    expect(messages.map((m) => [m.messageId, m.title, m.body.startsWith('Người mới')])).toEqual(
      expect.arrayContaining([
        [`${event.id}/core`, 'Buổi tập bị hủy', true],
        [`${event.id}/notes/notify-1`, 'Xin lỗi', false],
      ]),
    );
    expect(messages).toHaveLength(2);
    expect(messages.find((m) => m.type === 'notes.sorry')?.body).toBe('Còn 2 buổi');
  });
});
