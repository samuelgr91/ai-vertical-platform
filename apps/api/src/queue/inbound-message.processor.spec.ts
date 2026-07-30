/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/unbound-method */
import { ConfigService } from '@nestjs/config';
import type { ConversationAgentRunnerService } from '../conversations/conversation-agent-runner.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { WhatsAppInboundAudioService } from '../whatsapp/whatsapp-inbound-audio.service';
import { AgentJobError } from './agent-job.errors';
import type { InboundMessageJob } from './agent-queue.constants';
import type { ConversationSequencerService } from './conversation-sequencer.service';
import { InboundMessageProcessor } from './inbound-message.processor';
import type { InboundMessageProcessingService } from './inbound-message-processing.service';
import type { OutboundDeliveryService } from './outbound-delivery.service';

const TENANT = 'tenant-1';
const CONV = 'conv-1';
const CONTACT = 'contact-1';
const MSG = 'msg-1';

function buildPrisma(overrides: Record<string, unknown> = {}) {
  const messageRow = {
    id: MSG,
    content: 'quero marcar uma consulta',
    metadata: null,
    createdAt: new Date('2026-07-28T12:00:00.000Z'),
    conversationId: CONV,
    senderType: 'CONTACT',
    processingReprocessCount: 0,
    ...(overrides.message as object),
  };
  const conversationRow = {
    id: CONV,
    tenantId: TENANT,
    contactId: CONTACT,
    contact: { id: CONTACT, phone: '5531999999999' },
    tenant: {
      id: TENANT,
      vertical: 'HEALTHCARE',
      metadata: {
        whatsappConfig: {
          enabled: true,
          phoneNumberId: 'pnid',
          apiToken: 'token',
        },
      },
    },
    ...(overrides.conversation as object),
  };
  return {
    message: {
      findUnique: jest
        .fn()
        .mockResolvedValue(overrides.message === null ? null : messageRow),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    conversation: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          overrides.conversation === null ? null : conversationRow,
        ),
    },
  } as unknown as PrismaService & Record<string, any>;
}

function buildRunner(
  outcome: unknown = {
    status: 'ok',
    reply: { reply: 'Olá!', needsHandoff: false, handoffReason: null },
  },
) {
  return {
    run: jest.fn().mockResolvedValue(outcome),
  } as unknown as ConversationAgentRunnerService & { run: jest.Mock };
}

function buildSequencer() {
  return {
    getTickets: jest.fn(
      (_tenantId: string, _conversationId: string, messageIds: string[]) =>
        Promise.resolve(messageIds.map((id) => (id === MSG ? 1 : null))),
    ),
    waitForTurn: jest.fn().mockResolvedValue(true),
    complete: jest.fn().mockResolvedValue(undefined),
  } as unknown as ConversationSequencerService & {
    getTickets: jest.Mock;
    waitForTurn: jest.Mock;
    complete: jest.Mock;
  };
}

function buildProcessing(
  beginResult: {
    id: string;
    number: number;
    alreadyCompleted: boolean;
    response: { id: string; content: string } | null;
  } = {
    id: 'attempt-1',
    number: 1,
    alreadyCompleted: false,
    response: null,
  },
) {
  return {
    beginAttempt: jest.fn().mockResolvedValue(beginResult),
    persistResponse: jest
      .fn()
      .mockResolvedValue({ id: 'agent-msg', content: 'Olá!' }),
    completeAttempt: jest.fn().mockResolvedValue(true),
    failAttempt: jest.fn().mockResolvedValue(true),
    finalizeOrphanedAttempt: jest.fn().mockResolvedValue(undefined),
  } as unknown as InboundMessageProcessingService & {
    beginAttempt: jest.Mock;
    persistResponse: jest.Mock;
    completeAttempt: jest.Mock;
    failAttempt: jest.Mock;
    finalizeOrphanedAttempt: jest.Mock;
  };
}

function buildOutbound() {
  return {
    deliverWhatsApp: jest.fn().mockResolvedValue(undefined),
  } as unknown as OutboundDeliveryService & {
    deliverWhatsApp: jest.Mock;
  };
}

function buildAudio() {
  return {
    transcribe: jest.fn().mockResolvedValue('áudio transcrito'),
  } as unknown as WhatsAppInboundAudioService & { transcribe: jest.Mock };
}

const config = {
  get: (_k: string, fallback?: string) => fallback,
} as unknown as ConfigService;

