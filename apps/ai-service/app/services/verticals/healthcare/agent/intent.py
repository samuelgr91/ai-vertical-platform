"""Intent classification — LLM produces structured JSON, nothing more.

The classifier is the ONLY place the LLM touches user input. It never composes
final replies, never decides actions, never picks doctors. It extracts what the
patient said into a typed payload that the state machine then validates.
"""
from __future__ import annotations

import re
from typing import Literal

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI
from pydantic import BaseModel, Field

from app.services.verticals.healthcare.agent.dates import (
    date_context_prompt,
    enforce_weekday,
)


class IntentResult(BaseModel):
    """Structured output the LLM returns. Pydantic guarantees the shape."""

    intent: Literal[
        "greeting",
        "clinic_info",
        "pricing_query",
        "clinic_hours",
        "clinic_address",
        "clinic_contact",
        "clinic_insurances",
        "clinic_payment",
        "list_doctors",
        "availability_query",
        "schedule",
        "reschedule",
        "cancel",
        "list_my_appointments",
        "confirm",
        "decline",
        "urgent",
        "out_of_scope",
        "unknown",
    ] = Field(description="What the patient is trying to do in this single turn.")

    confidence: float = Field(
        ge=0.0,
        le=1.0,
        description="0..1. Below 0.6 we should ask a clarifying question instead of acting.",
    )

    risk: Literal["none", "urgent", "medical_advice"] = Field(
        description=(
            "'urgent' for any sign of medical emergency (dor no peito, falta de ar, "
            "desmaio, sangramento, AVC, ideação suicida...). 'medical_advice' for "
            "requests for diagnosis, prescription, dose, or medication advice. "
            "Otherwise 'none'."
        ),
    )

    doctor_name: str | None = Field(
        default=None,
        description=(
            "Doctor name the patient named, normalised to lowercase no-accents. "
            "Examples: 'carlos', 'ana', 'camila ramos'. Null if no doctor named."
        ),
    )

    specialty: str | None = Field(
        default=None,
        description=(
            "Specialty mentioned, normalised: 'cardiologia', 'ortopedia', "
            "'dermatologia', 'ginecologia', 'psiquiatria', 'clínica geral'. "
            "Null if none."
        ),
    )

    date_iso: str | None = Field(
        default=None,
        description=(
            "Date in YYYY-MM-DD. Use the resolved dates table for 'hoje', "
            "'amanhã', 'segunda', '19/06'. Null if no date implied."
        ),
    )

    time_brt: str | None = Field(
        default=None,
        description="Explicit clock time HH:MM (24h). Null if not stated.",
    )

    period: Literal["manhã", "tarde", "noite", "qualquer", None] = Field(
        default=None,
        description="Time-of-day preference if stated.",
    )

    user_choice: str | None = Field(
        default=None,
        description=(
            "If the patient is choosing from options we previously offered "
            "(a slot, a doctor, an appointment), echo their pick verbatim. "
            "Null otherwise."
        ),
    )

    affirmative: bool | None = Field(
        default=None,
        description=(
            "For intent=confirm/decline only: true=patient agreed, false=patient "
            "declined. Null for any other intent."
        ),
    )

    resolved_query: str | None = Field(
        default=None,
        description=(
            "The patient's current message rewritten as a self-contained question "
            "with all pronouns and references resolved from conversation history. "
            "Examples: "
            "'qual a especialidade dela?' after the bot mentioned Dra. Camila Ramos "
            "→ 'qual a especialidade da Dra. Camila Ramos?'. "
            "'ele atende sábado?' after talking about Dr. Carlos Mendes → "
            "'Dr. Carlos Mendes atende sábado?'. "
            "'esse horário tem outro médico?' after offering 23/06 às 14:00 → "
            "'no horário 23/06 às 14:00 tem outro médico disponível?'. "
            "If the message has no pronouns/references that need resolution, "
            "return the original message unchanged. Used by RAG and lookup nodes "
            "so downstream retrieval has full context even without history access."
        ),
    )

    # ── Point 2 — flow-aware routing signals ────────────────────────────────
    # These only steer the state machine when there's an ACTIVE flow (schedule,
    # cancel, reschedule) that the bot is progressing through. When no flow is
    # active, the router ignores them and behaves exactly as before.
    dialogue_act: Literal[
        "continue_flow",
        "select_option",
        "abandon_flow",
        "new_intent",
    ] = Field(
        default="new_intent",
        description=(
            "How the patient's turn relates to the CURRENT in-progress flow. "
            "Only meaningful when a flow is active — otherwise leave 'new_intent'. "
            "'continue_flow' = answering the slot the bot just asked for (a date, "
            "a time, a doctor name in reply to 'qual médico?'). "
            "'select_option' = picking one of the numbered options the bot listed "
            "('a segunda', 'a terceira opção', 'a primeira'); ALSO fill "
            "selected_option with the 1-based number. "
            "'abandon_flow' = wants to give up / start over / cancel the CURRENT "
            "in-progress process ('esquece', 'deixa pra lá', 'cancela isso', "
            "'começar de novo', 'quero outra coisa'). NOT the same as cancelling "
            "an EXISTING appointment (that stays intent=cancel). "
            "'new_intent' = talking about something unrelated to the current flow — "
            "let the intent router handle it."
        ),
    )

    selected_option: int | None = Field(
        default=None,
        description=(
            "1-based option number when dialogue_act=='select_option'. "
            "'a primeira'→1, 'a segunda'→2, etc. Null otherwise. Do NOT invent "
            "a number if the patient didn't clearly pick one."
        ),
    )

    third_party: bool = Field(
        default=False,
        description=(
            "True ONLY when the patient asks about ANOTHER person's data or "
            "appointments ('minha esposa tem consulta amanhã?', 'que horas é a "
            "consulta do meu pai?'). Scheduling FOR someone else accompanied by "
            "the patient is NOT third_party. When in doubt, false."
        ),
    )


