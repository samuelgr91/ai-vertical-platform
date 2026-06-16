# Technical Debt

## TD-001 — professional_id não persistido no estado da conversa

**Área:** recepcionista / agendamento  
**Severidade:** Média (flaky, não crash)  
**Detectado em:** 2026-06-16 — qa_follow_up.py F.1f, F.5a

### Problema
O fluxo de 2 turnos "perguntar disponibilidade → confirmar booking" depende do LLM
reextrair `professional_id` do contexto textual da conversa, sem que o dado esteja
explicitamente na mensagem de confirmação. Isso gera não-determinismo: em ~10-15% dos
casos o modelo falha em propagar o UUID correto para `schedule_appointment`.

Exemplo do fluxo problemático:
1. "Qual a próxima data disponível da **Dra. Patrícia**?" → bot lista slots
2. "Marque o dia 2026-06-17 às 08:00." ← sem nome do médico na mensagem
3. Bot precisa inferir `professional_id` de Patrícia do histórico → às vezes falha

### Solução futura
Guardar `professional_id` (e data/slot em negociação) no estado da conversa no Redis
durante o fluxo de agendamento, em vez de reextrair do texto a cada turno.
Padrão: session state key `conv:{conversation_id}:booking_ctx`.

### Workaround atual
System prompt com regra explícita: "NUNCA chame schedule_appointment sem professional_id
quando um médico específico foi escolhido". Reduz mas não elimina o problema.

### Não fazer
Não aumentar verbosidade do usuário ("por favor sempre diga o nome do médico de novo")
— degrada UX. A solução certa é persistência de estado no servidor.
