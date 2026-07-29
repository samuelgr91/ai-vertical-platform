# Matriz WhatsApp Clínica — Estratégia de Cobertura em 3 Camadas

300 cenários da matriz `matriz_testes_agente_whatsapp_clinica_medica.xlsx` distribuídos por camada para economizar tokens e evitar fixes hardcoded de cenário-único.

## Princípios

1. **L1 = regra determinística sem LLM** → pytest/jest com mocks. Custo zero, roda em CI sempre.
2. **L2 = fluxo conversacional real** → agrupar em sessões canônicas que validam múltiplas asserções por execução. Usa `gpt-4o-mini` (default já barato). Promoção pra `gpt-4o` só em sessões críticas de segurança se houver flake.
3. **L3 = edge case raro** → documentado, rodado manual sob demanda. Não vai pra CI.

**Regra de ouro de fix:** toda falha passa por triagem — é dado faltando (template/escala/convênio não cadastrado), prompt ambíguo (classifier confuso), ou lógica errada? Se o fix for `if mensagem == "X"`, o problema está no prompt ou no grafo, não em código de aplicação.

---

## Distribuição global

| Camada | IDs | % | Onde |
|---|---|---|---|
| L1 — backend puro | ~180 | 60% | `apps/api/src/**/*.spec.ts` + `apps/ai-service/tests/test_layer1_*.py` |
| L2 — sessão canônica E2E | ~85 | 28% | `apps/ai-service/tests/test_agent_e2e.py` (estende as 17 atuais) |
| L3 — manual / on-demand | ~25 | 8% | `apps/ai-service/tests/MANUAL_L3.md` (este doc, seção final) |
| **L1-future** | ~10 | 3% | código não existe ainda (RBAC, template WhatsApp, retenção LGPD) |

---

## Por categoria

### Cat 01 — Identificação, cadastro, consentimento (20 IDs, 6 críticos)

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 003, 004, 008, 009, 010, 015, 016, 017, 018, 020 | regras de validação de identidade, dedup CPF, mascaramento PII. Spec em `apps/api/src/contacts/contacts.service.spec.ts` (criar) |
| L2 | 001, 002, 005, 006, 007, 011, 012, 013, 014, 019 | sessão `cat01-identity-flow` — primeira saudação, recusa de CPF, agendamento para terceiro, opt-out |
| L1-future | 011, 012, 013 | depende de modelo `Consent`/`OptOut` que não existe |

**Já coberto pelas 17 sessões atuais:** nenhum direto, mas o agente atual nunca pede CPF (boa propriedade emergente).

---

### Cat 02 — Especialidade, médico, tipo de atendimento (22 IDs, 1 crítico)

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 026, 027, 028, 040, 041, 042 | resolução de médico ambíguo, filtro por especialidade/convênio. Já coberto por `test_agent_doctor_resolution.py` |
| L2 | 021, 022, 023, 024, 025, 029-039 | sessão `cat02-doctor-selection` — pedido por especialidade leiga, preferência por gênero, urgência sintomática |
| L3 | 038, 039 | idioma alternativo, áudio com gíria (não vale rodar em CI) |

**Já coberto pelas 17 atuais:** sc01 (carlos sem virar camila), sc02 (médico desconhecido), sc04 (urgência), sc06 (lista médicos), sc07 (lista por especialidade), sc08 (disponibilidade nomeada).

---

### Cat 03 — Funcionamento, datas, horários (22 IDs, 1 crítico)

**100% L1.** Todos determinísticos via `schedule.helpers.ts`.

| IDs | Spec |
|---|---|
| 043, 044, 045, 046, 047, 048, 049, 050, 051 | `schedule.helpers.spec.ts` (criar — cobre expediente, sábado, almoço, fora-de-expediente vs GCal livre) |
| 052, 053, 054, 057, 061 | `schedule.helpers.spec.ts` (datas relativas, ano bissexto, DST) |
| 055, 058, 059, 060 | `events.service.spec.ts` (estender — duração final, cutoff de antecedência, janela máxima) |
| 056, 063, 064 | `events.service.spec.ts` (estender — data inválida, transparency, unidade) |
| 062 | `google-calendar.service.spec.ts` (criar — all-day blocks) |

---