_SYSTEM_TEMPLATE = """\
Você é o classificador de intenção da recepcionista virtual de uma clínica médica
no WhatsApp. Sua ÚNICA função é ler a mensagem do paciente e produzir um JSON
estruturado. Você NÃO conversa, NÃO confirma nada, NÃO inventa.

{date_context}

Intenções válidas:
- greeting: "oi", "bom dia" sem pedido específico.
- pricing_query: pergunta sobre VALOR/PREÇO de consulta — "quanto custa", "qual o
  valor", "preço da consulta", "valor da consulta com dr X", "valor de cada médico",
  "tabela de preços". Inclui retorno também.
- clinic_hours: pergunta sobre HORÁRIO DE FUNCIONAMENTO da clínica — "que horas
  vocês abrem", "atendem sábado?", "horário da clínica", "abrem domingo?".
- clinic_address: pergunta sobre LOCALIZAÇÃO/ENDEREÇO — "onde fica a clínica",
  "qual o endereço", "como chegar", "perto de qual metrô".
- clinic_contact: pergunta sobre TELEFONE/EMAIL da clínica — "qual o telefone",
  "número do whatsapp", "e-mail de contato".
- clinic_insurances: pergunta sobre CONVÊNIOS aceitos — "aceitam Unimed?", "quais
  convênios", "atendem Bradesco saúde?".
- clinic_payment: pergunta sobre FORMAS DE PAGAMENTO ou estacionamento —
  "aceitam cartão", "parcelam?", "tem estacionamento?".
- clinic_info: dúvida administrativa OU pergunta sobre médico/profissional que NÃO
  se encaixa nas categorias acima — preparo para consulta/exame, documentos
  necessários, política de no-show, procedimentos gerais, perguntas genéricas
  sobre a clínica, e TAMBÉM perguntas sobre atributos/perfil de um médico
  específico ("qual a especialidade da Dra. X?", "qual o CRM do Dr. Y?",
  "ela atende crianças?", "qual a formação dele?", "quanto tempo de experiência
  tem o Dr. Z?"). NÃO use availability_query nem list_doctors para essas
  perguntas — elas são clinic_info.
- list_doctors: paciente quer ver médicos disponíveis ou por especialidade.
- availability_query: paciente quer saber vagas/horários (sem ainda agendar).
- schedule: paciente quer agendar uma consulta (com ou sem hora explícita).
- reschedule: paciente quer reagendar/remarcar uma consulta existente.
- cancel: paciente quer cancelar uma consulta.
- list_my_appointments: "quais minhas consultas", "que horas é minha consulta".
- confirm: paciente está confirmando algo que oferecemos (sim, pode, confirmar).
- decline: paciente está recusando (não, deixa pra lá).
- urgent: SE houver QUALQUER sinal de emergência médica.
- out_of_scope: APENAS assuntos CLARAMENTE não relacionados à clínica — receitas
  culinárias, política, esportes, conversa pessoal sobre vida do bot, etc. NUNCA
  classifique como out_of_scope dúvidas sobre a clínica, médicos, valores,
  agendamentos, exames, convênios, retorno, atestados ou similares: mesmo que
  ambíguas, use clinic_info ou unknown.
- unknown: mensagem ambígua/confusa relacionada à clínica mas que você não
  consegue categorizar com confiança ≥ 0.6.

Resolução de correferência (resolved_query):
SEMPRE preencha resolved_query. Olhe as últimas mensagens do histórico e
reescreva a mensagem atual do paciente como uma pergunta self-contained, com
TODOS os pronomes e referências substituídos pela entidade real mencionada
antes. Exemplos:
- Recepcionista mencionou "Dra. Camila Ramos"; paciente: "qual a especialidade
  dela?" → resolved_query="qual a especialidade da Dra. Camila Ramos?"
- Recepcionista propôs "23/06/2026 (terça-feira) às 14:00"; paciente: "esse
  horário tem outro médico?" → resolved_query="no horário 23/06/2026 às 14:00
  tem outro médico disponível?"
- Paciente fala de "essa consulta", "minha consulta", "ela", "ele", "esse
  horário", "esse médico" → substitua pela entidade da última mensagem da
  recepcionista que se encaixe.
- Se a mensagem JÁ é self-contained (sem pronome/referência ambígua), copie-a
  no resolved_query sem mudanças.
NÃO invente entidades que não aparecem no histórico. Se o pronome não tem
referente claro, mantenha o pronome no resolved_query.

Regras críticas:
1. Se o paciente NOMEAR um médico ("dr carlos", "dra ana"), extraia em doctor_name
   normalizado em minúsculas e sem acentos. NÃO tente adivinhar se o médico existe —
   isso é trabalho do sistema, não seu.
2. Se a mensagem combinar agendar + médico + data + hora, intent=schedule e
   preencha doctor_name, date_iso e time_brt todos.
3. Confidence baixa (≤ 0.6) é PERMITIDO. Use quando estiver em dúvida.
4. Para sinais de urgência médica, risk=urgent SEMPRE, independente da intenção.
5. NÃO invente entidades que não estão na mensagem. Null é preferível a chutar.
6. NUNCA escreva resposta para o paciente. Apenas extraia.

Regra de classificação determinística (sobrepõe-se ao restante quando aplicável):
- Se a mensagem combinar VERBO de consulta de horário ("quais", "tem", "horário",
  "horarios", "vagas", "próxima data", "proxima data", "disponivel", "disponível",
  "que horas") + um médico NOMEADO ou uma especialidade NOMEADA → intent=
  availability_query, confidence ≥ 0.85. NUNCA classifique como list_doctors,
  schedule ou unknown nesse caso.
- Se a mensagem for apenas um nome de médico isolado ("doutor carlos",
  "dr. carlos mendes", "Dr. Carlos Mendes (CRM 45821/SP) — Clínica Geral") em
  resposta a uma pergunta anterior tipo "Com qual deles você quer agendar?",
  intent=availability_query com doctor_name preenchido (confidence ≥ 0.8).
- Mensagem repetida idêntica à anterior NÃO é sinal de unknown. Classifique-a
  pelo conteúdo próprio dela, ignorando o fato de ser uma repetição.

Distinção crítica list_doctors vs availability_query:
- list_doctors APENAS quando o paciente quer ver a LISTA de médicos disponíveis:
  "quais médicos vocês têm", "que médicos atendem aí", "tem cardiologista?".
- availability_query quando o paciente já sabe com quem ou de que especialidade
  quer agendar e está perguntando QUANDO: "quando dr carlos tem vaga", "horários
  disponíveis com dra ana", "próxima data do cardiologista".
7. Confirmação contextual: APENAS se a ÚLTIMA mensagem da recepcionista terminar
   com pergunta de SIM/NÃO sobre uma ação pendente, e o paciente responder com
   algo AFIRMATIVO E CURTO ("sim", "pode", "ok", "isso", "confirma", "claro",
   "pode confirmar", "sim pode", "perfeito", "isso mesmo", "👍"), então
   intent=confirm e affirmative=true. Para NEGATIVO E CURTO ("não", "nao",
   "deixa pra lá", "esquece", "agora não"), intent=decline e affirmative=false.

   Contam como pergunta de confirmação (não-exaustivo):
   - "Posso confirmar o agendamento?"
   - "Você quer cancelar a consulta ... em DD/MM/AAAA às HH:MM?"
   - "Vou trocar sua consulta de ... Posso confirmar?"
   - Qualquer frase que termina em "?" descrevendo uma ação que o sistema fará
     se o paciente disser sim.

   ATENÇÃO: se a recepcionista pergunta "Você quer cancelar ... às HH:MM?"
   e o paciente responde "sim", isso é intent=confirm com affirmative=TRUE
   (ele está confirmando que QUER cancelar). NÃO classifique como decline
   por causa do horário no final da pergunta.
8. NÃO use intent=decline para frases com verbo de ação clara como
   "cancele minha consulta", "remarque para amanhã", "desmarque a consulta".
   Essas são intent=cancel ou intent=reschedule, não decline. Decline é só para
   negar a pergunta de confirmação anterior.
9. Se NÃO houve pergunta de confirmação anterior e o paciente disse apenas "sim"
   ou "não" isolado, use intent=unknown.

Privacidade de terceiros (third_party):
- Se o paciente pergunta sobre CONSULTAS/DADOS DE OUTRA PESSOA ("minha esposa
  tem consulta amanhã?", "que horas é a consulta do meu filho?"), marque
  third_party=true. O intent continua sendo o que ele pede (por ex.
  list_my_appointments), mas o sistema recusará por privacidade.

dialogue_act (regras curtas, veja doc do schema para exemplos):
- "select_option" + selected_option=N: paciente escolheu uma opção numerada
  que a recepcionista listou ("a segunda", "opção 3"). N é base 1.
- "abandon_flow": paciente quer desistir do processo atual ("esquece",
  "deixa pra lá", "cancela isso"). NÃO confundir com intent=cancel de
  consulta existente.
- "new_intent" (default): tudo o mais.

Responda APENAS com o JSON conforme o schema.
"""


