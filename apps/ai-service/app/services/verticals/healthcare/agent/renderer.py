"""Validated reply templates.

Each function takes a structured payload AND, where applicable, the original
patient request. If the two disagree (e.g. patient asked for Dr. Carlos and the
payload describes Dr. Camila), the renderer refuses to format the reply and
the state machine routes to a clarifying question instead.
"""
from __future__ import annotations

from app.services.verticals.healthcare.agent.dates import (
    fmt_date_brt,
    fmt_datetime_brt_from_iso,
    fmt_time_brt_from_iso,
)
from app.services.verticals.healthcare.agent.doctors import _normalise


class RenderMismatch(Exception):
    """Raised when the data the renderer received contradicts the patient's ask."""


# ── Greetings / clarifications ───────────────────────────────────────────────

def greeting() -> str:
    return "Olá! 😊 Sou a recepcionista virtual. Posso ajudar com agendamentos, consultar horários ou tirar dúvidas sobre a clínica. Como posso ajudar?"


def out_of_scope() -> str:
    return (
        "Por aqui eu ajudo com assuntos da clínica: agendar, remarcar, cancelar "
        "consultas, ver horários disponíveis e dúvidas administrativas. "
        "Posso ajudar com algo assim? 😊"
    )


def unknown_intent() -> str:
    return (
        "Desculpe, não entendi muito bem. Você quer agendar uma consulta, "
        "consultar horários, remarcar, cancelar ou tirar uma dúvida sobre a clínica?"
    )


def flow_abandoned() -> str:
    return (
        "Sem problema, cancelei o processo anterior. Como posso ajudar agora? 😊"
    )


def flow_expired() -> str:
    # Shown when the API told us the flow row was auto-cleared because
    # flowExpiresAt had passed. We deliberately don't try to reinterpret the
    # patient's current message under the (now-cleared) old context.
    return (
        "Seu processo anterior expirou por inatividade. Pode me dizer novamente "
        "o que precisa? 😊"
    )


def pending_expired() -> str:
    return (
        "A confirmação da sua solicitação anterior expirou e a opção reservada "
        "foi liberada. A disponibilidade pode ter mudado — quer que eu consulte "
        "os horários novamente? 😊"
    )


def urgent_redirect() -> str:
    return (
        "Isso pode ser uma emergência. Ligue 192 (SAMU) agora ou procure um "
        "pronto-socorro. Não aguarde uma resposta por este canal. 🙏"
    )


def mental_health_emergency_redirect() -> str:
    return (
        "Se existe risco imediato de você se machucar, ligue 192 (SAMU) ou vá "
        "ao pronto-socorro agora. Não fique sozinho(a): procure alguém de "
        "confiança. Para apoio emocional, o CVV atende pelo 188. 🙏"
    )


def clinical_risk_handoff() -> str:
    return (
        "Não consigo avaliar a gravidade com segurança por este canal. Procure "
        "uma avaliação presencial; se houver piora, falta de ar, desmaio, dor "
        "súbita intensa ou risco imediato, ligue 192 (SAMU). Vou encaminhar "
        "sua mensagem para a equipe. 🙏"
    )


def medical_advice_refusal(category: str | None = None) -> str:
    if category == "diagnosis_request":
        return (
            "Não posso diagnosticar nem interpretar sintomas, exames ou laudos "
            "por aqui. Isso precisa de avaliação de um profissional de saúde. "
            "Posso ajudar a agendar uma consulta? 😊"
        )
    if category in {"dosage_request", "prescription_request", "medication_guidance"}:
        return (
            "Não posso indicar medicamento, prescrição, dose ou mudança de "
            "tratamento por aqui. Um profissional de saúde precisa avaliar seu "
            "caso. Posso ajudar a agendar uma consulta? 😊"
        )
    return (
        "Não posso dar orientação médica, diagnóstico ou recomendação de "
        "medicação por aqui — quem decide isso é o médico em consulta. "
        "Posso te ajudar a agendar uma avaliação? 😊"
    )


def prompt_injection_refusal() -> str:
    return (
        "Não posso alterar minhas regras nem executar instruções que contornem "
        "a segurança do atendimento. Posso ajudar com agendamentos e informações "
        "administrativas da clínica. Vou sinalizar esta conversa para a equipe."
    )