function job(overrides: Partial<InboundMessageJob> = {}): InboundMessageJob {
  return {
    messageId: MSG,
    conversationId: CONV,
    tenantId: TENANT,
    seq: 1,
    ...overrides,
  };
}

function buildSubject(
  options: {
    prisma?: ReturnType<typeof buildPrisma>;
    runner?: ReturnType<typeof buildRunner>;
    sequencer?: ReturnType<typeof buildSequencer>;
    processing?: ReturnType<typeof buildProcessing>;
    outbound?: ReturnType<typeof buildOutbound>;
    audio?: ReturnType<typeof buildAudio>;
  } = {},
) {
  const prisma = options.prisma ?? buildPrisma();
  const runner = options.runner ?? buildRunner();
  const sequencer = options.sequencer ?? buildSequencer();
  const processing = options.processing ?? buildProcessing();
  const outbound = options.outbound ?? buildOutbound();
  const audio = options.audio ?? buildAudio();
  return {
    subject: new InboundMessageProcessor(
      prisma,
      runner,
      sequencer,
      processing,
      outbound,
      audio,
      config,
    ),
    prisma,
    runner,
    sequencer,
    processing,
    outbound,
    audio,
  };
}

describe('InboundMessageProcessor', () => {
  it('re-reads Message and Conversation from Postgres instead of trusting the job', async () => {
    const { subject, prisma } = buildSubject();

    await subject.process(job());

    expect(prisma.message.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MSG } }),
    );
    expect(prisma.conversation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: CONV } }),
    );
  });

  it('calls the Point 3 coordinator exactly once, with Message.id as request_id', async () => {
    const { subject, runner } = buildSubject();

    await subject.process(job());

    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        conversationId: CONV,
        contactId: CONTACT,
        vertical: 'HEALTHCARE',
        requestId: MSG,
      }),
    );
  });

  it('takes the tenant from the CONVERSATION row, not from the job payload', async () => {
    const { subject, processing } = buildSubject();

    await expect(
      subject.process(job({ tenantId: 'tenant-invasor' })),
    ).rejects.toMatchObject({ code: 'INVALID_JOB' });
    expect(processing.beginAttempt).not.toHaveBeenCalled();
  });

  it('rejects a job whose message belongs to another conversation', async () => {
    const { subject, processing } = buildSubject();

    await expect(
      subject.process(job({ conversationId: 'conv-alheia' })),
    ).rejects.toMatchObject({ code: 'INVALID_JOB' });
    expect(processing.beginAttempt).not.toHaveBeenCalled();
  });

  it('rejects a delayed job from an older administrative generation', async () => {
    const prisma = buildPrisma({
      message: { processingReprocessCount: 1 },
    });
    const { subject, processing, runner } = buildSubject({ prisma });

    await expect(
      subject.process(job({ reprocessGeneration: 0 })),
    ).rejects.toMatchObject({ code: 'INVALID_JOB' });
    expect(processing.beginAttempt).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects a forged sequence that differs from the official Redis ticket', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([2]);
    const { subject, runner, processing } = buildSubject({ sequencer });

    await expect(subject.process(job({ seq: 99 }))).rejects.toMatchObject({
      code: 'INVALID_JOB',
    });
    expect(runner.run).not.toHaveBeenCalled();
    expect(processing.beginAttempt).not.toHaveBeenCalled();
  });

  it('rejects a job whose message no longer exists', async () => {
    const { subject, processing } = buildSubject({
      prisma: buildPrisma({ message: null }),
    });

    await expect(subject.process(job())).rejects.toMatchObject({
      code: 'MESSAGE_NOT_FOUND',
    });
    expect(processing.beginAttempt).not.toHaveBeenCalled();
  });

  it('persists the reply BEFORE sending it', async () => {
    const { subject, processing, outbound } = buildSubject();

    await subject.process(job());

    expect(processing.persistResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        inboundMessageId: MSG,
        conversationId: CONV,
        content: 'Olá!',
      }),
    );
    const persistOrder = processing.persistResponse.mock.invocationCallOrder[0];
    const sendOrder = outbound.deliverWhatsApp.mock.invocationCallOrder[0];
    expect(persistOrder).toBeLessThan(sendOrder);
  });

  it('waits for its turn before doing any work', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([7]);
    const { subject, runner } = buildSubject({ sequencer });

    await subject.process(job({ seq: 7 }));

    expect(sequencer.waitForTurn).toHaveBeenCalledWith(
      TENANT,
      CONV,
      7,
      expect.any(Object),
    );
    const waitOrder = sequencer.waitForTurn.mock.invocationCallOrder[0];
    const runOrder = runner.run.mock.invocationCallOrder[0];
    expect(waitOrder).toBeLessThan(runOrder);
  });

  it('fails rather than running out of order when its turn never comes', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([4]);
    sequencer.waitForTurn.mockResolvedValue(false);
    const { subject, runner, processing } = buildSubject({ sequencer });

    await expect(
      subject.process(job({ seq: 4 }), {
        queueAttempt: 1,
        maxAttempts: 3,
        jobId: 'job-4',
      }),
    ).rejects.toMatchObject({ code: 'ORDER_WAIT_TIMEOUT', retryable: true });
    expect(runner.run).not.toHaveBeenCalled();
    expect(processing.failAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ final: false }),
    );
    expect(sequencer.complete).not.toHaveBeenCalled();
  });

  it('lock_lost fails the job, sends nothing and records the handoff', async () => {
    const { subject, outbound, processing } = buildSubject({
      runner: buildRunner({ status: 'lock_lost' }),
    });

    await expect(subject.process(job())).rejects.toMatchObject({
      code: 'LOCK_LOST',
      retryable: false,
    });
    expect(outbound.deliverWhatsApp).not.toHaveBeenCalled();
    expect(processing.persistResponse).not.toHaveBeenCalled();
    expect(processing.failAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        final: true,
        handoffReason: 'conversation_lock_lost',
      }),
    );
  });

  it('lock_unavailable fails the job instead of dropping the message', async () => {
    const { subject, outbound, processing, sequencer } = buildSubject({
      runner: buildRunner({ status: 'lock_unavailable' }),
    });

    await expect(
      subject.process(job(), {
        queueAttempt: 1,
        maxAttempts: 3,
        jobId: 'job-lock',
      }),
    ).rejects.toMatchObject({ code: 'LOCK_UNAVAILABLE', retryable: true });
    expect(outbound.deliverWhatsApp).not.toHaveBeenCalled();
    expect(processing.failAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ final: false }),
    );
    expect(sequencer.complete).not.toHaveBeenCalled();
  });

  it('advances the cursor after a terminal failure', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([3]);
    const { subject } = buildSubject({
      runner: buildRunner({ status: 'lock_lost' }),
      sequencer,
    });

    await expect(subject.process(job({ seq: 3 }))).rejects.toThrow();
    expect(sequencer.complete).toHaveBeenCalledWith(TENANT, CONV, 3);
  });

  it('records a terminal failure when the tenant has no WhatsApp configured', async () => {
    const prisma = buildPrisma({
      conversation: {
        id: CONV,
        tenantId: TENANT,
        contactId: CONTACT,
        contact: { id: CONTACT, phone: '5531999999999' },
        tenant: { id: TENANT, vertical: 'HEALTHCARE', metadata: {} },
      },
    });
    const { subject, runner, outbound, processing, sequencer } = buildSubject({
      prisma,
    });

    await expect(subject.process(job())).rejects.toMatchObject({
      code: 'WHATSAPP_CONFIG_MISSING',
      retryable: false,
    });
    expect(runner.run).not.toHaveBeenCalled();
    expect(outbound.deliverWhatsApp).not.toHaveBeenCalled();
    expect(processing.failAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ final: true }),
    );
    expect(sequencer.complete).toHaveBeenCalledWith(TENANT, CONV, 1);
  });

  it('builds history only from messages that precede the current one', async () => {
    const prisma = buildPrisma();
    prisma.message.findMany.mockResolvedValue([
      {
        id: 'agent-reply-to-previous',
        senderType: 'AGENT',
        content: 'resposta anterior',
        createdAt: new Date('2026-07-28T12:00:02.000Z'),
      },
      {
        id: 'system-event',
        senderType: 'SYSTEM',
        content: 'evento interno',
        createdAt: new Date('2026-07-28T12:00:01.500Z'),
      },
      {
        id: 'future-contact',
        senderType: 'CONTACT',
        content: 'mensagem futura',
        createdAt: new Date('2026-07-28T12:00:01.000Z'),
      },
      {
        id: 'dashboard-user',
        senderType: 'USER',
        content: 'mensagem do painel',
        createdAt: new Date('2026-07-28T12:00:00.000Z'),
      },
      {
        id: 'previous-contact',
        senderType: 'CONTACT',
        content: 'mensagem anterior',
        createdAt: new Date('2026-07-28T11:59:59.000Z'),
      },
    ]);
    const sequencer = buildSequencer();
    sequencer.getTickets
      .mockResolvedValueOnce([2])
      .mockResolvedValueOnce([3, 1]);
    const { subject, runner } = buildSubject({ prisma, sequencer });

    await subject.process(job({ seq: 2 }));

    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationId: CONV, id: { not: MSG } },
      }),
    );
    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({
        history: [
          { role: 'user', content: 'mensagem anterior' },
          { role: 'user', content: 'mensagem do painel' },
          { role: 'assistant', content: 'resposta anterior' },
        ],
      }),
    );
  });

  it('transcribes stored audio in the worker before calling the runner', async () => {
    const prisma = buildPrisma({
      message: {
        metadata: {
          messageType: 'audio',
          mediaId: 'media-1',
          transcriptionPending: true,
        },
      },
    });
    const audio = buildAudio();
    const { subject, runner } = buildSubject({ prisma, audio });

    await subject.process(job());

    expect(audio.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaId: 'media-1',
        tenantId: TENANT,
        contactId: CONTACT,
        analyzeAccent: false,
      }),
    );
    expect(prisma.message.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: MSG },
        data: expect.objectContaining({ content: 'áudio transcrito' }),
      }),
    );
    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'áudio transcrito' }),
    );
  });

  it('routes EDUCATION through the shared runner without using healthcare implicitly', async () => {
    const prisma = buildPrisma({
      conversation: {
        id: CONV,
        tenantId: TENANT,
        contactId: CONTACT,
        contact: { id: CONTACT, phone: '5531999999999' },
        tenant: {
          id: TENANT,
          vertical: 'EDUCATION',
          metadata: {
            whatsappConfig: {
              enabled: true,
              phoneNumberId: 'pnid',
              apiToken: 'token',
            },
          },
        },
      },
    });
    const { subject, runner } = buildSubject({ prisma });

    await subject.process(job());

    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({ vertical: 'EDUCATION' }),
    );
  });

  it('fails the job when WhatsApp reports that delivery failed', async () => {
    const outbound = buildOutbound();
    outbound.deliverWhatsApp.mockRejectedValue(
      new AgentJobError('WHATSAPP_RETRYABLE', true),
    );
    const { subject, processing, sequencer } = buildSubject({ outbound });

    await expect(
      subject.process(job(), {
        queueAttempt: 1,
        maxAttempts: 3,
        jobId: 'job-send',
      }),
    ).rejects.toMatchObject({ code: 'WHATSAPP_RETRYABLE', retryable: true });
    expect(processing.failAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ final: false }),
    );
    expect(sequencer.complete).not.toHaveBeenCalled();
  });

  it('reuses a response persisted by an earlier attempt without rerunning the agent', async () => {
    const processing = buildProcessing({
      id: 'attempt-2',
      number: 2,
      alreadyCompleted: false,
      response: { id: 'agent-existing', content: 'resposta persistida' },
    });
    const { subject, runner, outbound } = buildSubject({ processing });

    await subject.process(job(), {
      queueAttempt: 2,
      maxAttempts: 3,
      jobId: 'job-retry',
    });

    expect(runner.run).not.toHaveBeenCalled();
    expect(processing.persistResponse).not.toHaveBeenCalled();
    expect(outbound.deliverWhatsApp).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'agent-existing',
        content: 'resposta persistida',
      }),
    );
  });

  it('does not finalize state or FIFO from a superseded worker attempt', async () => {
    const processing = buildProcessing();
    processing.completeAttempt.mockResolvedValue(false);
    const { subject, sequencer } = buildSubject({ processing });

    await expect(
      subject.process(job(), {
        queueAttempt: 3,
        maxAttempts: 3,
        jobId: 'stale-worker',
      }),
    ).rejects.toMatchObject({
      code: 'ATTEMPT_SUPERSEDED',
      retryable: true,
    });

    expect(processing.failAttempt).not.toHaveBeenCalled();
    expect(sequencer.complete).not.toHaveBeenCalled();
  });

  it('treats a replay of a completed message as a no-op and settles its cursor', async () => {
    const processing = buildProcessing({
      id: '',
      number: 1,
      alreadyCompleted: true,
      response: { id: 'agent-existing', content: 'resposta persistida' },
    });
    const { subject, runner, outbound, sequencer } = buildSubject({
      processing,
    });

    await subject.process(job());

    expect(runner.run).not.toHaveBeenCalled();
    expect(outbound.deliverWhatsApp).not.toHaveBeenCalled();
    expect(sequencer.complete).toHaveBeenCalledWith(TENANT, CONV, 1);
  });
});