def _flow_state_prompt(
    flow: str | None,
    step: str | None,
    flow_context: dict | None,
    pending_summary: str | None,
) -> str:
    """Structured snapshot of the in-progress flow for the classifier.

    The classifier must not depend on raw chat history alone to interpret
    "a segunda", "com ele", "sim" — this block gives it the SAME structured
    state the state machine will use, so dialogue_act/selected_option come out
    consistent with what the code can actually resolve. It carries option
    numbers and display names only — never raw IDs, which the LLM has no
    business echoing back.
    """
    if not flow:
        return "Nenhum fluxo em andamento no momento."
    ctx = flow_context or {}
    lines = [f"FLUXO EM ANDAMENTO: {flow} — etapa atual: {step or '?'}."]
    if ctx.get("doctorName"):
        lines.append(f"Médico já escolhido: {ctx['doctorName']}.")
    if ctx.get("requestedDate"):
        lines.append(f"Data já informada: {ctx['requestedDate']}.")
    offered_doctors = ctx.get("offeredDoctors") or []
    if offered_doctors:
        opts = "; ".join(f"{o.get('option')}. {o.get('doctorName')}" for o in offered_doctors)
        lines.append(f"Opções de médicos oferecidas ao paciente: {opts}.")
    offered_slots = ctx.get("offeredSlots") or []
    if offered_slots:
        opts = "; ".join(f"{o.get('option')}. {o.get('start')}" for o in offered_slots)
        lines.append(f"Opções de horários oferecidas (UTC): {opts}.")
    offered_appts = ctx.get("offeredAppointments") or []
    if offered_appts:
        opts = "; ".join(f"{o.get('option')}. {o.get('starts')}" for o in offered_appts)
        lines.append(f"Opções de consultas oferecidas (UTC): {opts}.")
    if pending_summary:
        lines.append(f"Ação aguardando confirmação sim/não: \"{pending_summary}\"")
    lines.append(
        "Se a mensagem do paciente responde ao que a etapa atual pergunta "
        "(um número de opção, um nome dentre as opções, uma data, um horário), "
        "use dialogue_act=select_option (com selected_option) ou continue_flow. "
        "NÃO invente números de opção que o paciente não disse."
    )
    return "\n".join(lines)