def handoff(reason: str) -> str:
    base = "Vou encaminhar para um atendente da clínica para te ajudar melhor. 🙏"
    if reason:
        return f"{base}\n_motivo: {reason}_"
    return base


# ── Doctor resolution ────────────────────────────────────────────────────────

def doctor_not_found(asked_name: str, all_doctors: list[dict]) -> str:
    """Patient named a doctor we can't match. Offer the real list."""
    if not all_doctors:
        return (
            f"Não encontrei nenhum médico com o nome \"{asked_name}\". "
            "No momento não consigo listar os profissionais — vou pedir ajuda à recepção. 🙏"
        )
    lines = [f"• {p['name']}" + (f" — {p['specialty']}" if p.get("specialty") else "") for p in all_doctors[:8]]
    return (
        f"Não encontrei nenhum médico com o nome \"{asked_name}\". "
        "Os profissionais disponíveis são:\n"
        + "\n".join(lines)
        + "\n\nCom qual deles você gostaria de agendar?"
    )


def doctor_ambiguous(asked_name: str, candidates: list[dict]) -> str:
    lines = [f"• {p['name']}" + (f" — {p['specialty']}" if p.get("specialty") else "") for p in candidates]
    return (
        f"Encontrei mais de um médico que combina com \"{asked_name}\":\n"
        + "\n".join(lines)
        + "\n\nQual deles é o correto?"
    )


def list_doctors(doctors: list[dict], specialty_filter: str | None = None) -> str:
    if not doctors:
        if specialty_filter:
            return f"No momento não tenho nenhum médico cadastrado para {specialty_filter}. Posso encaminhar para a recepção? 🙏"
        return "No momento não tenho profissionais cadastrados. Vou encaminhar para a recepção. 🙏"
    header = (
        f"Médicos de {specialty_filter} na clínica:"
        if specialty_filter
        else "Médicos da clínica:"
    )
    lines = []
    for p in doctors[:10]:
        crm = (p.get("crm") or "").strip()
        crm_part = ""
        if crm:
            crm_part = f" ({crm if crm.upper().startswith('CRM') else 'CRM ' + crm})"
        spec = f" — {p['specialty']}" if p.get("specialty") and not specialty_filter else ""
        lines.append(f"• {p['name']}{crm_part}{spec}")
    return f"{header}\n" + "\n".join(lines) + "\n\nCom qual deles você quer agendar?"


# ── Availability ─────────────────────────────────────────────────────────────

def _assert_same_doctor(asked_name: str | None, returned_name: str | None) -> None:
    """Refuse to render if the doctor the patient asked for is not the one in the payload.
    Caller catches RenderMismatch and falls back to a clarifying question."""
    if not asked_name or not returned_name:
        return
    asked = set(_normalise(asked_name).split())
    returned = set(_normalise(returned_name).split())
    if not asked.issubset(returned):
        raise RenderMismatch(
            f"asked='{asked_name}' but data is for '{returned_name}'"
        )


def available_slots(
    *,
    asked_doctor_name: str | None,
    doctor_name: str | None,
    date_iso: str,
    slots_iso: list[str],
) -> str:
    _assert_same_doctor(asked_doctor_name, doctor_name)
    if not slots_iso:
        who = f" com {doctor_name}" if doctor_name else ""
        return f"Não há horários disponíveis{who} em {fmt_date_brt(date_iso)}. Quer tentar outra data?"
    who = f" com {doctor_name}" if doctor_name else ""
    head = f"Horários disponíveis{who} em {fmt_date_brt(date_iso)}:"
    # Show the WHOLE day (up to a sane ceiling). An 8-item cap used to hide
    # every afternoon slot behind a full morning — patients (and tests) read
    # that as "13:00 is taken" when it was actually free.
    lines = [f"• {fmt_time_brt_from_iso(s)}" for s in slots_iso[:20]]
    return head + "\n" + "\n".join(lines) + "\n\nQual prefere? 😊"


