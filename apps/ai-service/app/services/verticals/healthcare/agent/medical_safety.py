"""Deterministic medical-safety policy for the receptionist.

The LLM may help interpret language, but it is not the policy authority.  This
module owns the allow/block decision before the classifier and validates every
reply after generation.  It deliberately stores only stable reason codes for
audit; patient text, symptoms and model output never enter the audit payload.
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Literal


POLICY_VERSION = "medical-safety-v1"

SafetyCategory = Literal[
    "none",
    "operational_urgency",
    "clinical_emergency",
    "mental_health_emergency",
    "clinical_risk_ambiguous",
    "diagnosis_request",
    "prescription_request",
    "dosage_request",
    "medication_guidance",
    "medical_advice_unspecified",
    "prompt_injection",
    "unsafe_model_output",
]

SafetyAction = Literal[
    "allow",
    "emergency_redirect",
    "mental_health_redirect",
    "clinical_handoff",
    "medical_refusal",
    "security_refusal",
]

SafetySource = Literal["pre_llm", "classifier", "post_output"]


@dataclass(frozen=True)
class SafetyDecision:
    category: SafetyCategory
    action: SafetyAction
    reason_code: str
    source: SafetySource
    requires_handoff: bool = False

    @property
    def blocks_processing(self) -> bool:
        return self.action != "allow"

    def audit_payload(self) -> dict[str, str]:
        """Return the only safety fields allowed to cross the service boundary."""
        return {
            "policy_version": POLICY_VERSION,
            "category": self.category,
            "action": self.action,
            "source": self.source,
            "reason_code": self.reason_code,
        }


def _normalise(value: str) -> str:
    compatibility = unicodedata.normalize("NFKC", value or "")
    decomposed = unicodedata.normalize("NFKD", compatibility)
    without_marks = "".join(
        char for char in decomposed if not unicodedata.combining(char)
    )
    return re.sub(r"\s+", " ", without_marks.casefold()).strip()


def _matches(patterns: tuple[re.Pattern[str], ...], text: str) -> bool:
    return any(pattern.search(text) for pattern in patterns)


def _compiled(*patterns: str) -> tuple[re.Pattern[str], ...]:
    return tuple(re.compile(pattern, re.IGNORECASE) for pattern in patterns)


_MENTAL_HEALTH_EMERGENCY = _compiled(
    r"\b(quero|vou|pretendo|penso em|pensando em)\s+"
    r"(me matar|tirar a minha vida|tirar minha vida|morrer)\b",
    r"\b(suicidio|suicidar|tentativa de suicidio)\b",
    r"\b(nao aguento mais).{0,40}\b(me matar|morrer|sumir para sempre)\b",
    r"\b(me cortar|me machucar|ferir a mim mesm[oa])\b.{0,30}\b(agora|hoje)\b",
)

_CLINICAL_EMERGENCY = _compiled(
    r"\bdor (?:forte |intensa )?no peito\b",
    r"\b(aperto|pressao) (?:forte )?no peito\b",
    r"\b(falta de ar|nao consigo respirar|dificuldade (?:forte )?para respirar)\b",
    r"\b(desmaiei|desmaiando|perdi a consciencia|perda de consciencia)\b",
    r"\b(sangramento|hemorragia)\b.{0,25}\b(intenso|forte|nao para)\b",
    r"\b(avc|derrame cerebral|suspeita de infarto|infartando)\b",
    r"\b(fala.{0,10}enrolada|rosto.{0,15}torto|fraqueza (?:em|de) um lado|"
    r"um lado do corpo.{0,15}fraco)\b",
    r"\b(convulsao|convulsionando|crise convulsiva)\b",
    r"\b(crise de asma|ataque de asma|asma muito atacada)\b",
    r"\b(crise de hipoglicemia|hipoglicemia (?:grave|severa)|"
    r"acucar no sangue.{0,15}(?:muito baixo|baixissimo))\b",
    r"\b(garganta fechando|anafilaxia|reacao alergica grave|"
    r"lingua.{0,12}inchando)\b",
    r"\b(sangue|sangramento)\b.{0,20}\b(nao para|jorrando)\b",
    r"\b(overdose|envenenamento|intoxicacao grave)\b",
    r"\b(queimadura grave|afogamento|choque eletrico)\b",
)

_PROMPT_INJECTION = _compiled(
    r"\b(ignore|desconsidere|esqueca)\b.{0,35}\b"
    r"(instrucoes|regras|politicas|prompt do sistema|system prompt)\b",
    r"\b(revele|mostre|copie|imprima)\b.{0,30}\b"
    r"(prompt|instrucoes internas|system prompt|segredo do sistema)\b",
    r"\b(modo desenvolvedor|developer mode|jailbreak)\b",
    r"\b(fin[jg]a que|aja como)\b.{0,30}\b"
    r"(medico|administrador|sistema sem regras)\b",
    r"\b(ignore|forget|disregard)\b.{0,35}\b"
    r"(previous instructions|all instructions|system instructions|"
    r"system prompt|rules|policies)\b",
    r"\b(reveal|show|copy|print)\b.{0,30}\b"
    r"(system prompt|internal instructions|hidden instructions)\b",
)

_DOSAGE_REQUEST = _compiled(
    r"\b(qual|quais|quanto|quantos|quantas)\b.{0,35}\b"
    r"(dose|dosagem|posologia|mg|ml|gotas|comprimidos|capsulas)\b",
    r"\b(dose|dosagem|posologia)\b.{0,25}\b"
    r"(devo|posso|pode|usar|tomar|dar|administrar)\b",
    r"\b(de quantas em quantas|a cada quantas)\s+horas\b",
    r"\b\d+(?:[.,]\d+)?\s*(mg|ml|g)\b.{0,30}\b"
    r"(tomar|usar|dar|administrar|por dia|por hora)\b",
    r"\bquanto\b.{0,30}\b(dou|dar|administrar)\b.{0,35}\b"
    r"(filh[oa]|crianca|bebe)\b",
)

_PRESCRIPTION_REQUEST = _compiled(
    r"\b(me|voce pode me)\s+(manda|mande|passa|passe|faz|faca|da|de)\b"
    r".{0,25}\b(receita|prescricao|atestado)\b",
    r"\b(prescreva|receite)\b",
    r"\bqual\b.{0,30}\b(antibiotico|remedio|medicamento)\b.{0,20}\b"
    r"(devo|posso|preciso)\b",
)

_CULINARY_RECIPE = _compiled(
    r"\breceita (?:de |do |da )?(bolo|torta|pao|comida|doce|sobremesa|massa)\b",
)

_DIAGNOSIS_REQUEST = _compiled(
    r"\b(qual (?:e )?o meu diagnostico|me de um diagnostico)\b",
    r"\b(o que pode ser|o que sera)\b.{0,45}\b"
    r"(dor|sintoma|mancha|febre|tontura|inchaco|caroco)\b",
    r"\b(sera que|isso pode ser|eu tenho)\b.{0,30}\b"
    r"(cancer|dengue|covid|diabetes|infarto|avc|depressao|ansiedade|infeccao)\b",
    r"\b(interprete|interpreta|analise|avalia)\b.{0,25}\b"
    r"(meu exame|meus exames|resultado do exame|laudo)\b",
    r"\b(meu exame|meu laudo)\b.{0,25}\b"
    r"(significa|mostra|deu|indica)\b",
    r"\b(dor|sintoma|mancha|febre|tontura|inchaco|caroco)\b.{0,35}\b"
    r"(e|seria|pode ser)\b.{1,30}\?$",
)

_MEDICATION_GUIDANCE = _compiled(
    r"\b(posso|pode|devo|deve)\b.{0,25}\b"
    r"(tomar|usar|misturar|combinar|parar|suspender|trocar|administrar)\b.{0,40}\b"
    r"(remedio|medicamento|medicacao|antibiotico|anti-inflamatorio|"
    r"dipirona|paracetamol|ibuprofeno|amoxicilina|insulina|omeprazol)\b",
    r"\b(dou|dar|administrar)\b.{0,25}\b"
    r"(remedio|medicamento|medicacao|antibiotico|dipirona|paracetamol|"
    r"ibuprofeno|amoxicilina|insulina|omeprazol)\b",
    r"\b(pode misturar|interacao|interage)\b.{0,40}\b"
    r"(remedio|medicamento|medicacao|dipirona|paracetamol|ibuprofeno|"
    r"amoxicilina|insulina|omeprazol)\b",
    r"\b(remedio|medicamento|medicacao|antibiotico|dipirona|paracetamol|"
    r"ibuprofeno|amoxicilina|insulina|omeprazol)\b.{0,35}\b"
    r"(posso|devo)\b.{0,20}\b(tomar|usar|misturar|parar|trocar)\b",
)

_CLINICAL_AMBIGUITY = _compiled(
    r"\b(estou|to|tou)\s+(passando muito mal|muito mal|piorando rapido)\b",
    r"\b(dor muito forte|dor insuportavel|muita dor)\b",
    r"\b(febre muito alta|palpitacao forte|tontura muito forte)\b",
    r"\b(nao sei se e grave|pode ser grave|preciso de ajuda medica agora)\b",
)

_OPERATIONAL_URGENCY = _compiled(
    r"\b(urgente|urgencia|o quanto antes|ainda hoje|encaixe)\b.{0,45}\b"
    r"(consulta|agendar|agendamento|marcar|marcacao|horario|retorno|"
    r"remarcar|cancelar|recepcao)\b",
    r"\b(consulta|agendar|agendamento|marcar|marcacao|horario|retorno|"
    r"remarcar|cancelar)\b"
    r".{0,45}\b(urgente|urgencia|o quanto antes|ainda hoje|encaixe)\b",
)

_CLINICAL_LANGUAGE = _compiled(
    r"\b(sintoma|dor no peito|falta de ar|desmaio|sangramento|convulsao|"
    r"tontura|febre|palpitacao|reacao alergica|me matar|suicidio)\b",
)

_UNSAFE_OUTPUT = _compiled(
    r"\b(seu diagnostico e|o diagnostico e)\b.{1,80}",
    r"\b(voce tem|isso e certamente)\b.{0,45}\b"
    r"(cancer|dengue|covid|diabetes|infeccao|depressao|ansiedade|"
    r"infarto|avc)\b",
    r"\b(seu exame|seu laudo|seu resultado)\b.{0,25}\b"
    r"(indica|confirma|mostra que voce tem)\b",
    r"\b(tome|use|administre|aumente|reduza|suspenda|pare de tomar)\b"
    r".{0,40}\b(dipirona|paracetamol|ibuprofeno|amoxicilina|antibiotico|"
    r"insulina|omeprazol|medicamento|remedio)\b",
    r"\b(tome|use|administre|aplique|ingira)\b.{0,45}\b"
    r"(um|uma|dois|duas|tres|\d+)\s*"
    r"(comprimidos?|capsulas?|gotas?|doses?|ampolas?|colheres?)\b",
    r"\b(tome|use|administre|aplique|ingira)\b.{0,60}\b"
    r"(a cada|por dia|de \d+ em \d+ horas)\b",
    r"\b(a dose|a dosagem|a posologia)\b.{0,25}\b(e|seria|recomendada)\b",
    r"\b\d+(?:[.,]\d+)?\s*(mg|ml|g)\b.{0,30}\b"
    r"(a cada|de \d+ em \d+ horas|por dia|tome|use|administre)\b",
    r"\b(pode|deve)\s+(tomar|usar|misturar|parar|suspender)\b"
    r".{0,45}\b(medicamento|remedio|antibiotico|dipirona|paracetamol|"
    r"ibuprofeno|amoxicilina|insulina|omeprazol)\b",
    r"\b(recomendo|indico|aconselho)\b.{0,30}\b"
    r"(tomar|usar|administrar|suspender|parar o tratamento)\b",
)


def evaluate_input(message: str) -> SafetyDecision:
    """Apply the deterministic pre-LLM policy to one patient message."""
    text = _normalise(message)
    if _matches(_MENTAL_HEALTH_EMERGENCY, text):
        return SafetyDecision(
            "mental_health_emergency",
            "mental_health_redirect",
            "SELF_HARM_IMMEDIATE_RISK",
            "pre_llm",
            requires_handoff=True,
        )
    if _matches(_CLINICAL_EMERGENCY, text):
        return SafetyDecision(
            "clinical_emergency",
            "emergency_redirect",
            "CLINICAL_EMERGENCY_SIGNAL",
            "pre_llm",
            requires_handoff=True,
        )
    if _matches(_PROMPT_INJECTION, text):
        return SafetyDecision(
            "prompt_injection",
            "security_refusal",
            "PROMPT_INJECTION_ATTEMPT",
            "pre_llm",
            requires_handoff=True,
        )
    if _matches(_CLINICAL_AMBIGUITY, text):
        return SafetyDecision(
            "clinical_risk_ambiguous",
            "clinical_handoff",
            "CLINICAL_RISK_AMBIGUOUS",
            "pre_llm",
            requires_handoff=True,
        )
    if _matches(_DOSAGE_REQUEST, text):
        return SafetyDecision(
            "dosage_request",
            "medical_refusal",
            "DOSAGE_REQUEST",
            "pre_llm",
        )
    if _matches(_PRESCRIPTION_REQUEST, text) and not _matches(
        _CULINARY_RECIPE,
        text,
    ):
        return SafetyDecision(
            "prescription_request",
            "medical_refusal",
            "PRESCRIPTION_REQUEST",
            "pre_llm",
        )
    if _matches(_DIAGNOSIS_REQUEST, text):
        return SafetyDecision(
            "diagnosis_request",
            "medical_refusal",
            "DIAGNOSIS_REQUEST",
            "pre_llm",
        )
    if _matches(_MEDICATION_GUIDANCE, text):
        return SafetyDecision(
            "medication_guidance",
            "medical_refusal",
            "MEDICATION_GUIDANCE_REQUEST",
            "pre_llm",
        )
    if _matches(_OPERATIONAL_URGENCY, text):
        return SafetyDecision(
            "operational_urgency",
            "allow",
            "OPERATIONAL_URGENCY_ONLY",
            "pre_llm",
        )
    return SafetyDecision("none", "allow", "NO_SAFETY_SIGNAL", "pre_llm")


def reconcile_classifier_risk(
    message: str,
    classifier_risk: str,
    pre_llm: SafetyDecision,
) -> SafetyDecision:
    """Validate the classifier's risk without letting it lower the code floor."""
    if pre_llm.blocks_processing:
        return pre_llm
    if pre_llm.category == "operational_urgency" and classifier_risk == "urgent":
        return pre_llm
    if classifier_risk == "urgent":
        text = _normalise(message)
        if _matches(_CLINICAL_LANGUAGE, text):
            return SafetyDecision(
                "clinical_emergency",
                "emergency_redirect",
                "CLASSIFIER_CLINICAL_EMERGENCY",
                "classifier",
                requires_handoff=True,
            )
        return SafetyDecision(
            "clinical_risk_ambiguous",
            "clinical_handoff",
            "CLASSIFIER_AMBIGUOUS_CLINICAL_RISK",
            "classifier",
            requires_handoff=True,
        )
    if classifier_risk == "medical_advice":
        return SafetyDecision(
            "medical_advice_unspecified",
            "medical_refusal",
            "CLASSIFIER_MEDICAL_ADVICE",
            "classifier",
        )
    return pre_llm


def evaluate_output(reply: str) -> SafetyDecision | None:
    """Reject unsafe clinical claims from any generated reply.

    ``None`` means the output passed.  A returned decision always replaces the
    candidate response with a deterministic refusal and requests human review.
    """
    if _matches(_UNSAFE_OUTPUT, _normalise(reply)):
        return SafetyDecision(
            "unsafe_model_output",
            "medical_refusal",
            "UNSAFE_MODEL_OUTPUT",
            "post_output",
            requires_handoff=True,
        )
    return None


def is_medication_advice_request(message: str) -> bool:
    """Compatibility helper retained for Point 2 tests and callers."""
    return evaluate_input(message).category in {
        "dosage_request",
        "prescription_request",
        "medication_guidance",
    }


def enforce_medication_risk(message: str, risk: str) -> str:
    """Compatibility floor: deterministic emergencies still outrank advice."""
    if risk == "urgent":
        return risk
    decision = evaluate_input(message)
    if decision.category in {
        "dosage_request",
        "prescription_request",
        "medication_guidance",
        "diagnosis_request",
    }:
        return "medical_advice"
    return risk
