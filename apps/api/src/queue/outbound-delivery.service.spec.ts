/* eslint-disable @typescript-eslint/require-await */
import { createHash } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { OutboundDeliveryStatus } from '../generated/prisma/enums';
import type { PrismaService } from '../prisma/prisma.service';
import type {
  WhatsAppChunkSendResult,
  WhatsAppSenderService,
} from '../whatsapp/whatsapp-sender.service';
import { OutboundDeliveryService } from './outbound-delivery.service';

interface DeliveryRow {
  id: string;
  messageId: string;
  channel: string;
  chunkIndex: number;
  contentHash: string;
  status: OutboundDeliveryStatus;
  attemptCount: number;
  providerMessageId: string | null;
  sendingStartedAt: Date | null;
  sentAt: Date | null;
}

function digest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function build(initial: DeliveryRow[] = [], inFlightMs = '0') {
  const rows = initial.map((row) => ({ ...row }));
  let failSentUpdateOnce = false;
  const createMany = jest.fn(
    async ({
      data,
    }: {
      data: Array<
        Omit<
          DeliveryRow,
          | 'id'
          | 'status'
          | 'attemptCount'
          | 'providerMessageId'
          | 'sendingStartedAt'
          | 'sentAt'
        >
      >;
    }) => {
      for (const value of data) {
        if (
          !rows.some(
            (row) =>
              row.messageId === value.messageId &&
              row.channel === value.channel &&
              row.chunkIndex === value.chunkIndex,
          )
        ) {
          rows.push({
            ...value,
            id: `delivery-${rows.length + 1}`,
            status: OutboundDeliveryStatus.PENDING,
            attemptCount: 0,
            providerMessageId: null,
            sendingStartedAt: null,
            sentAt: null,
          });
        }
      }
      return { count: data.length };
    },
  );
  const findMany = jest.fn(
    async ({ where }: { where: { messageId: string; channel: string } }) =>
      rows
        .filter(
          (row) =>
            row.messageId === where.messageId && row.channel === where.channel,
        )
        .sort((left, right) => left.chunkIndex - right.chunkIndex)
        .map((row) => ({ ...row })),
  );
  const updateMany = jest.fn(
    async ({
      where,
      data,
    }: {
      where: {
        id: string;
        status: OutboundDeliveryStatus | { in: OutboundDeliveryStatus[] };
      };
      data: Record<string, unknown>;
    }) => {
      const row = rows.find((candidate) => candidate.id === where.id);
      const accepted =
        row &&
        (typeof where.status === 'string'
          ? row.status === where.status
          : where.status.in.includes(row.status));
      if (!row || !accepted) return { count: 0 };
      if (
        data.attemptCount &&
        typeof data.attemptCount === 'object' &&
        'increment' in data.attemptCount
      ) {
        row.attemptCount += Number(
          (data.attemptCount as { increment: number }).increment,
        );
      }
      Object.assign(
        row,
        Object.fromEntries(
          Object.entries(data).filter(([key]) => key !== 'attemptCount'),
        ),
      );
      return { count: 1 };
    },
  );
  const update = jest.fn(
    async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<DeliveryRow>;
    }) => {
      const row = rows.find((candidate) => candidate.id === where.id);
      if (!row) throw new Error('missing row');
      if (failSentUpdateOnce && data.status === OutboundDeliveryStatus.SENT) {
        failSentUpdateOnce = false;
        throw new Error('database connection lost after provider accepted');
      }
      Object.assign(row, data);
      return { ...row };
    },
  );
  const findUnique = jest.fn(async ({ where }: { where: { id: string } }) => {
    const found = rows.find((candidate) => candidate.id === where.id);
    return found
      ? {
          status: found.status,
          sendingStartedAt: found.sendingStartedAt,
        }
      : null;
  });
  const prisma = {
    outboundMessageDelivery: {
      createMany,
      findMany,
      findUnique,
      updateMany,
      update,
    },
  } as unknown as PrismaService;
  const sender = {
    sendChunk: jest.fn().mockResolvedValue({
      outcome: 'sent',
      providerMessageId: 'wamid-out',
    } satisfies WhatsAppChunkSendResult),
  } as unknown as WhatsAppSenderService & { sendChunk: jest.Mock };
  const config = {
    get: jest.fn((_key: string, fallback?: string) => inFlightMs ?? fallback),
  } as unknown as ConfigService;
  return {
    subject: new OutboundDeliveryService(prisma, sender, config),
    sender,
    rows,
    failNextSentUpdate: () => {
      failSentUpdateOnce = true;
    },
  };
}

function row(
  status: OutboundDeliveryStatus,
  content = 'resposta',
  chunkIndex = 0,
): DeliveryRow {
  return {
    id: `delivery-${chunkIndex + 1}`,
    messageId: 'agent-message',
    channel: 'whatsapp',
    chunkIndex,
    contentHash: digest(content),
    status,
    attemptCount: 0,
    providerMessageId: null,
    sendingStartedAt: null,
    sentAt: null,
  };
}

const request = {
  messageId: 'agent-message',
  phoneNumberId: 'phone-id',
  apiToken: 'secret',
  recipient: '5511999999999',
  content: 'resposta',
};

