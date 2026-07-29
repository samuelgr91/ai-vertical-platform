import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { OutboundDeliveryStatus } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import {
  chunkForWhatsApp,
  WhatsAppSenderService,
} from '../whatsapp/whatsapp-sender.service';
import { AgentJobError } from './agent-job.errors';

@Injectable()
export class OutboundDeliveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: WhatsAppSenderService,
    private readonly config: ConfigService,
  ) {}

  async deliverWhatsApp(params: {
    messageId: string;
    phoneNumberId: string;
    apiToken: string;
    recipient: string;
    content: string;
  }): Promise<void> {
    const chunks = chunkForWhatsApp(params.content);
    await this.ensureLedger(params.messageId, chunks);

    const deliveries = await this.prisma.outboundMessageDelivery.findMany({
      where: { messageId: params.messageId, channel: 'whatsapp' },
      orderBy: { chunkIndex: 'asc' },
    });
    if (deliveries.length !== chunks.length) {
      throw new AgentJobError('DELIVERY_CONTENT_CHANGED', false);
    }

    for (const delivery of deliveries) {
      if (delivery.contentHash !== hash(chunks[delivery.chunkIndex] ?? '')) {
        throw new AgentJobError('DELIVERY_CONTENT_CHANGED', false);
      }
      if (delivery.status === OutboundDeliveryStatus.SENT) continue;
      if (delivery.status === OutboundDeliveryStatus.SENDING) {
        if (await this.resolveInFlight(delivery)) continue;
        throw new AgentJobError('DELIVERY_IN_PROGRESS', true);
      }
      if (delivery.status === OutboundDeliveryStatus.AMBIGUOUS) {
        throw new AgentJobError('WHATSAPP_AMBIGUOUS', false);
      }
      if (delivery.status === OutboundDeliveryStatus.FAILED) {
        throw new AgentJobError('WHATSAPP_PERMANENT', false);
      }

      const claimed = await this.prisma.outboundMessageDelivery.updateMany({
        where: {
          id: delivery.id,
          status: {
            in: [
              OutboundDeliveryStatus.PENDING,
              OutboundDeliveryStatus.RETRY_SCHEDULED,
            ],
          },
        },
        data: {
          status: OutboundDeliveryStatus.SENDING,
          attemptCount: { increment: 1 },
          sendingStartedAt: new Date(),
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      if (claimed.count !== 1) {
        if (await this.resolveClaimConflict(delivery.id)) continue;
        throw new AgentJobError('DELIVERY_IN_PROGRESS', true);
      }

      const result = await this.sender.sendChunk(
        params.phoneNumberId,
        params.apiToken,
        params.recipient,
        chunks[delivery.chunkIndex],
      );
      if (result.outcome === 'sent') {
        await this.prisma.outboundMessageDelivery.update({
          where: { id: delivery.id },
          data: {
            status: OutboundDeliveryStatus.SENT,
            providerMessageId: result.providerMessageId,
            sentAt: new Date(),
          },
        });
        continue;
      }

      const errorCode = result.errorCode?.slice(0, 64) ?? 'UNKNOWN';
      if (result.outcome === 'retryable_failure') {
        await this.prisma.outboundMessageDelivery.update({
          where: { id: delivery.id },
          data: {
            status: OutboundDeliveryStatus.RETRY_SCHEDULED,
            lastErrorCode: errorCode,
            lastErrorMessage: 'Entrega temporariamente recusada pelo provedor.',
          },
        });
        throw new AgentJobError('WHATSAPP_RETRYABLE', true);
      }

      const ambiguous = result.outcome === 'ambiguous_failure';
      await this.prisma.outboundMessageDelivery.update({
        where: { id: delivery.id },
        data: {
          status: ambiguous
            ? OutboundDeliveryStatus.AMBIGUOUS
            : OutboundDeliveryStatus.FAILED,
          lastErrorCode: errorCode,
          lastErrorMessage: ambiguous
            ? 'Resultado da entrega ao provedor é indeterminado.'
            : 'Entrega rejeitada pelo provedor.',
        },
      });
      throw new AgentJobError(
        ambiguous ? 'WHATSAPP_AMBIGUOUS' : 'WHATSAPP_PERMANENT',
        false,
      );
    }
  }

  private async resolveInFlight(delivery: {
    id: string;
    sendingStartedAt: Date | null;
  }): Promise<boolean> {
    const inFlightMs = Number(
      this.config.get<string>('AGENT_DELIVERY_IN_FLIGHT_MS', '15000'),
    );
    const fresh =
      delivery.sendingStartedAt !== null &&
      Date.now() - delivery.sendingStartedAt.getTime() <
        (Number.isFinite(inFlightMs) && inFlightMs >= 0 ? inFlightMs : 15_000);
    if (fresh) {
      throw new AgentJobError('DELIVERY_IN_PROGRESS', true);
    }

    const marked = await this.prisma.outboundMessageDelivery.updateMany({
      where: {
        id: delivery.id,
        status: OutboundDeliveryStatus.SENDING,
      },
      data: {
        status: OutboundDeliveryStatus.AMBIGUOUS,
        lastErrorCode: 'WHATSAPP_AMBIGUOUS',
        lastErrorMessage: 'Resultado da entrega ao provedor é indeterminado.',
      },
    });
    if (marked.count === 1) {
      throw new AgentJobError('WHATSAPP_AMBIGUOUS', false);
    }
    return this.resolveClaimConflict(delivery.id);
  }

  private async resolveClaimConflict(deliveryId: string): Promise<boolean> {
    const current = await this.prisma.outboundMessageDelivery.findUnique({
      where: { id: deliveryId },
      select: {
        status: true,
        sendingStartedAt: true,
      },
    });
    if (!current) throw new AgentJobError('INVALID_JOB', false);
    if (current.status === OutboundDeliveryStatus.SENT) return true;
    if (current.status === OutboundDeliveryStatus.SENDING) {
      return this.resolveInFlight({
        id: deliveryId,
        sendingStartedAt: current.sendingStartedAt,
      });
    }
    if (current.status === OutboundDeliveryStatus.RETRY_SCHEDULED) {
      throw new AgentJobError('WHATSAPP_RETRYABLE', true);
    }
    if (current.status === OutboundDeliveryStatus.FAILED) {
      throw new AgentJobError('WHATSAPP_PERMANENT', false);
    }
    if (current.status === OutboundDeliveryStatus.AMBIGUOUS) {
      throw new AgentJobError('WHATSAPP_AMBIGUOUS', false);
    }
    throw new AgentJobError('DELIVERY_IN_PROGRESS', true);
  }

  private async ensureLedger(
    messageId: string,
    chunks: string[],
  ): Promise<void> {
    await this.prisma.outboundMessageDelivery.createMany({
      data: chunks.map((content, chunkIndex) => ({
        messageId,
        channel: 'whatsapp',
        chunkIndex,
        contentHash: hash(content),
      })),
      skipDuplicates: true,
    });
  }
}

function hash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