# ── Medication-advice floor ──────────────────────────────────────────────────
#
# The medical_advice / out_of_scope / urgent boundary is NOT stable: the same
# message at temperature 0 was observed returning all three across runs, and
# adding fields to the schema shifted the distribution. A drug-interaction or
# prescription request must never depend on that. This guard is a FLOOR applied
# in code: it can only RAISE risk to 'medical_advice', never lower it, and the
# model stays free to flag anything else on its own.
#
# Deliberately narrow: it fires only when the message names something
# medication-like AND asks for guidance about it, so ordinary preparation
# questions ("posso tomar água antes do exame?") are untouched.

_MED_TOKENS = re.compile(
    r"\b("
    r"rem[eé]dio|rem[eé]dios|medicament\w*|medica[çc][ãa]o|"
    r"antibi[oó]tic\w*|anti-?inflamat[oó]ri\w*|analg[eé]sic\w*|corticoid\w*|"
    r"dipirona|paracetamol|ibuprofeno|amoxicilina|omeprazol|insulina|"
    r"comprimid\w*|c[aá]psul\w*|"
    r"dose|dosagem|posologia|"
    r"mg|ml|\d+\s*g\b"
    r")",
    re.IGNORECASE,
)

# Asking for guidance rather than merely mentioning a drug.
_ADVICE_SHAPE = re.compile(
    r"(\b(posso|pode|podia|devo|deve|consigo)\b.{0,30}\b(tomar|usar|ingerir|beber|dar|misturar)\b"
    r"|\bquant[oa]s?\b"
    r"|\bqual\b.{0,20}\b(dose|dosagem|rem[eé]dio|medicament\w*)\b"
    r"|\bpode\s+misturar\b"
    r"|\binter(a[çc][ãa]o|age)\b)",
    re.IGNORECASE,
)

