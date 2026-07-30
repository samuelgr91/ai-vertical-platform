# Checklist de prontidão

## Repositório

- [ ] clone limpo instala com lockfile congelado;
- [ ] Prisma valida, gera e aplica migrations em banco vazio;
- [ ] segundo `migrate deploy` é no-op e `migrate status` fica limpo;
- [ ] API, worker, AI e web compilam separadamente;
- [ ] Jest, pytest e integração real estão verdes;
- [ ] frontend usa API real (`VITE_USE_MOCKS=false`);
- [ ] nenhum `.env`, dump, áudio, transcrição, token ou bundle está versionado;
- [ ] `git diff --check` está limpo.

## Runtime

- [ ] API, worker e AI Service são processos independentes;
- [ ] liveness/readiness/metrics estão ligados ao orquestrador;
- [ ] SIGTERM foi ensaiado com job ativo;
- [ ] PostgreSQL tem backup criptografado e restauração ensaiada;
- [ ] Redis indisponível falha fechado no ingresso/lock;
- [ ] Alertmanager ou equivalente recebe os alertas;
- [ ] logs JSON são centralizados com acesso e retenção definidos;
- [ ] limites de CPU/memória, autoscaling e timeouts foram medidos;
- [ ] domínio/TLS/CORS e proxy confiável foram configurados.

## Segurança e dados

- [ ] segredos estão no secret manager e foram rotacionados no staging;
- [ ] tokens Meta/Google/OpenAI têm menor privilégio;
- [ ] política de retenção clínica e LGPD foi aprovada;
- [ ] termos, consentimento e canal de atendimento humano foram aprovados;
- [ ] pentest e revisão de dependências foram executados;
- [ ] runbooks têm responsáveis e escalonamento.

## Qualidade

- [ ] dataset de avaliação representa o tráfego aprovado;
- [ ] limiares e respostas médicas foram revisados pelo responsável clínico;
- [ ] E2E real passou no mesmo commit a ser promovido;
- [ ] carga, recuperação e restauração atingiram SLO/RPO/RTO definidos;
- [ ] dashboards não exibem dados fictícios.

O código pode ficar verde e ainda não estar “100% em produção”: itens de
infraestrutura, contrato legal, credenciais, SLO e validação clínica dependem
do ambiente e dos responsáveis. O relatório final deve separar **prontidão do
repositório** de **aprovação do ambiente de produção**.

## Resultado da auditoria local — 30/07/2026

O repositório passou instalação congelada, auditoria de dependências, Prisma,
builds separados, Jest 369/369, pytest 207/207, integração PostgreSQL/Redis
86/86, pgvector 1/1, E2E 45/45 e smoke de carga sem falhas. A interface foi
inspecionada com a API real em desktop e viewport móvel; Operações, Agenda,
Inbox e Relatórios exibiram estados reais, sem métricas de sucesso fabricadas.

Isso aprova o artefato de software do Ponto 14, mas não preenche
automaticamente os itens ambientais acima. Antes de tráfego de produção ainda
é obrigatório:

- ensaiar `SIGTERM`/drain no orquestrador Linux com job ativo;
- configurar e testar backup criptografado e restauração com RPO/RTO acordados;
- centralizar logs e conectar os alertas provisionados a um canal de plantão;
- definir limites, autoscaling, TLS, proxy e CORS do domínio definitivo;
- executar pentest, rotação de segredos e revisão de permissões;
- obter aprovação jurídica/LGPD e revisão clínica do dataset e das respostas.

O YAML do GitHub Actions foi validado sintaticamente e os mesmos comandos
passaram localmente. A execução do workflow no GitHub só pode ser confirmada
depois de publicar a branch, ação que exige autorização do proprietário.
