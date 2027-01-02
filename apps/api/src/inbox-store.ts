/** A message as the student's inbox keeps it: already in their language. */
export interface InboxMessage {
  /** From the event that caused it, so delivering it again changes nothing. */
  messageId: string;
  sentAt: string;
  type: string;
  title: string;
  body: string;
  url: string | null;
}

export interface Inbox {
  /** Newest first. */
  messages: InboxMessage[];
  /** Messages sent after this are new; null if the student has never opened the inbox. */
  seenAt: string | null;
}

/** Messages kept this long; the table's TTL removes older ones. */
export const INBOX_KEEP_DAYS = 180;
/** The inbox shows this many of the newest messages. */
export const INBOX_PAGE = 50;

export interface InboxStore {
  /** Idempotent by message id (and sent time): a repeat returns 'exists'. */
  deliver(tenantId: string, userId: string, message: InboxMessage): Promise<'delivered' | 'exists'>;
  inboxOf(tenantId: string, userId: string): Promise<Inbox>;
  /** Moves the read marker forward to `upTo`; never back. */
  markSeen(tenantId: string, userId: string, upTo: string): Promise<void>;
}

export function memoryInboxStore(): InboxStore {
  const messages = new Map<string, InboxMessage[]>();
  const seen = new Map<string, string>();
  const key = (t: string, u: string) => `${t}#${u}`;
  return {
    async deliver(t, u, message) {
      const list = messages.get(key(t, u)) ?? [];
      if (list.some((m) => m.messageId === message.messageId && m.sentAt === message.sentAt)) {
        return 'exists';
      }
      messages.set(key(t, u), [...list, structuredClone(message)]);
      return 'delivered';
    },
    async inboxOf(t, u) {
      const list = [...(messages.get(key(t, u)) ?? [])]
        .sort((a, b) => (b.sentAt + b.messageId).localeCompare(a.sentAt + a.messageId))
        .slice(0, INBOX_PAGE);
      return { messages: structuredClone(list), seenAt: seen.get(key(t, u)) ?? null };
    },
    async markSeen(t, u, upTo) {
      const current = seen.get(key(t, u));
      if (!current || current < upTo) seen.set(key(t, u), upTo);
    },
  };
}