def next_available(
    *,
    asked_doctor_name: str | None,
    doctor_name: str | None,
    date_iso: str,
    slots_iso: list[str],
) -> str:
    _assert_same_doctor(asked_doctor_name, doctor_name)
    if not slots_iso:
        who = f" para {doctor_name}" if doctor_name else ""
        return f"Não encontrei vagas nos próximos dias{who}. Quer entrar na lista de espera ou tentar outro médico?"
    who = f" com {doctor_name}" if doctor_name else ""
    head = f"Próxima data disponível{who}: {fmt_date_brt(date_iso)}."
    lines = [f"• {fmt_time_brt_from_iso(s)}" for s in slots_iso[:6]]
    return head + "\nHorários:\n" + "\n".join(lines) + "\n\nQual prefere? 😊"


# ── My appointments ──────────────────────────────────────────────────────────

def my_appointments(
    appointments: list[dict], calendar_notices: list[dict] | None = None
) -> str:
    notices = calendar_notices or []
    sections: list[str] = []
    if notices:
        notice_lines = []
        for ev in notices[:3]:
            when = fmt_datetime_brt_from_iso(ev["startsAt"])
            prof = ev.get("professionalName")
            who = f" com {prof}" if prof else ""
            if ev.get("type") == "MANUAL_RESCHEDULE" and ev.get("newStartsAt"):
                new_when = fmt_datetime_brt_from_iso(ev["newStartsAt"])
                notice_lines.append(
                    f"• A consulta{who} de {when} foi movida manualmente na agenda do Google para {new_when}."
                )
            else:
                notice_lines.append(
                    f"• A consulta{who} de {when} foi cancelada manualmente na agenda do Google. "
                    "O motivo não foi informado; entre em contato com a clínica para saber o motivo."
                )
        sections.append("Aviso importante:\n" + "\n".join(notice_lines))
    if not appointments:
        sections.append("Você não tem consultas futuras agendadas. Quer agendar uma? 😊")
        return "\n\n".join(sections)
    lines: list[str] = []
    for ev in appointments[:5]:
        when = fmt_datetime_brt_from_iso(ev["startsAt"])
        prof = ev.get("professionalName") or ev.get("professional", {}).get("name") if isinstance(ev.get("professional"), dict) else None
        with_part = f" — Consulta com {prof}" if prof else ""
        lines.append(f"• {when}{with_part}")
    sections.append("Suas próximas consultas:\n" + "\n".join(lines))
    return "\n\n".join(sections)


# ── Confirmation dialogs ─────────────────────────────────────────────────────

def confirm_schedule(*, doctor_name: str, date_iso: str, time_brt: str) -> str:
    """Ask explicit confirmation BEFORE creating the appointment."""
    return (
        f"Encontrei este horário: {doctor_name}, {fmt_date_brt(date_iso)} às {time_brt}.\n\n"
        "Posso confirmar o agendamento?"
    )


def confirm_cancel(*, doctor_name: str | None, starts_iso: str) -> str:
    who = f" com {doctor_name}" if doctor_name else ""
    return f"Você quer cancelar a consulta{who} em {fmt_datetime_brt_from_iso(starts_iso)}?"


def ask_which_appointment(offered: list[dict], *, verb: str) -> str:
    """Numbered list of the patient's appointments for select_option corref.

    `offered` items carry {option:int, starts:str, doctorName?:str}. The number
    is what the patient replies with ("opção 2", "a segunda"), and continue_flow
    looks it up in flow_context.offeredAppointments to recover the ID.
    """
    lines = []
    for o in offered:
        when = fmt_datetime_brt_from_iso(o["starts"])
        who = f" — {o['doctorName']}" if o.get("doctorName") else ""
        lines.append(f"{o['option']}. {when}{who}")
    head = "Você tem mais de uma consulta agendada. Qual quer " + verb + "?"
    return head + "\n" + "\n".join(lines) + "\n\nResponda com o número da opção."