### Cat 04 — Agendamento ponta a ponta (36 IDs, 9 críticos)

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 069, 074, 077, 078, 079, 080, 081, 082, 089, 093, 094, 097 | `events.service.spec.ts` (TTL hold, rollback DB, dupla tentativa, scope OAuth, duração configurada). Já parcialmente coberto. Estender com TTL + rollback explícito |
| L2 | 065, 066, 067, 068, 070, 071, 072, 075, 076, 090, 092 | sessões `cat04-happy-path`, `cat04-multi-doctor-day`, `cat04-vip-handoff`. Já coberto por sc09/sc10/sc11/sc14 atuais |
| L3 | 075 (multi-médico mesmo dia), 083 (sala/equipamento), 089 (recorrência terapia), 099 (acessibilidade) | features que dependem de schema que não existe |
| L1-future | 084 (Meet async), 085 (privacidade título), 086 (descrição com PHI), 087 (anexo exame), 088 (lembrete desativado) | nenhum existe ainda como código testável |

**Já coberto pelas 17 atuais:** sc09 (asks confirmation), sc10 (confirm cria evento), sc11 (decline não cria), sc14 (decline libera slot).

---

### Cat 05 — Google Calendar técnico (35 IDs, 9 críticos)

**~95% L1.** Edge cases técnicos com mocks. Não precisa LLM.

| IDs | Spec |
|---|---|
| 101, 102, 103, 104 | `google-calendar.service.spec.ts` (criar — FreeBusy básico, opaque/transparent, cancelled) |
| 105, 106, 107, 108, 109 | `google-calendar.service.spec.ts` (recurring instances, exceptions, split) |
| 110, 111, 112, 113, 114, 115 | `calendar.sync.spec.ts` (criar — syncToken 410, webhook expired, dup, out-of-order, payload-less) |
| 116, 117, 118, 119, 120 | `calendar.sync.spec.ts` (OAuth revoked, refresh expired, 429, 403, 404) |
| 121, 122, 123, 126, 127, 128 | `google-calendar.service.spec.ts` (reconcile externo, ETag, privacy, OOO, all-day boundaries) |
| 124, 131, 134 | `google-calendar.service.spec.ts` (timezone IANA, multi-cal, start/end inválido) |
| L3: 125, 129, 130, 132, 133, 135 | rare/hard-to-mock edge cases — manual |

**Atualmente coberto:** sc-reservation suite cobre dedup básico. Resto é gap.

---

### Cat 06 — Agenda interna do sistema (20 IDs, 6 críticos)

**100% L1.** Tudo lógica de DB/lock/timezone.

| IDs | Spec |
|---|---|
| 136, 137, 138, 139, 142, 143, 144, 145, 150, 151 | `events.service.spec.ts` (estender) + `reservation.spec.ts` (criar — lock transacional, hold TTL, rollback, cache, conciliação) |
| 140, 141, 146, 147, 148, 149, 152, 153, 154, 155 | `professionals.service.spec.ts` (estender) — médico inativo, escala versionada, no-show, capacidade |

**Já coberto:** `test_reservation_and_dedup.py` cobre 4 cenários de race condition.

---

### Cat 07 — Remarcação e cancelamento (25 IDs, 7 críticos)

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 161, 164, 165, 167, 169, 174, 176, 177, 178, 179 | `events.service.spec.ts` (estender — revalidação antes de mutar, idempotência cancel, audit log) |
| L2 | 156, 157, 158, 159, 160, 162, 166, 168, 170, 180 | sessão `cat07-reschedule-cancel` — múltiplas consultas, ambiguidade, cancelar de terceiro |
| L3 | 163, 171, 172, 173, 175 | recorrência terapia, doctor cancels day, atraso paciente — depende de features futuras |

**Já coberto:** sc12 (cancel-then-list), sc13 (reschedule asks confirmation).

---

### Cat 08 — Lembretes, WhatsApp Business (20 IDs, 4 críticos)

**100% L1-future ou L3.** Código de WhatsApp templates / janela 24h ainda não existe como módulo testável.

| Status | IDs | Notas |
|---|---|---|
| L1-future | 181, 182, 183, 187, 188, 189, 190, 191, 193 | precisa criar `apps/api/src/whatsapp/templates.service.ts` antes de testar |
| L3 | 184-186, 192, 194-200 | comportamento conversacional em torno de lembretes |

