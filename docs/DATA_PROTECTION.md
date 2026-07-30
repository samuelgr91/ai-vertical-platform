# Proteção, retenção, backup e restauração

Este documento define o contrato técnico mínimo. Prazos legais finais,
responsável pelo tratamento, DPO, base legal e região de dados precisam ser
aprovados pela organização antes da produção.

## Classificação

| Classe                 | Exemplos                                    | Regra                                                |
| ---------------------- | ------------------------------------------- | ---------------------------------------------------- |
| Segredo                | JWT, Meta, OpenAI, Redis/DB password, OAuth | secret store; nunca Git/log/browser                  |
| Clínico/pessoal        | mensagem, documento, telefone, consulta     | PostgreSQL/storage autorizado e acesso tenant-scoped |
| Operacional sanitizado | códigos, IDs técnicos, tempos               | `AgentObservabilityEvent`, retenção configurada      |
| Métrica agregada       | contadores/latência sem IDs                 | Prometheus                                           |

Logs e timeline não podem copiar conteúdo clínico. O frontend usa a API real
por padrão e não recebe credenciais de serviço.

## Retenção

- timeline operacional: `OBSERVABILITY_EVENT_RETENTION_DAYS` (30 por padrão);
- jobs concluídos/falhos: variáveis `AGENT_*_RETENTION_HOURS`;
- Prometheus local: 15 dias;
- mensagens, eventos, documentos e auditoria de negócio: política
  organizacional ainda obrigatória; não apagar sem requisito aprovado.

Excluir um tenant usa cascades do schema, mas storage externo e backups exigem
procedimento próprio. Não trate cascade como política LGPD completa.

## Backup PostgreSQL

Exemplo para um operador autorizado (não coloque senha na linha de comando):

```bash
pg_dump --format=custom --no-owner --file=backup.dump "$DATABASE_URL"
pg_restore --list backup.dump
```

Requisitos:

- criptografia em trânsito e repouso;
- storage de backup separado, acesso mínimo e auditoria;
- retenção/rotação definidas;
- checksum e teste periódico de restauração;
- backup antes de migration destrutiva;
- nunca commitar dumps.

Uploads locais/R2/Cloudinary precisam de backup/versionamento compatível com o
provedor. Redis não é fonte de verdade e não substitui backup PostgreSQL.

## Teste de restauração

1. Crie banco isolado vazio.
2. Restaure o dump com credenciais temporárias.
3. Execute `prisma migrate status`.
4. Inicie API/worker apontando apenas para o ambiente isolado.
5. Verifique integridade, contagens e isolamento de tenant.
6. Rode smoke tests sem provedores externos.
7. Destrua o ambiente conforme a política aprovada.

RPO/RTO não são alegados pelo código: precisam ser medidos no ambiente de
deploy. Uma produção não está aprovada sem restauração ensaiada e documentada.

## Resposta a incidente

Revogue o segredo no emissor, rotacione nos processos afetados, reinicie de
forma controlada, preserve evidência sanitizada e avalie notificação legal.
Não copie payloads/pacientes para tickets comuns.
