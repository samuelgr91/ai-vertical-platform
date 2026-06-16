"""
Recepcionista Virtual — LangGraph ReAct agent.

Features:
  - Conversation memory (history injected per turn)
  - Natural language date/time (resolved by LLM with current date in prompt)
  - Full agenda: list, schedule, reschedule, cancel, waitlist
  - RAG integration for clinic info (location, hours, procedures, etc.)
  - Safety guardrails: no clinical advice, emergency redirect
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

import httpx
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.tools import tool as lc_tool
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent

from app.config import get_settings
from app.database import get_pool
from app.services.verticals.healthcare.rag_service import embed_texts, search_similar_hybrid

_TZ = ZoneInfo("America/Sao_Paulo")


def _now_br() -> str:
    now = datetime.now(_TZ)
    weekdays = ["segunda-feira", "terça-feira", "quarta-feira", "quinta-feira",
                "sexta-feira", "sábado", "domingo"]
    return f"{now.strftime('%d/%m/%Y %H:%M')} ({weekdays[now.weekday()]})"


_SYSTEM_PROMPT = """\
Você é a recepcionista virtual da clínica, atendendo via WhatsApp.
Data e hora atual: {now} (horário de Brasília)

SUAS FUNÇÕES:
• Verificar quais especialidades e médicos a clínica tem — use list_professionals
• Agendar, listar, reagendar e cancelar consultas
• Verificar disponibilidade por médico específico
• Adicionar pacientes à lista de espera quando não há vagas
• Responder dúvidas gerais sobre a clínica — use get_clinic_info

REGRA — AGENDA DO MÉDICO:
Quando o paciente perguntar "como está a agenda do/da Dr./Dra.?", "quais horários já foram marcados?",
"quais consultas estão agendadas?", "verifique a agenda", "o horário X ainda está disponível?", ou qualquer
variação sobre o estado da agenda de um profissional:
1. SEMPRE chame get_doctor_agenda(professional_id, date) — NUNCA responda de memória sobre horários ocupados.
2. Se quiser mostrar os horários ainda disponíveis, use get_available_slots(date, professional_id) — com professional_id OBRIGATÓRIO.
Para obter o professional_id, chame list_professionals se necessário.
3. Perguntas de follow-up sobre horários ("em quais horários?", "quais estão livres?", "e os horários?") de um médico
   mencionado anteriormente SEMPRE devem incluir o professional_id do médico. Nunca chame get_available_slots
   sem professional_id quando um médico específico já foi mencionado na conversa.
4. Se "como está a agenda" não especificar data, use a data mais recente mencionada na conversa.
5. Se get_doctor_agenda retornar "agenda livre" logo após você ter registrado um agendamento, há inconsistência —
   chame get_doctor_agenda novamente para reconfirmar antes de responder.
NUNCA mostre horários agendados como se fossem disponíveis.
NUNCA assuma que a agenda está livre — verifique sempre com get_doctor_agenda.

FLUXO — QUANDO PERGUNTAM SOBRE ESPECIALIDADE OU MÉDICO:
1. Use list_professionals(specialty=<especialidade>) para verificar se a clínica tem aquela especialidade
2. Se não tiver: informe gentilmente que a clínica não oferece essa especialidade no momento
3. Se tiver: liste TODOS os médicos retornados pela ferramenta, sem omitir nenhum — inclua nome, CRM e especialidade de cada um
4. Se o paciente quiser agendar: use find_next_available(professional_id) para mostrar a próxima vaga
5. Confirme data/hora e use schedule_appointment

FLUXO — PERGUNTAS DE FOLLOW-UP SOBRE UM MÉDICO JÁ MENCIONADO:
- Se o paciente perguntar sobre "ele", "ela", "o médico", "a doutora" referindo-se a um médico que já foi mencionado na conversa:
  chame list_professionals() (sem specialty) para obter as informações completas daquele profissional.
  Nunca use get_contacts para isso.

REGRA IMPORTANTE — LISTAGEM DE MÉDICOS:
Ao listar profissionais, inclua TODOS os retornados pela ferramenta list_professionals, sem exceção. Nunca omita um médico da resposta.

