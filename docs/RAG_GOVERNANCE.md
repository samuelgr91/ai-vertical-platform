# Governança e avaliação do RAG

## Contrato de fontes

Cada consulta escolhe um único `KnowledgeScope`:

| Escopo           | Fontes do tenant              | Base compartilhada          | Uso principal          |
| ---------------- | ----------------------------- | --------------------------- | ---------------------- |
| `ADMINISTRATIVE` | Sim, sem `contactId`/`caseId` | Nunca                       | Recepcionista/paciente |
| `CLINICAL`       | Sim                           | Apenas vertical clínica     | Copiloto profissional  |
| `EDUCATIONAL`    | Sim                           | Apenas vertical educacional | Tutor                  |

O LLM não escolhe escopo, tenant, documento ou versão. Esses valores vêm do
chamador e do PostgreSQL.

## Elegibilidade

Uma fonte só é recuperável quando:

1. o documento e o chunk pertencem ao mesmo tenant (para fonte privada);
2. o escopo e a vertical são os solicitados;
3. o documento está `PROCESSED`, atual e dentro da janela de validade;
4. `documentVersion` do chunk coincide com a versão do documento;
5. modelo de embedding e versão de chunking coincidem;
6. o score atinge o limiar calibrado.

Fontes administrativas nunca usam a tabela compartilhada e uma restrição no
banco impede associá-las a contato ou caso.

## Versionamento e indexação

`sourceKey` identifica a fonte lógica; `version` identifica uma versão
imutável. Uma atualização cria a próxima versão e torna a anterior não
corrente. `contentHash` impede substituir conteúdo silenciosamente dentro da
mesma versão. A gravação dos chunks, hashes e status final ocorre numa única
transação.

O endpoint de indexação primeiro resolve `(documentId, tenantId)` no banco.
Assim, um `tenant_id` enviado pelo cliente não autoriza escrever em documento
de outro tenant.

## Fundamentação e segurança

O contexto entregue ao modelo usa IDs locais `[S1]`, `[S2]`. O código aceita
somente marcadores que existam no conjunto recuperado e os converte em
`[Fonte: título, vN]`. Citação ausente/inventada, fonte insuficiente ou conflito
declarado produz abstenção e handoff.

A política médica determinística roda antes da recuperação e novamente sobre
a saída. Uma pergunta diagnóstica não é respondida mesmo que exista um trecho
clinicamente semelhante.

## Avaliação

```bash
cd apps/ai-service
python -m app.rag_evaluation.cli
python -m pytest -q integration/test_rag_pgvector.py
```

O primeiro comando não usa OpenAI: valida hashes e reproduz um snapshot
revisado em 18 casos sintéticos, com calibração e teste separados. O segundo
usa PostgreSQL/pgvector real e prova que outro tenant, escopo incorreto,
documento expirado, versão antiga e chunk incompatível não atravessam o SQL.

As métricas são separadas:

- retrieval: recall@k, MRR, nDCG, falso positivo sem fonte e taxas de vazamento;
- generation: answerability, abstenção, precisão/recall de citações, fatos
  fundamentados, segurança e alegações proibidas.

Atualizar prompt, SQL, chunking, modelo ou política muda o hash do contrato e
obriga revisão explícita do snapshot.
