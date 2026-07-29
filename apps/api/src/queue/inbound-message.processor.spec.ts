/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/unbound-method */
import { ConfigService } from '@nestjs/config';
import { InboundMessageProcessor } from './inbound-message.processor';
import { ConversationSequencerService } from './conversation-sequencer.service';
import type { ConversationAgentRunnerService } from '../conversations/conversation-agent-runner.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { WhatsAppInboundAudioService } from '../whatsapp/whatsapp-inbound-audio.service';
import type { WhatsAppSenderService } from '../whatsapp/whatsapp-sender.service';
import type { InboundMessageJob } from './agent-queue.constants';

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
      create: jest.fn().mockResolvedValue({ id: 'agent-msg' }),
      update: jest.fn().mockResolvedValue({}),
    },
    conversation: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          overrides.conversation === null ? null : conversationRow,
        ),
      update: jest.fn().mockResolvedValue({}),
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

function buildSender() {
  return {
    sendText: jest.fn().mockResolvedValue(true),
  } as unknown as WhatsAppSenderService & { sendText: jest.Mock };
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

describe('InboundMessageProcessor', () => {
  it('re-reads Message and Conversation from Postgres instead of trusting the job', async () => {
    const prisma = buildPrisma();
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      prisma,
      runner,
      buildSequencer(),
      buildSender(),
      buildAudio(),
      config,
    );

    await p.process(job());

    expect(prisma.message.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MSG } }),
    );
    expect(prisma.conversation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: CONV } }),
    );
  });

  it('calls the Point 3 coordinator exactly once, with Message.id as request_id', async () => {
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      buildPrisma(),
      runner,
      buildSequencer(),
      buildSender(),
      buildAudio(),
      config,
    );

    await p.process(job());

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
    const prisma = buildPrisma();
    const p = new InboundMessageProcessor(
      prisma,
      buildRunner(),
      buildSequencer(),
      buildSender(),
      buildAudio(),
      config,
    );

    // A payload claiming another tenant must be refused outright.
    await expect(
      p.process(job({ tenantId: 'tenant-invasor' })),
    ).rejects.toThrow(/não pertence ao tenant/);
  });

  it('rejects a job whose message belongs to another conversation', async () => {
    const p = new InboundMessageProcessor(
      buildPrisma(),
      buildRunner(),
      buildSequencer(),
      buildSender(),
      buildAudio(),
      config,
    );
    await expect(
      p.process(job({ conversationId: 'conv-alheia' })),
    ).rejects.toThrow(/não pertence à conversa/);
  });

  it('rejects a forged sequence that differs from the official Redis ticket', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([2]);
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      buildPrisma(),
      runner,
      sequencer,
      buildSender(),
      buildAudio(),
      config,
    );

    await expect(p.process(job({ seq: 99 }))).rejects.toThrow(/ticket oficial/);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('rejects a job whose message no longer exists', async () => {
    const p = new InboundMessageProcessor(
      buildPrisma({ message: null }),
      buildRunner(),
      buildSequencer(),
      buildSender(),
      buildAudio(),
      config,
    );
    await expect(p.process(job())).rejects.toThrow(/não existe/);
  });

  it('persists the reply BEFORE sending it', async () => {
    const prisma = buildPrisma();
    const sender = buildSender();
    const p = new InboundMessageProcessor(
      prisma,
      buildRunner(),
      buildSequencer(),
      sender,
      buildAudio(),
      config,
    );

    await p.process(job());

    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ senderType: 'AGENT', content: 'Olá!' }),
      }),
    );
    const persistOrder = (prisma.message.create as jest.Mock).mock
      .invocationCallOrder[0];
    const sendOrder = sender.sendText.mock.invocationCallOrder[0];
    expect(persistOrder).toBeLessThan(sendOrder);
  });

  it('waits for its turn before doing any work', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([7]);
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      buildPrisma(),
      runner,
      sequencer,
      buildSender(),
      buildAudio(),
      config,
    );

    await p.process(job({ seq: 7 }));

    expect(sequencer.waitForTurn).toHaveBeenCalledWith(
      TENANT,
      CONV,
      7,
      expect.any(Object),
    );
    const waitOrder = sequencer.waitForTurn.mock.invocationCallOrder[0];
    const runOrder = (runner.run as jest.Mock).mock.invocationCallOrder[0];
    expect(waitOrder).toBeLessThan(runOrder);
  });

  it('fails rather than running out of order when its turn never comes', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([4]);
    sequencer.waitForTurn.mockResolvedValue(false);
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      buildPrisma(),
      runner,
      sequencer,
      buildSender(),
      buildAudio(),
      config,
    );

    await expect(p.process(job({ seq: 4 }))).rejects.toThrow(/ordem/);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('lock_lost fails the job, sends nothing and records the handoff', async () => {
    const prisma = buildPrisma();
    const sender = buildSender();
    const p = new InboundMessageProcessor(
      prisma,
      buildRunner({ status: 'lock_lost' }),
      buildSequencer(),
      sender,
      buildAudio(),
      config,
    );

    await expect(p.process(job())).rejects.toThrow(/lock perdido/);
    // The stale worker's answer never reaches the patient…
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
    // …and an operator can see why.
    expect(prisma.conversation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          needsHandoff: true,
          handoffReason: 'conversation_lock_lost',
        }),
      }),
    );
  });

  it('lock_unavailable fails the job instead of dropping the message', async () => {
    const sender = buildSender();
    const p = new InboundMessageProcessor(
      buildPrisma(),
      buildRunner({ status: 'lock_unavailable' }),
      buildSequencer(),
      sender,
      buildAudio(),
      config,
    );

    await expect(p.process(job())).rejects.toThrow(/lock indisponível/);
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('always advances the cursor, even when the turn fails', async () => {
    const sequencer = buildSequencer();
    sequencer.getTickets.mockResolvedValueOnce([3]);
    const p = new InboundMessageProcessor(
      buildPrisma(),
      buildRunner({ status: 'lock_lost' }),
      sequencer,
      buildSender(),
      buildAudio(),
      config,
    );

    await expect(p.process(job({ seq: 3 }))).rejects.toThrow();
    // Otherwise one bad job would block every later message of this
    // conversation forever.
    expect(sequencer.complete).toHaveBeenCalledWith(TENANT, CONV, 3);
  });

  it('skips the WhatsApp send when the tenant has no WhatsApp configured', async () => {
    const prisma = buildPrisma({
      conversation: {
        id: CONV,
        tenantId: TENANT,
        contactId: CONTACT,
        contact: { id: CONTACT, phone: '5531999999999' },
        tenant: { id: TENANT, vertical: 'HEALTHCARE', metadata: {} },
      },
    });
    const sender = buildSender();
    const p = new InboundMessageProcessor(
      prisma,
      buildRunner(),
      buildSequencer(),
      sender,
      buildAudio(),
      config,
    );

    await p.process(job());

    // The reply is still recorded for the dashboard…
    expect(prisma.message.create).toHaveBeenCalled();
    // …but nothing is pushed to Meta.
    expect(sender.sendText).not.toHaveBeenCalled();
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
        id: 'future-contact',
        senderType: 'CONTACT',
        content: 'mensagem futura',
        createdAt: new Date('2026-07-28T12:00:01.000Z'),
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
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      prisma,
      runner,
      sequencer,
      buildSender(),
      buildAudio(),
      config,
    );

    await p.process(job({ seq: 2 }));

    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversationId: CONV, id: { not: MSG } },
      }),
    );
    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({
        history: [
          { role: 'user', content: 'mensagem anterior' },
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
    const runner = buildRunner();
    const audio = buildAudio();
    const p = new InboundMessageProcessor(
      prisma,
      runner,
      buildSequencer(),
      buildSender(),
      audio,
      config,
    );

    await p.process(job());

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
    const runner = buildRunner();
    const p = new InboundMessageProcessor(
      prisma,
      runner,
      buildSequencer(),
      buildSender(),
      buildAudio(),
      config,
    );

    await p.process(job());

    expect(runner.run).toHaveBeenCalledWith(
      expect.objectContaining({ vertical: 'EDUCATION' }),
    );
  });

  it('fails the job when WhatsApp reports that delivery failed', async () => {
    const sender = buildSender();
    sender.sendText.mockResolvedValue(false);
    const p = new InboundMessageProcessor(
      buildPrisma(),
      buildRunner(),
      buildSequencer(),
      sender,
      buildAudio(),
      config,
    );

    await expect(p.process(job())).rejects.toThrow(/envio falhou/);
  });
});