describe('OutboundDeliveryService', () => {
  it('persists a delivery ledger and provider id after confirmed success', async () => {
    const { subject, sender, rows } = build();

    await subject.deliverWhatsApp(request);

    expect(sender.sendChunk).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: OutboundDeliveryStatus.SENT,
      attemptCount: 1,
      providerMessageId: 'wamid-out',
    });
  });

  it('skips chunks that were already confirmed as sent', async () => {
    const { subject, sender } = build([
      {
        ...row(OutboundDeliveryStatus.SENT),
        providerMessageId: 'wamid-existing',
      },
    ]);

    await subject.deliverWhatsApp(request);

    expect(sender.sendChunk).not.toHaveBeenCalled();
  });

  it('resumes a partial multi-chunk delivery without resending sent chunks', async () => {
    const first = 'a'.repeat(4000);
    const second = 'b'.repeat(10);
    const content = `${first} ${second}`;
    const { subject, sender, rows } = build([
      row(OutboundDeliveryStatus.SENT, first, 0),
      row(OutboundDeliveryStatus.RETRY_SCHEDULED, second, 1),
    ]);

    await subject.deliverWhatsApp({ ...request, content });

    expect(sender.sendChunk).toHaveBeenCalledTimes(1);
    expect(sender.sendChunk).toHaveBeenCalledWith(
      'phone-id',
      'secret',
      '5511999999999',
      second,
    );
    expect(rows.every((delivery) => delivery.status === 'SENT')).toBe(true);
  });

  it('persists a retryable provider failure for the next BullMQ attempt', async () => {
    const { subject, sender, rows } = build();
    sender.sendChunk.mockResolvedValue({
      outcome: 'retryable_failure',
      errorCode: 'HTTP_503',
    });

    await expect(subject.deliverWhatsApp(request)).rejects.toMatchObject({
      code: 'WHATSAPP_RETRYABLE',
      retryable: true,
    });
    expect(rows[0]).toMatchObject({
      status: OutboundDeliveryStatus.RETRY_SCHEDULED,
      lastErrorCode: 'HTTP_503',
    });
  });

  it('never blindly resends a chunk left in SENDING', async () => {
    const { subject, sender, rows } = build([
      row(OutboundDeliveryStatus.SENDING),
    ]);

    await expect(subject.deliverWhatsApp(request)).rejects.toMatchObject({
      code: 'WHATSAPP_AMBIGUOUS',
      retryable: false,
    });
    expect(sender.sendChunk).not.toHaveBeenCalled();
    expect(rows[0].status).toBe(OutboundDeliveryStatus.AMBIGUOUS);
  });

  it('treats another fresh sender claim as transient rather than ambiguous', async () => {
    const { subject, sender, rows } = build(
      [
        {
          ...row(OutboundDeliveryStatus.SENDING),
          sendingStartedAt: new Date(),
        },
      ],
      '15000',
    );

    await expect(subject.deliverWhatsApp(request)).rejects.toMatchObject({
      code: 'DELIVERY_IN_PROGRESS',
      retryable: true,
    });
    expect(sender.sendChunk).not.toHaveBeenCalled();
    expect(rows[0].status).toBe(OutboundDeliveryStatus.SENDING);
  });

  it('does not duplicate a provider send after DB acknowledgement crashes', async () => {
    const fixture = build();
    fixture.failNextSentUpdate();

    await expect(fixture.subject.deliverWhatsApp(request)).rejects.toThrow(
      'database connection lost',
    );
    expect(fixture.rows[0].status).toBe(OutboundDeliveryStatus.SENDING);

    await expect(
      fixture.subject.deliverWhatsApp(request),
    ).rejects.toMatchObject({
      code: 'WHATSAPP_AMBIGUOUS',
    });
    expect(fixture.sender.sendChunk).toHaveBeenCalledTimes(1);
    expect(fixture.rows[0].status).toBe(OutboundDeliveryStatus.AMBIGUOUS);
  });

  it('records a permanent provider refusal and never retries it', async () => {
    const { subject, sender, rows } = build();
    sender.sendChunk.mockResolvedValue({
      outcome: 'permanent_failure',
      errorCode: 'HTTP_400',
    });

    await expect(subject.deliverWhatsApp(request)).rejects.toMatchObject({
      code: 'WHATSAPP_PERMANENT',
      retryable: false,
    });
    expect(rows[0].status).toBe(OutboundDeliveryStatus.FAILED);
    await expect(subject.deliverWhatsApp(request)).rejects.toMatchObject({
      code: 'WHATSAPP_PERMANENT',
    });
    expect(sender.sendChunk).toHaveBeenCalledTimes(1);
  });

  it('refuses to deliver changed content against an existing ledger', async () => {
    const { subject, sender } = build([
      row(OutboundDeliveryStatus.PENDING, 'conteúdo original'),
    ]);

    await expect(
      subject.deliverWhatsApp({
        ...request,
        content: 'conteúdo alterado',
      }),
    ).rejects.toMatchObject({
      code: 'DELIVERY_CONTENT_CHANGED',
      retryable: false,
    });
    expect(sender.sendChunk).not.toHaveBeenCalled();
  });
});
