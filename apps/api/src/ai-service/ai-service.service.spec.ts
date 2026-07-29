import type { HttpService } from '@nestjs/axios';
import type { ConfigService } from '@nestjs/config';
import { AiServiceService } from './ai-service.service';

function build() {
  const post = jest.fn();
  const http = { axiosRef: { post } } as unknown as HttpService;
  const config = {
    get: jest.fn((_key: string, fallback?: string) => fallback),
  } as unknown as ConfigService;
  return { subject: new AiServiceService(http, config), post };
}

describe('AiServiceService medical safety boundary', () => {
  it('maps only the whitelisted, content-free safety decision', async () => {
    const { subject, post } = build();
    post.mockResolvedValue({
      data: {
        reply: 'Resposta segura',
        needs_handoff: true,
        handoff_reason: 'clinical_risk_ambiguous',
        safety_decision: {
          policy_version: 'medical-safety-v1',
          category: 'clinical_risk_ambiguous',
          action: 'clinical_handoff',
          source: 'pre_llm',
          reason_code: 'CLINICAL_RISK_AMBIGUOUS',
          raw_message: 'conteúdo clínico que não pode atravessar',
        },
      },
    });

    await expect(
      subject.callReceptionist(
        'mensagem',
        'contact',
        'tenant',
        'conversation',
        [],
        { requestId: 'message-id', lockToken: 'lock-token' },
      ),
    ).resolves.toEqual({
      reply: 'Resposta segura',
      needsHandoff: true,
      handoffReason: 'clinical_risk_ambiguous',
      safetyDecision: {
        policyVersion: 'medical-safety-v1',
        category: 'clinical_risk_ambiguous',
        action: 'clinical_handoff',
        source: 'pre_llm',
        reasonCode: 'CLINICAL_RISK_AMBIGUOUS',
      },
    });
  });

  it('discards malformed safety metadata instead of persisting free-form data', async () => {
    const { subject, post } = build();
    post.mockResolvedValue({
      data: {
        reply: 'Resposta',
        safety_decision: {
          policy_version: 'medical-safety-v1',
          category: 'categoria inventada com dados do paciente',
          action: 'allow',
          source: 'pre_llm',
          reason_code: 'INVALID',
        },
      },
    });

    await expect(
      subject.callReceptionist('mensagem', 'contact', 'tenant', 'conversation'),
    ).resolves.toBeNull();
  });

  it('fails closed when category and action contradict each other', async () => {
    const { subject, post } = build();
    post.mockResolvedValue({
      data: {
        reply: 'Não enviar esta resposta',
        safety_decision: {
          policy_version: 'medical-safety-v1',
          category: 'clinical_emergency',
          action: 'allow',
          source: 'pre_llm',
          reason_code: 'CLINICAL_EMERGENCY_SIGNAL',
        },
      },
    });

    await expect(
      subject.callReceptionist('mensagem', 'contact', 'tenant', 'conversation'),
    ).resolves.toBeNull();
  });

  it('fails closed when a reason code or source contradicts the category', async () => {
    const { subject, post } = build();
    post.mockResolvedValue({
      data: {
        reply: 'Não enviar esta resposta',
        safety_decision: {
          policy_version: 'medical-safety-v1',
          category: 'none',
          action: 'allow',
          source: 'post_output',
          reason_code: 'SELF_HARM_IMMEDIATE_RISK',
        },
      },
    });

    await expect(
      subject.callReceptionist('mensagem', 'contact', 'tenant', 'conversation'),
    ).resolves.toBeNull();
  });
});