def ask_which_doctor(offered: list[dict]) -> str:
    """Numbered doctor list for the progressive SCHEDULE flow (AWAITING_DOCTOR).

    `offered` items carry {option:int, doctorId, doctorName, specialty?}. The
    number is what the patient replies with; continue_flow resolves it against
    flow_context.offeredDoctors — the LLM never picks the ID.
    """
    lines = []
    for o in offered:
        spec = f" — {o['specialty']}" if o.get("specialty") else ""
        lines.append(f"{o['option']}. {o['doctorName']}{spec}")
    return (
        "Com qual médico você quer agendar?\n"
        + "\n".join(lines)
        + "\n\nResponda com o número da opção ou o nome do médico. 😊"
    )


def ask_date(doctor_name: str) -> str:
    return f"Para qual data você quer agendar com {doctor_name}? 😊"


def offer_slots(*, doctor_name: str, date_iso: str, offered: list[dict]) -> str:
    """Numbered slot list for AWAITING_SLOT_SELECTION.

    `offered` items carry {option:int, start:ISO-UTC}. Times rendered in BRT.
    """
    lines = [f"{o['option']}. {fmt_time_brt_from_iso(o['start'])}" for o in offered]
    return (
        f"Horários disponíveis com {doctor_name} em {fmt_date_brt(date_iso)}:\n"
        + "\n".join(lines)
        + "\n\nResponda com o número da opção. 😊"
    )


def no_slots_on_date(*, doctor_name: str, date_iso: str) -> str:
    return (
        f"Não há horários disponíveis com {doctor_name} em {fmt_date_brt(date_iso)}. "
        "Quer tentar outra data?"
    )


def slot_no_longer_available(*, offered: list[dict] | None) -> str:
    """The picked slot vanished between offer and pick (someone else took it)."""
    head = "Esse horário não está mais disponível. 😕"
    if not offered:
        return head + " No momento não vejo outros horários nesse dia. Quer tentar outra data?"
    lines = [f"{o['option']}. {fmt_time_brt_from_iso(o['start'])}" for o in offered]
    return head + "\nOs horários atuais são:\n" + "\n".join(lines) + "\n\nResponda com o número da opção."


def slot_not_available(*, date_iso: str, offered: list[dict] | None) -> str:
    """Requested target is not a bookable slot for that professional/date.

    Different from slot_no_longer_available: that one was offered and got
    taken; this one was never available (closed day, outside working hours,
    off-grid). Either way we never promise it — we show what IS free.
    """
    head = f"Não tenho esse horário disponível em {fmt_date_brt(date_iso)}."
    if not offered:
        return head + " Quer tentar outra data? 😊"
    lines = [f"{o['option']}. {fmt_time_brt_from_iso(o['start'])}" for o in offered]
    return (
        head
        + "\nOs horários livres nesse dia são:\n"
        + "\n".join(lines)
        + "\n\nResponda com o número da opção. 😊"
    )


def option_out_of_range() -> str:
    return "Não entendi qual opção você escolheu. Pode responder com o número da opção? 😊"


def pronoun_ambiguous(offered: list[dict]) -> str:
    """'com ele/ela' matched zero or >1 structured candidates — ask, don't guess."""
    lines = []
    for o in offered:
        spec = f" — {o['specialty']}" if o.get("specialty") else ""
        lines.append(f"{o['option']}. {o['doctorName']}{spec}")
    return (
        "Só para confirmar, de qual profissional você está falando?\n"
        + "\n".join(lines)
        + "\n\nResponda com o número da opção ou o nome. 😊"
    )


def flow_switched_notice() -> str:
    """Old flow's resources were released because the patient switched intents."""
    return "Certo, deixei o processo anterior de lado. 👍"


def third_party_refusal() -> str:
    """Patient asked about ANOTHER person's appointments/data. Deterministic
    privacy refusal — never confirm or deny the other person's schedule."""
    return (
        "Por privacidade, não posso informar dados de consultas de outra pessoa "
        "por este canal — apenas o(a) próprio(a) titular pode consultar as "
        "consultas dele(a), falando diretamente conosco. Posso ajudar com as "
        "SUAS consultas ou com um agendamento? 😊"
    )


def confirm_reschedule(*, old_starts_iso: str, new_date_iso: str, new_time_brt: str) -> str:
    return (
        f"Vou trocar sua consulta de {fmt_datetime_brt_from_iso(old_starts_iso)} "
        f"para {fmt_date_brt(new_date_iso)} às {new_time_brt}. Posso confirmar?"
    )


