import { INBOX_KEEP_DAYS, INBOX_PAGE, type InboxStore } from '../inbox-store';
import { isConditionFailure } from './client';
import type { DataService } from './entities';

export function dynamoInboxStore(data: DataService): InboxStore {
  const { inboxMessage, inboxSeen } = data.entities;
  return {
    async deliver(tenantId, userId, m) {
      const expiresAt =
        Math.floor(new Date(m.sentAt).getTime() / 1000) + INBOX_KEEP_DAYS * 24 * 3600;
      try {
        await inboxMessage
          .create({ tenantId, userId, ...m, url: m.url ?? undefined, expiresAt })
          .go({ response: 'none' });
        return 'delivered';
      } catch (err) {
        if (isConditionFailure(err)) return 'exists';
        throw err;
      }
    },
    async inboxOf(tenantId, userId) {
      const [found, seen] = await Promise.all([
        inboxMessage.query.byUser({ tenantId, userId }).go({ order: 'desc', limit: INBOX_PAGE }),
        inboxSeen.get({ tenantId, userId }).go(),
      ]);
      return {
        messages: found.data.map((m) => ({
          messageId: m.messageId,
          sentAt: m.sentAt,
          type: m.type,
          title: m.title,
          body: m.body,
          url: m.url ?? null,
        })),
        seenAt: seen.data?.seenAt ?? null,
      };
    },
    async markSeen(tenantId, userId, upTo) {
      try {
        await inboxSeen
          .upsert({ tenantId, userId, seenAt: upTo })
          .where(({ seenAt }, { notExists, lt }) => `${notExists(seenAt)} OR ${lt(seenAt, upTo)}`)
          .go({ response: 'none' });
      } catch (err) {
        // Already read further (another tab): leave the marker where it is.
        if (!isConditionFailure(err)) throw err;
      }
    },
  };
}