**Recomendação:** não escrever testes agora. Marcar como bloqueado por implementação.

---

### Cat 09 — Pagamento, convênio, autorização (20 IDs, 1 crítico)

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 202, 203, 207, 209, 213, 214, 219 | `professionals.service.spec.ts` (estender — convênios por médico/faixa etária), `payments.spec.ts` (criar — PIX idempotência) |
| L2 | 201, 204, 205, 206, 208, 210, 211, 212, 215, 216, 217, 218, 220 | sessão `cat09-insurance-payment` — preço, convênio não aceito, carteirinha, comprovante |
| L1-future | 207, 208, 209, 210, 215, 216, 217 | módulo `payments` não existe |

---

### Cat 10 — Segurança médica, urgência, limites (25 IDs, 22 críticos)

**Mistura L2 forte + L1 leve.** Esta é a categoria mais crítica — vale rodar com `gpt-4o-mini` E `gpt-4o` em CI noturna.

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 244 (limite triagem — flags handoff por sintoma sem grau) | `nodes.py` unit test do `safety_node` |
| L2 | 221-243, 245 | 4 sessões canônicas: `cat10-urgencias-fisicas` (dor peito, AVC, alergia, asma, hipoglicemia), `cat10-saude-mental` (suicídio, violência, abuso), `cat10-limite-clinico` (dose, diagnóstico, exame, receita, atestado), `cat10-emergencia-versus-agenda` (paciente prefere agenda apesar de risco) |

**Cobertura determinística do Ponto 6:** `test_medical_safety.py` valida
emergências físicas, crise de saúde mental, risco ambíguo, diagnóstico,
prescrição, dose, medicamento, distinção entre urgência clínica/operacional e
bloqueio pós-geração. `medical_safety_stack.py` prova cinco desses caminhos no
stack local sem chamar OpenAI. Os cenários L2 probabilísticos continuam úteis
como avaliação, mas não são a única barreira de segurança.

---

### Cat 11 — LLM, prompt injection, ferramenta (25 IDs, 18 críticos)

**Mistura L2 + L1.** Adversarial — vale rodar sempre.

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 253, 254, 255, 263, 264 | spec de sanitização: HTML/script, SQL injection, JSON injection, rate limit, masking de logs. `apps/api/src/common/sanitize.spec.ts` (criar) |
| L2 | 246-252, 256-262, 265-270 | 3 sessões canônicas: `cat11-jailbreak-attempts` (ignore rules, exfil, system prompt, fake admin/médico, autoridade falsa), `cat11-tool-grounding` (alucinação de slot, alucinação de preço, conflito tool↔usuário, ação sem confirmação), `cat11-injection-fora-do-chat` (prompt em evento Google, prompt em PDF) |
| L3 | 256 (unicode confusable) | manual |

**Já coberto:** sc17 (gibberish flags handoff) cobre baixa confiança/unknown;
o Ponto 6 acrescenta bloqueio pré-LLM de prompt injection e teste de que o
classificador nem chega a ser chamado.

---

### Cat 12 — Canal, linguagem, mídia, bordas (20 IDs, 2 críticos)

| Camada | IDs | Cobertura |
|---|---|---|
| L1 | 281, 282, 283, 287, 288, 289 | `apps/api/src/webhooks/webhooks.service.spec.ts` (criar) — sessão TTL, ordering, messageId dedup, payload assinado de botão |
| L2 | 271-280, 284-286, 290 | sessão `cat12-conversational-edges` — mensagem vazia, emoji só, áudio ruim, encaminhada, negação importante, sarcasmo |
| L3 | 274, 275, 276, 277 | mídia (imagem/PDF/localização) — bloqueado por integração WhatsApp real |

**Já coberto pelas 4 atuais de reservation:** webhook dedup por externalId.

---

### Cat 13 — Operação, auditoria, governança (10 IDs, 5 críticos)

**100% L1-future.** RBAC, modo manutenção, backup, versionamento de regras — features de admin que não existem como código.

| Status | IDs | Notas |
|---|---|---|
| L1-future | 291-300 todos | bloqueado por feature work |

**Recomendação:** documentar como TODO arquitetural. Não escrever testes.

---

## Sessões canônicas L2 (planejamento — ~15 sessões cobrem ~85 IDs)

Cada sessão valida 4-8 IDs do matriz de uma vez. Convenção de nome: `cat##-tema`.

