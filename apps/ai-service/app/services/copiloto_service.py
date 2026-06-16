# TODO: shim — remove once all imports updated to verticals/healthcare/copiloto_service
# Current importers: app/routers/copiloto.py, test_clinical_quality.py
from app.services.verticals.healthcare.copiloto_service import *  # noqa: F401, F403