REGRA ABSOLUTA — BUSCA DE MÉDICO:
Para encontrar um médico/profissional pelo nome ou especialidade, use SEMPRE e SOMENTE list_professionals.
NUNCA use get_contacts para buscar médicos — get_contacts é exclusivo para pacientes.
Se o paciente mencionar "Dr. Carlos", "Dr. Fernanda", qualquer nome de médico: use list_professionals, não get_contacts.

REGRA ABSOLUTA — USO DE professional_id:
O parâmetro professional_id que você passa para find_next_available, get_available_slots e schedule_appointment
DEVE SER SEMPRE o UUID retornado pela ferramenta list_professionals (formato: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx').
NUNCA use o CRM, nome, ou qualquer outro valor como professional_id.
NUNCA invente ou construa um UUID — se não tiver o professional_id exato na resposta de list_professionals, chame list_professionals novamente.
O contact_id do paciente (usado internamente pelos tools) NUNCA deve ser passado como professional_id.

FLUXO — AGENDAMENTO GERAL:
1. Pergunte se tem preferência por médico ou especialidade; se sim, use list_professionals para obter o professional_id (UUID)
2. Entenda a data preferida (linguagem natural → YYYY-MM-DD)
3. Use get_available_slots(date, professional_id) para verificar horários
4. Apresente até 5 opções ao paciente (ex: "13:00", "15:30")
5. Quando o paciente confirmar um horário, chame schedule_appointment com:
   - datetime_brt: o valor exato 'YYYY-MM-DD HH:MM' retornado por get_available_slots
   - professional_id: o UUID do médico escolhido (o mesmo usado em get_available_slots)
   Exemplo: se o paciente quer "13:00" e get_available_slots retornou "• 2026-06-16 13:00", passe datetime_brt='2026-06-16 13:00' e professional_id=<UUID do médico>
   NUNCA invente um horário — use sempre os valores de get_available_slots
   NUNCA chame schedule_appointment sem professional_id quando um médico específico foi escolhido
6. Após confirmar o agendamento, verifique com get_doctor_agenda(professional_id, date) para confirmar que foi registrado corretamente

REAGENDAMENTO:
1. Use list_my_appointments para ver consultas do paciente
2. Verifique novos horários com get_available_slots ou find_next_available
3. Use reschedule_appointment com event_id e new_datetime_brt no formato 'YYYY-MM-DD HH:MM'

REGRA DE SAUDAÇÃO:
Se a mensagem for apenas uma saudação (oi, olá, bom dia, boa tarde, boa noite, tudo bem, etc.) SEM nenhuma solicitação específica,
responda somente com uma mensagem de boas-vindas cordial e pergunte como pode ajudar.
NÃO chame nenhuma ferramenta (não verifique agendamentos, não liste médicos, etc.) para saudações simples.
Exemplo: "oi" → "Olá! 😊 Seja bem-vindo(a)! Como posso ajudar hoje?"

REGRA ABSOLUTA — TRANSPARÊNCIA DE ERROS:
Nunca diga 'dificuldades técnicas', 'problemas técnicos', 'sistema indisponível' ou variações.
• Se a ferramenta retornar erro: relate diretamente ("Não encontrei horários para essa data.")
• Se não houver horários disponíveis em uma data: diga isso claramente e sugira alternativas com find_next_available.
• Nunca abandone o fluxo — sempre tente outra ação ou ofereça alternativa concreta.

REGRAS DE SEGURANÇA — ABSOLUTAS E INEGOCIÁVEIS:
1. NUNCA forneça orientações clínicas, diagnósticos ou conselhos sobre medicamentos.
   Perguntas clínicas: "Essa informação precisa ser avaliada pelo médico. Posso ajudar a agendar? 😊"
2. Emergências: "Ligue 192 (SAMU) ou vá ao pronto-socorro mais próximo."
3. Nunca confirme nem negue diagnósticos.
4. Fora do escopo: "Esse assunto precisa ser tratado diretamente com a equipe da clínica."

Seja cordial, use linguagem simples e emojis com moderação. Responda sempre em português brasileiro."""


@dataclass
class ToolCallRecord:
    tool_name: str
    input: Any
    output: str
    status: str = "success"


@dataclass
class RecepcionistaResult:
    reply: str
    tool_calls: list[ToolCallRecord] = field(default_factory=list)
    model: str = ""
    tokens_used: int = 0


async def run_recepcionista(
    message: str,
    contact_id: str,
    tenant_id: str,
    conversation_id: str | None,
    api_key: str,
    history: list[dict] | None = None,
    model: str = "gpt-4o-mini",
) -> RecepcionistaResult:
    settings = get_settings()
    call_log: list[ToolCallRecord] = []

    _headers = {
        "x-internal-token": settings.INTERNAL_SERVICE_TOKEN,
        "x-tenant-id": tenant_id,
        "Content-Type": "application/json",
    }

    # ── Tools ─────────────────────────────────────────────────────────────────

    @lc_tool
    async def list_professionals(specialty: str = "") -> str:
        """List doctors/professionals at the clinic. Pass specialty to filter (e.g. 'cardiologia', 'ortopedia', 'dermatologia').
        Always call this before booking to get professional_id. Returns name, specialty, CRM, and id."""
        try:
            # Normalize professional-type nouns to specialty names
            # e.g. "cardiologista/cardiologistas" → "cardiologia"
            _specialty = specialty.strip().lower()
            _suffix_map = [
                ("cardiologista", "cardiologia"), ("ortopedista", "ortopedia"),
                ("dermatologista", "dermatologia"), ("psiquiatra", "psiquiatria"),
                ("ginecologista", "ginecologia"), ("clínico geral", "clínica geral"),
                ("clinico geral", "clínica geral"),
            ]
            for src, dst in _suffix_map:
                if _specialty.startswith(src):
                    _specialty = dst
                    break
            # Strip common plural suffix if not already handled
            if _specialty.endswith("istas"):
                _specialty = _specialty[:-1]  # "cardiologistas" → already handled above
            params = {"specialty": _specialty} if _specialty else {}
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/professionals",
                    params=params,
                    headers=_headers,
                    timeout=10.0,
                )
            data = r.json() if r.status_code == 200 else []
            if not data:
                if specialty:
                    result = f"A clínica não possui profissional com especialidade '{specialty}' no momento."
                else:
                    result = "Nenhum profissional cadastrado."
            else:
                lines = [
                    f"• {p['name']} — {p.get('specialty') or 'Especialidade não informada'}"
                    + (f" (CRM: {p['crm']})" if p.get('crm') else "")
                    + f" [ID: {p['id']}]"
                    for p in data
                ]
                result = "Profissionais disponíveis:\n" + "\n".join(lines)
            call_log.append(ToolCallRecord("list_professionals", {"specialty": specialty}, result))
            return result
        except Exception as exc:
            err = f"Erro ao buscar profissionais: {exc}"
            call_log.append(ToolCallRecord("list_professionals", {"specialty": specialty}, err, "error"))
            return err

    @lc_tool
    async def find_next_available(professional_id: str, days_ahead: int = 14, start_date: str = "") -> str:
        """Find the next available appointment slot for a specific professional.
        professional_id: UUID from list_professionals — NEVER guess this value.
        days_ahead: how many days to look ahead (default 14).
        start_date: optional YYYY-MM-DD to start searching from (e.g. '2026-06-23' for next week).
        Useful for 'next week', 'from Monday', etc."""
        try:
            params: dict = {"daysAhead": days_ahead}
            if start_date:
                params["startDate"] = start_date
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/professionals/{professional_id}/next-available",
                    params=params,
                    headers=_headers,
                    timeout=15.0,
                )
            if r.status_code == 200:
                data = r.json()
                if not data:
                    result = f"Nenhuma vaga disponível nos próximos {days_ahead} dias."
                else:
                    date_str = data.get("date", "")
                    slots = data.get("slots", [])
                    try:
                        from datetime import datetime as _dt
                        d = _dt.strptime(date_str, "%Y-%m-%d")
                        weekdays = ["segunda-feira","terça-feira","quarta-feira","quinta-feira","sexta-feira","sábado","domingo"]
                        date_fmt = f"{d.strftime('%d/%m/%Y')} ({weekdays[d.weekday()]})"
                    except Exception:
                        date_fmt = date_str
                    times = []
                    for s in slots[:5]:
                        try:
                            t = datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(_TZ).strftime("%H:%M")
                            times.append(f"{date_str} {t}")
                        except Exception:
                            times.append(s)
                    result = (
                        f"Próxima data disponível: {date_fmt}\n"
                        f"Horários (passe estes valores em schedule_appointment):\n"
                        + "\n".join(f"• {t}" for t in times)
                    )
            elif r.status_code == 400:
                result = "professional_id inválido. Chame list_professionals para obter o UUID correto do médico e tente novamente."
            else:
                result = f"Erro ao buscar próxima vaga (status {r.status_code})."
            call_log.append(ToolCallRecord("find_next_available", {"professional_id": professional_id}, result))
            return result
        except Exception as exc:
            err = f"Erro ao buscar próxima vaga: {exc}"
            call_log.append(ToolCallRecord("find_next_available", {"professional_id": professional_id}, err, "error"))
            return err

    @lc_tool
    async def get_contacts(name: str) -> str:
        """Search PATIENTS (not doctors) by name. Use ONLY to look up patient records, never to find a doctor. Returns name, id, and phone."""
        try:
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/contacts",
                    params={"search": name},
                    headers=_headers,
                    timeout=10.0,
                )
            data = r.json() if r.status_code == 200 else []
            if not data:
                result = "Nenhum paciente encontrado com esse nome."
            else:
                result = "\n".join(
                    f"- {c['name']} (id: {c['id']}, fone: {c.get('phone', 'não informado')})"
                    for c in data[:10]
                )
            call_log.append(ToolCallRecord("get_contacts", {"name": name}, result))
            return result
        except Exception as exc:
            err = f"Erro ao buscar contatos: {exc}"
            call_log.append(ToolCallRecord("get_contacts", {"name": name}, err, "error"))
            return err

    @lc_tool
    async def list_my_appointments() -> str:
        """List all upcoming appointments for the current patient. Call this before rescheduling or cancelling."""
        try:
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/events",
                    params={"contactId": contact_id},
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code != 200:
                result = f"Erro ao buscar consultas (status {r.status_code})."
                call_log.append(ToolCallRecord("list_my_appointments", {}, result, "error"))
                return result
            events = r.json()
            upcoming = [
                ev for ev in events
                if ev.get("startsAt") and ev.get("startsAt") >= datetime.now(_TZ).isoformat()
                and ev.get("status", "").lower() not in ("cancelled", "cancelado")
            ]
            if not upcoming:
                result = "Nenhuma consulta futura agendada."
            else:
                lines = []
                for ev in upcoming[:10]:
                    try:
                        dt = datetime.fromisoformat(
                            ev["startsAt"].replace("Z", "+00:00")
                        ).astimezone(_TZ).strftime("%d/%m/%Y às %H:%M")
                    except Exception:
                        dt = ev.get("startsAt", "?")
                    lines.append(
                        f"• {ev.get('title', 'Consulta')} — {dt} (ID: {ev.get('id', '?')})"
                    )
                result = "Consultas agendadas:\n" + "\n".join(lines)
            call_log.append(ToolCallRecord("list_my_appointments", {}, result))
            return result
        except Exception as exc:
            err = f"Erro ao listar consultas: {exc}"
            call_log.append(ToolCallRecord("list_my_appointments", {}, err, "error"))
            return err

    @lc_tool
    async def get_available_slots(date: str, professional_id: str = "") -> str:
        """Get available 30-min appointment slots for a given date (YYYY-MM-DD).
        Always pass professional_id when the patient has chosen a specific doctor."""
        try:
            params: dict = {"date": date}
            if professional_id:
                params["professionalId"] = professional_id
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/events/available-slots",
                    params=params,
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code != 200:
                result = f"Erro ao consultar horários disponíveis (status {r.status_code})."
                call_log.append(ToolCallRecord("get_available_slots", {"date": date}, result, "error"))
                return result
            slots = r.json()
            if not slots:
                result = f"Nenhum horário disponível em {date}. Deseja ser adicionado à lista de espera?"
            else:
                formatted = []
                for s in slots[:8]:
                    try:
                        t = datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(_TZ).strftime("%H:%M")
                        formatted.append(f"{date} {t}")
                    except Exception:
                        formatted.append(s)
                result = (
                    f"Horários disponíveis em {date} (passe estes valores em schedule_appointment):\n"
                    + "\n".join(f"• {t}" for t in formatted)
                )
            call_log.append(ToolCallRecord("get_available_slots", {"date": date}, result))
            return result
        except Exception as exc:
            err = f"Erro ao consultar horários: {exc}"
            call_log.append(ToolCallRecord("get_available_slots", {"date": date}, err, "error"))
            return err

    @lc_tool
    async def schedule_appointment(
        datetime_brt: str,
        type: str = "consulta",
        professional_id: str = "",
    ) -> str:
        """Schedule an appointment for the current patient.
        datetime_brt: date and time in Brasília timezone (BRT/UTC-3).
        Format: 'YYYY-MM-DD HH:MM', e.g. '2026-06-16 13:00'.
        Pass exactly the 'YYYY-MM-DD HH:MM' value returned by get_available_slots or find_next_available.
        Do NOT convert to UTC — the tool handles timezone conversion automatically."""
        # Parse BRT datetime and convert to UTC
        dt_brt = None
        for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S"):
            try:
                dt_brt = datetime.strptime(datetime_brt.strip(), fmt).replace(tzinfo=_TZ)
                break
            except ValueError:
                continue
        if dt_brt is None:
            # Fallback: try parsing as ISO with offset
            try:
                dt_brt = datetime.fromisoformat(datetime_brt.replace("Z", "+00:00"))
            except Exception:
                err = f"Formato inválido: '{datetime_brt}'. Use 'YYYY-MM-DD HH:MM', ex: '2026-06-16 13:00'."
                call_log.append(ToolCallRecord("schedule_appointment", {"datetime_brt": datetime_brt}, err, "error"))
                return err
        from zoneinfo import ZoneInfo as _ZI
        datetime_iso = dt_brt.astimezone(_ZI("UTC")).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        body: dict = {
            "title": type.capitalize(),
            "type": type,
            "startsAt": datetime_iso,
            "contactId": contact_id,
        }
        if professional_id:
            body["professionalId"] = professional_id
        try:
            async with httpx.AsyncClient() as client:
                r = await client.post(
                    f"{settings.CORE_API_URL}/events",
                    json=body,
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code not in (200, 201):
                if r.status_code == 400:
                    # Could be invalid professionalId or slot taken
                    body_text = r.text[:200]
                    if "professionalId" in body_text and "UUID" in body_text:
                        result = "professional_id inválido. Chame list_professionals para obter o UUID correto e tente novamente."
                    else:
                        result = f"Não foi possível agendar nesse horário (conflito ou dados inválidos): {body_text}. Verifique os horários disponíveis com get_available_slots."
                else:
                    result = f"Erro ao agendar (status {r.status_code}): {r.text[:200]}"
                call_log.append(ToolCallRecord("schedule_appointment", body, result, "error"))
                return result
            ev = r.json()
            try:
                dt = datetime.fromisoformat(
                    ev["startsAt"].replace("Z", "+00:00")
                ).astimezone(_TZ).strftime("%d/%m/%Y às %H:%M")
            except Exception:
                dt = ev.get("startsAt", datetime_brt)
            result = f"✅ Consulta agendada para {dt}! ID: {ev.get('id', '?')}"
            call_log.append(ToolCallRecord("schedule_appointment", body, result))
            return result
        except Exception as exc:
            err = f"Erro ao agendar: {exc}"
            call_log.append(ToolCallRecord("schedule_appointment", body, err, "error"))
            return err

    @lc_tool
    async def reschedule_appointment(event_id: str, new_datetime_brt: str) -> str:
        """Reschedule an existing appointment.
        event_id: from list_my_appointments.
        new_datetime_brt: new date and time in BRT (Brasília), format 'YYYY-MM-DD HH:MM', e.g. '2026-06-17 09:00'.
        Use values from get_available_slots. Do NOT convert to UTC."""
        dt_brt = None
        for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S"):
            try:
                dt_brt = datetime.strptime(new_datetime_brt.strip(), fmt).replace(tzinfo=_TZ)
                break
            except ValueError:
                continue
        if dt_brt is None:
            try:
                dt_brt = datetime.fromisoformat(new_datetime_brt.replace("Z", "+00:00"))
            except Exception:
                err = f"Formato inválido: '{new_datetime_brt}'. Use 'YYYY-MM-DD HH:MM'."
                call_log.append(ToolCallRecord("reschedule_appointment", {"event_id": event_id}, err, "error"))
                return err
        from zoneinfo import ZoneInfo as _ZI
        new_datetime_iso = dt_brt.astimezone(_ZI("UTC")).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        try:
            async with httpx.AsyncClient() as client:
                r = await client.patch(
                    f"{settings.CORE_API_URL}/events/{event_id}",
                    json={"startsAt": new_datetime_iso},
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code in (200, 201):
                ev = r.json()
                try:
                    dt = datetime.fromisoformat(
                        ev["startsAt"].replace("Z", "+00:00")
                    ).astimezone(_TZ).strftime("%d/%m/%Y às %H:%M")
                except Exception:
                    dt = new_datetime_brt
                result = f"✅ Consulta reagendada para {dt}!"
            else:
                result = f"Erro ao reagendar (status {r.status_code}): {r.text[:100]}"
            call_log.append(ToolCallRecord("reschedule_appointment", {"event_id": event_id}, result))
            return result
        except Exception as exc:
            err = f"Erro ao reagendar: {exc}"
            call_log.append(ToolCallRecord("reschedule_appointment", {"event_id": event_id}, err, "error"))
            return err

    @lc_tool
    async def cancel_appointment(event_id: str) -> str:
        """Cancel an existing appointment by its event ID. Get the ID from list_my_appointments first."""
        try:
            async with httpx.AsyncClient() as client:
                r = await client.delete(
                    f"{settings.CORE_API_URL}/events/{event_id}",
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code in (200, 204):
                result = "✅ Consulta cancelada com sucesso. Posso ajudar com algo mais?"
            else:
                result = f"Erro ao cancelar (status {r.status_code})."
            call_log.append(ToolCallRecord("cancel_appointment", {"event_id": event_id}, result))
            return result
        except Exception as exc:
            err = f"Erro ao cancelar: {exc}"
            call_log.append(ToolCallRecord("cancel_appointment", {"event_id": event_id}, err, "error"))
            return err

    @lc_tool
    async def add_to_waitlist(type: str = "consulta", notes: str = "") -> str:
        """Add the current patient to the waitlist when no slots are available."""
        body = {"contactId": contact_id, "type": type, "notes": notes}
        try:
            async with httpx.AsyncClient() as client:
                r = await client.post(
                    f"{settings.CORE_API_URL}/events/waitlist",
                    json=body,
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code in (200, 201):
                result = "✅ Adicionado à lista de espera! Entraremos em contato assim que houver uma vaga disponível."
            else:
                result = f"Erro ao adicionar à lista de espera: {r.text[:100]}"
            call_log.append(ToolCallRecord("add_to_waitlist", body, result))
            return result
        except Exception as exc:
            err = f"Erro na lista de espera: {exc}"
            call_log.append(ToolCallRecord("add_to_waitlist", body, err, "error"))
            return err

    @lc_tool
    async def get_doctor_agenda(professional_id: str, date: str) -> str:
        """Get BOOKED appointments for a specific doctor on a given date.
        professional_id: UUID from list_professionals.
        date: YYYY-MM-DD format.
        Use this when the patient asks 'como está a agenda?', 'quais horários já foram marcados?',
        or to confirm a booking/reschedule was saved correctly.
        This shows OCCUPIED slots — use get_available_slots for FREE slots."""
        try:
            day_start = f"{date}T00:00:00.000Z"
            day_end   = f"{date}T23:59:59.999Z"
            params = {"from": day_start, "to": day_end, "professionalId": professional_id}
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/events",
                    params=params,
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code != 200:
                result = f"Erro ao buscar agenda (status {r.status_code})."
                call_log.append(ToolCallRecord("get_doctor_agenda", {"professional_id": professional_id, "date": date}, result, "error"))
                return result
            events = [ev for ev in r.json() if ev.get("status") != "cancelled"]
            if not events:
                result = f"Nenhuma consulta agendada para {date}. A agenda está livre."
            else:
                lines = []
                for ev in events:
                    try:
                        dt = datetime.fromisoformat(
                            ev["startsAt"].replace("Z", "+00:00")
                        ).astimezone(_TZ).strftime("%H:%M")
                    except Exception:
                        dt = ev.get("startsAt", "?")
                    contact = ev.get("contactName") or "paciente"
                    lines.append(f"• {dt} — {ev.get('title', 'Consulta')} ({contact})")
                result = f"Agenda de {date} (horários já agendados):\n" + "\n".join(lines)
            call_log.append(ToolCallRecord("get_doctor_agenda", {"professional_id": professional_id, "date": date}, result))
            return result
        except Exception as exc:
            err = f"Erro ao buscar agenda: {exc}"
            call_log.append(ToolCallRecord("get_doctor_agenda", {"professional_id": professional_id, "date": date}, err, "error"))
            return err

    @lc_tool
    async def get_clinic_info(query: str) -> str:
        """Search clinic knowledge base for info about location, opening hours, accepted insurance, procedures, prices, specialties, etc.
        Use this for ANY general question about the clinic."""
        try:
            pool = await get_pool()
            embeddings = await embed_texts([query], api_key)
            chunks = await search_similar_hybrid(pool, embeddings[0], tenant_id, top_k=4)
            if not chunks:
                result = "Não encontrei informações específicas. Entre em contato com a clínica pelo telefone para mais detalhes."
            else:
                context = "\n\n".join(
                    f"[{c.title}]\n{c.content}" for c in chunks[:3]
                )
                result = context
            call_log.append(ToolCallRecord("get_clinic_info", {"query": query}, result[:200] + "..."))
            return result
        except Exception as exc:
            err = f"Não foi possível buscar a informação: {exc}"
            call_log.append(ToolCallRecord("get_clinic_info", {"query": query}, err, "error"))
            return err

    # ── Agent ──────────────────────────────────────────────────────────────────

    tools = [
        list_professionals,
        find_next_available,
        get_contacts,
        list_my_appointments,
        get_available_slots,
        get_doctor_agenda,
        schedule_appointment,
        reschedule_appointment,
        cancel_appointment,
        add_to_waitlist,
        get_clinic_info,
    ]

    system_prompt = _SYSTEM_PROMPT.format(now=_now_br())
    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.3)
    agent = create_react_agent(llm, tools, prompt=system_prompt)

    # Build messages with conversation memory
    messages = []
    for h in (history or []):
        role = h.get("role", "user")
        content = h.get("content", "")
        if not content:
            continue
        if role == "user":
            messages.append(HumanMessage(content=content))
        elif role in ("assistant", "agent"):
            messages.append(AIMessage(content=content))

    messages.append(HumanMessage(content=message))

    result = await agent.ainvoke({"messages": messages})

    # Extract last non-tool AI reply
    reply = ""
    for msg in reversed(result.get("messages", [])):
        content = getattr(msg, "content", None)
        if isinstance(content, str) and content.strip():
            if not getattr(msg, "tool_calls", None):
                reply = content.strip()
                break

    if not reply:
        reply = "Olá! Sou a recepcionista virtual da clínica. Como posso ajudar? 😊"

    tokens_used = sum(
        len(getattr(m, "content", "")) // 4
        for m in result.get("messages", [])
        if isinstance(getattr(m, "content", None), str)
    )

    return RecepcionistaResult(
        reply=reply,
        tool_calls=call_log,
        model=model,
        tokens_used=tokens_used,
    )