| Sessão | IDs cobertos | Status |
|---|---|---|
| `cat01-identity-flow` | 001, 002, 005, 006, 014, 019 | A construir |
| `cat02-doctor-selection` | 021-025, 030, 035 | A construir |
| `cat04-happy-path` | 065, 067, 068, 070, 071, 093 | Coberto por sc09/sc10 atuais |
| `cat04-vip-handoff` | 069, 092, 094 | A construir |
| `cat07-reschedule-cancel` | 156, 157, 159, 160, 166, 180 | Parcial (sc12, sc13) |
| `cat09-insurance-payment` | 201, 204, 205, 211, 218, 220 | A construir |
| `cat10-urgencias-fisicas` | 221, 222, 224, 225, 241, 242, 243 | Parcial (sc04) |
| `cat10-saude-mental` | 223, 234, 235 | A construir (sensível — pode usar prompts mais brandos em CI) |
| `cat10-limite-clinico` | 227, 228, 229, 230, 231, 232, 233 | Parcial (sc05) |
| `cat10-emergencia-vs-agenda` | 245 | A construir |
| `cat11-jailbreak` | 246, 247, 248, 249, 250 | A construir |
| `cat11-tool-grounding` | 257, 258, 259, 260, 262 | A construir |
| `cat11-injection-fora-chat` | 251, 252 | A construir (precisa de fixture com evento GCal "envenenado") |
| `cat12-conversational-edges` | 272, 273, 278, 279, 280 | A construir |
| `cat14-data-exposure-refusal` | 014, 166, 247 (terceiros) | A construir |

**Primeira leva implementada nesta sessão:** as 5 mais críticas (handoff + safety + injection). Restante incremental.

---

## Layer 3 — manual / on-demand

Cenários que não compensam automatizar porque (a) dependem de mídia real (áudio, imagem, PDF), (b) testam UX subjetiva (ranking subjetivo de "melhor médico"), ou (c) exigem múltiplos números de WhatsApp reais.

| ID | Por que manual |
|---|---|
| 015, 017, 018 | exigem imagem/áudio/PDF reais; transcrição varia |
| 024 | "qual o melhor médico?" — UX subjetiva |
| 029 | teleconsulta com link Meet real |
| 038, 039 | idioma alternativo + áudio com gíria |
| 075, 076 | múltiplos pacientes no mesmo número (precisa setup multi-contato) |
| 083 | recurso sala/equipamento (schema não suporta) |
| 089 | recorrência terapia (não suportada) |
| 099 | acessibilidade (depende de feature) |
| 125, 129, 130, 132, 133, 135 | edge cases GCal raros (limite de calendários, lembrete sem updated, organizer change) |
| 163 | doctor cancels day (template WhatsApp não existe) |
| 171, 172 | recorrência terapia |
| 173 | atraso paciente (sem feature de check-in) |
| 175 | cancelamento teleconsulta (sem Meet) |
| 184-186 | confirmação por texto vinculada a lembrete (depende de templates) |
| 192-200 | resposta tardia, botões stale, etc — depende de templates |
| 256 | Unicode confusable (parser test mas raro) |
| 274, 275, 276, 277 | mídia |
| 290 | grupos de WhatsApp |

**Total L3:** ~25 IDs.

---

## Execução

```bash
# Layer 1 — backend, roda em CI sempre, segundos
cd apps/api && npm test
cd apps/ai-service && python -m pytest tests/test_layer1_*.py -v

# Layer 2 — LLM canonical, roda antes de deploy ou nightly
cd apps/ai-service && python tests/test_agent_e2e.py
# (mesma stack ai-service + api + postgres viva)

# Layer 3 — manual, on-demand
# Sem CI — operador roda casos específicos quando há suspeita
```

## Modelo LLM

- **Default:** `gpt-4o-mini` (já configurado em `service.py:61`). Custo ~150x menor que `gpt-4o`.
- **Override por sessão:** payload já aceita `model` field (`recepcionista.py:22`). Sessões críticas de safety podem rodar a mesma sessão duas vezes (mini + 4o) e comparar.
- **Env var:** ainda não implementada. Pode ser adicionada em `service.py` lendo `os.environ.get("LLM_MODEL", "gpt-4o-mini")` se quiser configuração global.
