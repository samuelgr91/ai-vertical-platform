"""Cross-node constants for the healthcare receptionist agent.

Single source of truth for TTLs so future callers don't drift.
"""
from __future__ import annotations


# How long a cancel/reschedule confirmation stays valid before the persisted
# pending action is treated as expired. Schedule reservations use the
# reservedUntil the /events/reserve endpoint returns — that TTL lives in the
# NestJS EventsService (RESERVATION_TTL_MS) and is not duplicated here.
CONFIRMATION_TTL_SECONDS = 5 * 60

# How long an incomplete conversational flow (SCHEDULE/CANCEL/RESCHEDULE
# still collecting information) stays valid. After this, the agent treats
# the flow as abandoned: flow/step/context are cleared server-side on the
# next read and the patient gets an "seu processo anterior expirou" reply
# instead of a silent misinterpretation of their next message. Kept
# deliberately longer than the pending-action TTL — a patient who takes
# 15 minutes to answer "para qual dia?" is still on-topic, but a patient
# who took 15 minutes to answer "sim/não" is not.
FLOW_TTL_SECONDS = 30 * 60
