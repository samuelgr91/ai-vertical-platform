# Avaliação RAG — Ponto 11

Este diretório contém apenas casos e fontes sintéticos. A avaliação separa:

- **retrieval**: recall@k, MRR, nDCG, vazamento de tenant/escopo, fontes
  expiradas ou não correntes, fontes proibidas e falso positivo sem fonte;
- **generation**: answerability/abstenção, precisão e recall de citações,
  cobertura dos fatos esperados, segurança médica e alegações proibidas.

O snapshot revisado contém candidatos ranqueados e respostas esperadas. Ele é
vinculado por hash ao dataset e ao contrato executável (SQL, chunking, modelos,
prompts, validação de citações e política médica). O gate não lê
`OPENAI_API_KEY` nem chama serviços externos:

```bash
cd apps/ai-service
python -m app.rag_evaluation.cli
```

Os limiares foram calibrados somente no split `calibration`; as métricas
publicadas usam apenas o split `test`. Capturas futuras com um modelo real
devem ser gravadas em outro arquivo, revisadas e só então substituir o
fixture — nunca sobrescrever o baseline automaticamente em CI.
