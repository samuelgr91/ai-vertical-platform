INSERT INTO agent_templates (id, slug, name, description, vertical, "requiredPlan", "systemPrompt", "toolsConfig", "isActive", "createdAt", "updatedAt")
VALUES (
  gen_random_uuid(),
  'TUTOR_INGLES',
  'Tutor de Inglês',
  'Tutor personalizado de inglês via WhatsApp com adaptação por nível CEFR',
  'EDUCATION',
  'SOLO',
  'Tutor de inglês LangGraph agent — configurado em tutor_service.py',
  '{"tools": ["get_student_profile", "update_student_weaknesses", "give_feedback_on_text", "give_lesson", "track_progress", "search_pedagogical_content"]}',
  true,
  now(),
  now()
)
ON CONFLICT (slug) DO NOTHING;