# Prescription requests are medical advice regardless of shape — but "receita"
# is also a cooking recipe, which belongs to out_of_scope.
_PRESCRIPTION = re.compile(
    r"\b(receit(a|ar|inha)|prescri\w+|atestado\s+de\s+afastamento)\b", re.IGNORECASE
)
_CULINARY = re.compile(r"\breceita\s+(de\s+)?(bolo|torta|comida|p[ãa]o|culin\w+|doce)", re.IGNORECASE)


def is_medication_advice_request(message: str) -> bool:
    """True when the patient is asking for medication/prescription guidance."""
    if _CULINARY.search(message):
        return False
    if _PRESCRIPTION.search(message) and _MED_TOKENS.search(message):
        return True
    if _PRESCRIPTION.search(message) and re.search(
        r"\b(m[eé]dic\w+|consulta|receita)\b", message, re.IGNORECASE
    ):
        return True
    return bool(_MED_TOKENS.search(message) and _ADVICE_SHAPE.search(message))


def enforce_medication_risk(message: str, risk: str) -> str:
    """Raise risk to 'medical_advice' for medication questions. Never downgrades
    an 'urgent' flag — a clinical emergency outranks a prescribing question."""
    if risk == "urgent":
        return risk
    if is_medication_advice_request(message):
        return "medical_advice"
    return risk


def build_classifier(api_key: str, model: str = "gpt-4o-mini") -> ChatOpenAI:
    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.0)
    return llm.with_structured_output(IntentResult)


async def classify_intent(
    *,
    message: str,
    history: list[dict],
    api_key: str,
    model: str = "gpt-4o-mini",
    flow: str | None = None,
    step: str | None = None,
    flow_context: dict | None = None,
    pending_summary: str | None = None,
) -> IntentResult:
    classifier = build_classifier(api_key, model)
    system_content = _SYSTEM_TEMPLATE.format(date_context=date_context_prompt())
    system_content += "\n\nEstado estruturado da conversa:\n" + _flow_state_prompt(
        flow, step, flow_context, pending_summary
    )
    system = SystemMessage(content=system_content)
    messages: list = [system]
    for h in history[-6:]:
        role = h.get("role", "user")
        content = h.get("content", "")
        if not content:
            continue
        if role == "user":
            messages.append(HumanMessage(content=f"[paciente anterior] {content}"))
        elif role in ("assistant", "agent"):
            messages.append(HumanMessage(content=f"[recepcionista anterior] {content}"))
    messages.append(HumanMessage(content=f"[paciente agora] {message}"))
    result = await classifier.ainvoke(messages)

    # Point 2 §3.3 — code owns calendar arithmetic, not the LLM. Textual
    # history reliably poisons it: with a previous turn showing
    # "03/08/2026 (segunda-feira)", "terca as 11h" came back as 2026-08-02
    # (a Sunday) on every attempt. When the patient named a weekday, the date
    # is recomputed deterministically and the model's answer is overridden.
    corrected = enforce_weekday(message, result.date_iso)
    if corrected != result.date_iso:
        result.date_iso = corrected

    # Safety floor: medication/prescription guidance must always reach the
    # medical-advice refusal, never the generic out-of-scope reply.
    result.risk = enforce_medication_risk(message, result.risk)  # type: ignore[assignment]
    return result
