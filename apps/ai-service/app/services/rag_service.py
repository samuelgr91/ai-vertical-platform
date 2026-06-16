# TODO: shim — remove once all imports updated to verticals/healthcare/rag_service
# Current importers: app/routers/rag.py, app/services/agent_service.py,
#                    scripts/index_clinic_info.py, scripts/index_shared_docs.py,
#                    scripts/index_single_doc.py
from app.services.verticals.healthcare.rag_service import *  # noqa: F401, F403