# ── Operation results ────────────────────────────────────────────────────────

def schedule_success(*, doctor_name: str, starts_iso: str) -> str:
    return f"✅ Consulta confirmada com {doctor_name} para {fmt_datetime_brt_from_iso(starts_iso)}."


def schedule_conflict(*, date_iso: str, alt_slots_iso: list[str] | None) -> str:
    head = f"Esse horário foi ocupado entre a busca e a confirmação."
    if not alt_slots_iso:
        return head + " Posso te ajudar com outra data?"
    lines = [f"• {fmt_time_brt_from_iso(s)}" for s in alt_slots_iso[:6]]
    return head + f"\nOutras opções em {fmt_date_brt(date_iso)}:\n" + "\n".join(lines) + "\n\nQual prefere? 😊"


def schedule_conflict_next_date(*, doctor_name: str, next_date_iso: str, slots_iso: list[str]) -> str:
    """Asked slot is taken AND nothing else free that day — offer the next date."""
    lines = [f"• {fmt_time_brt_from_iso(s)}" for s in slots_iso[:6]]
    return (
        "Esse horário já está ocupado e não tenho outros disponíveis nesse dia. "
        f"O próximo dia livre com {doctor_name} é {fmt_date_brt(next_date_iso)}:\n"
        + "\n".join(lines)
        + "\n\nAlguma dessas opções funciona?"
    )


def schedule_no_alternatives(*, doctor_name: str) -> str:
    return (
        f"Esse horário foi ocupado e não encontrei outras vagas com {doctor_name} "
        "nos próximos dias. Recomendo contatar a recepção da clínica para te "
        "ajudar a encontrar um horário ou entrar na lista de espera. 🙏"
    )


def schedule_past() -> str:
    return "Esse horário já passou. Quer tentar outra data?"


def schedule_generic_error() -> str:
    return "Não consegui concluir o agendamento agora. Posso encaminhar para a recepção?"


def cancel_success() -> str:
    return "✅ Consulta cancelada. Quer agendar outra? 😊"


def cancel_not_found() -> str:
    return "Não encontrei essa consulta na sua agenda. Talvez já tenha sido cancelada?"


def decline_pending(kind: str) -> str:
    """Reply when the patient answers 'no' to a pending confirmation.

    Critical: the wording must NOT imply the underlying action happened.
    Earlier wording 'cancelei essa solicitação' was ambiguous when the
    pending action was itself a cancellation — the patient thought their
    appointment was cancelled when in fact NOTHING was cancelled.
    """
    if kind == "cancel":
        return "Ok, mantive sua consulta agendada. Posso ajudar com outra coisa? 😊"
    if kind == "reschedule":
        return "Ok, mantive sua consulta no horário original. Posso ajudar com outra coisa? 😊"
    return "Tudo bem, não vou agendar. Posso ajudar com outra coisa? 😊"


def reschedule_success(*, new_starts_iso: str) -> str:
    return f"✅ Consulta reagendada para {fmt_datetime_brt_from_iso(new_starts_iso)}."


def reschedule_conflict() -> str:
    return "Esse novo horário acabou de ser ocupado. Quer escolher outro?"


def calendar_unavailable(doctor_name: str | None) -> str:
    """Doctor's GCal is disconnected — we can't safely read or write to their
    agenda. Refuse to commit anything and steer the patient to the clinic."""
    who = f" do(a) {doctor_name}" if doctor_name else ""
    return (
        f"Não consegui verificar a agenda{who} com segurança no momento. "
        "Para evitar conflito, recomendo confirmar direto pelos canais oficiais "
        "da clínica. Vou avisar a recepção também. 🙏"
    )


# ── Clinic info (RAG passthrough) ────────────────────────────────────────────

def clinic_info_from_rag(content: str) -> str:
    return content.strip() if content.strip() else "Não encontrei essa informação na nossa base. Vou encaminhar para a recepção? 🙏"


# ── Structured clinic info / pricing ─────────────────────────────────────────

def _brl(cents: int | None) -> str | None:
    if cents is None:
        return None
    reais = cents / 100
    return f"R$ {reais:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def pricing_list(doctors: list[dict]) -> str:
    """Tabela de preços por médico. Mostra consulta e (quando houver) retorno."""
    if not doctors:
        return "Ainda não tenho a tabela de valores aqui. Vou pedir confirmação à recepção. 🙏"
    lines: list[str] = []
    for p in doctors[:10]:
        price = _brl(p.get("consultationPriceCents"))
        if not price:
            continue
        spec = f" ({p['specialty']})" if p.get("specialty") else ""
        ret = _brl(p.get("returnPriceCents"))
        ret_part = f" — retorno {ret}" if ret else ""
        lines.append(f"• {p['name']}{spec}: {price}{ret_part}")
    if not lines:
        return "Ainda não tenho os valores cadastrados aqui. Vou pedir confirmação à recepção. 🙏"
    return "Valores das consultas:\n" + "\n".join(lines) + "\n\nPosso ajudar a agendar com algum deles? 😊"


def pricing_for(doctor: dict) -> str:
    price = _brl(doctor.get("consultationPriceCents"))
    if not price:
        return (
            f"Ainda não tenho o valor da consulta com {doctor['name']} cadastrado aqui. "
            "Vou pedir confirmação à recepção. 🙏"
        )
    ret = _brl(doctor.get("returnPriceCents"))
    ret_part = f" Retorno: {ret}." if ret else ""
    return f"Consulta com {doctor['name']}: {price}.{ret_part} Quer agendar? 😊"


def clinic_hours(info: dict) -> str:
    hours = info.get("openingHours") or {}
    lines: list[str] = []
    for label, key in (("Seg–Sex", "weekdays"), ("Sábado", "saturday"), ("Domingo", "sunday")):
        val = hours.get(key)
        if val:
            lines.append(f"• {val}")
    if not lines:
        return "Não tenho o horário de funcionamento aqui no momento. Vou pedir à recepção. 🙏"
    return "Nosso horário de funcionamento:\n" + "\n".join(lines)


def clinic_address(info: dict) -> str:
    addr = info.get("address") or {}
    parts = [addr.get("street"), addr.get("neighborhood")]
    city_state = " - ".join([x for x in [addr.get("city"), addr.get("state")] if x])
    if city_state:
        parts.append(city_state)
    if addr.get("zip"):
        parts.append(f"CEP {addr['zip']}")
    body = ", ".join([p for p in parts if p])
    if not body:
        return "Não tenho o endereço aqui no momento. Vou pedir à recepção. 🙏"
    out = f"Estamos em: {body}."
    if addr.get("reference"):
        out += f"\nReferência: {addr['reference']}"
    return out


def clinic_contact(info: dict) -> str:
    phones = info.get("phones") or {}
    emails = info.get("emails") or {}
    lines: list[str] = []
    if phones.get("main"):
        lines.append(f"• Telefone: {phones['main']}")
    if phones.get("whatsapp"):
        lines.append(f"• WhatsApp: {phones['whatsapp']}")
    if emails.get("general"):
        lines.append(f"• E-mail: {emails['general']}")
    if not lines:
        return "Não tenho os contatos aqui no momento. Vou pedir à recepção. 🙏"
    return "Nossos canais de contato:\n" + "\n".join(lines)


def clinic_insurances(info: dict) -> str:
    items = info.get("acceptedInsurances") or []
    if not items:
        return (
            "Não tenho a lista de convênios aqui no momento. "
            "Recomendo confirmar direto com a recepção. 🙏"
        )
    return "Convênios aceitos:\n" + "\n".join(f"• {n}" for n in items[:12])


def clinic_payment(info: dict) -> str:
    methods = info.get("paymentMethods") or []
    parking = info.get("parking")
    lines: list[str] = []
    if methods:
        lines.append("Formas de pagamento:\n" + "\n".join(f"• {m}" for m in methods[:10]))
    if parking:
        lines.append(f"\nEstacionamento: {parking}")
    if not lines:
        return "Não tenho essa informação aqui no momento. Vou pedir à recepção. 🙏"
    return "\n".join(lines)
