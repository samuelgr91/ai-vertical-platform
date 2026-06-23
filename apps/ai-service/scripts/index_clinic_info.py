#!/usr/bin/env python3
"""
index_clinic_info.py — Indexa o documento de informações da Clínica São Lucas
no RAG tenant-específico (tabela document_chunks).

Uso:
  cd apps/ai-service
  python scripts/index_clinic_info.py

Pré-requisitos:
  • DATABASE_URL e OPENAI_API_KEY configurados em .env
  • Tenant 'demo-healthcare' já criado via seed
"""

import asyncio
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))
sys.stdout.reconfigure(encoding="utf-8")

import asyncpg
from pgvector.asyncpg import register_vector, Vector
from urllib.parse import urlparse, urlencode, parse_qs, urlunparse

from app.config import get_settings
from app.services.rag_service import chunk_text, embed_texts


CLINIC_INFO_TEXT = """
# Clínica São Lucas — Informações Narrativas (FAQ e procedimentos)

ATENÇÃO: Dados estruturados (endereço, telefones, e-mails, horários de
funcionamento, lista de convênios aceitos, formas de pagamento, valores de
consulta por médico) NÃO ficam neste documento. Eles vivem em
`Tenant.metadata.clinicInfo` e `Professional.metadata.consultationPriceCents`,
e são respondidos por intents estruturados específicos no agente. Este texto
contém apenas conteúdo narrativo: políticas, procedimentos clínicos,
preparos, FAQ administrativo que não se encaixa em campo estruturado.

## Sobre a Clínica
A Clínica São Lucas é uma clínica médica multiespecialista localizada em São Paulo, SP.
Atendemos pacientes de todas as idades, com foco em prevenção, diagnóstico e acompanhamento clínico de qualidade.

## Especialidades — descrição clínica (sem horários/preços)

### Clínica Geral — Dr. Carlos Mendes
Atende adultos e idosos. Foco em prevenção, check-up e acompanhamento de doenças crônicas (hipertensão, diabetes, dislipidemia).

### Cardiologia — Dra. Fernanda Oliveira
Especialização em ecocardiografia e prevenção cardiovascular. Indicada para: hipertensão, arritmias, insuficiência cardíaca, pós-infarto, dislipidemia, check-up cardíaco.

### Ortopedia — Dr. Rafael Souza
Especializado em joelho, ombro e coluna. Indicado para: dores articulares, lesões esportivas, fraturas, tendinites, artrose, pós-operatório.

### Dermatologia — Dra. Camila Ramos
Foco em dermatoscopia, acne, envelhecimento cutâneo, dermatite e doenças autoimunes da pele. Indicada para: acne, manchas, queda de cabelo, unhas, psoríase, dermatite atópica, check-up de pintas.

### Ginecologia e Obstetrícia — Dra. Patrícia Nunes
Pré-natal de baixo e alto risco, saúde da mulher, anticoncepção, menopausa, exame de Papanicolau, ultrassom obstétrico.

### Psiquiatria — Dr. André Costa
Experiência em depressão, ansiedade, TDAH, transtorno bipolar, síndrome do pânico e insônia. A consulta de psiquiatria é sigilosa e realizada em ambiente acolhedor.

## Perguntas Frequentes (FAQ) — apenas narrativas

**P: Como faço para agendar uma consulta?**
R: Você pode agendar diretamente comigo aqui no WhatsApp. Diga a especialidade ou o médico desejado e sua preferência de data/horário, que eu busco vagas e confirmo o agendamento.

**P: Preciso levar documentos no dia da consulta?**
R: Sim. Traga documento de identidade com foto (RG ou CNH), cartão do convênio (se for pelo plano), exames anteriores relacionados ao motivo da consulta e a lista de medicamentos que você usa. Em consulta de retorno, traga também o receituário e as solicitações de exames da consulta anterior.

**P: Com quanto tempo de antecedência devo chegar?**
R: Recomendamos chegar 15 minutos antes do horário agendado para cadastro ou atualização dos dados. Pacientes de primeira vez devem chegar 20 minutos antes.

**P: Posso remarcar ou cancelar minha consulta?**
R: Sim. Pedimos que remarque ou cancele com pelo menos 24 horas de antecedência. Você pode pedir aqui mesmo no chat. Isso nos permite oferecer o horário para outro paciente.

**P: Vocês fazem exames laboratoriais?**
R: Não realizamos coleta de exames na clínica. Temos parceria com o Laboratório São Paulo (a 200m da clínica), onde pacientes com pedido da nossa clínica têm 15% de desconto.

**P: Atendem emergências?**
R: Não somos um pronto-atendimento. Em caso de emergência, procure a UPA ou pronto-socorro mais próximo. Para urgências dentro do horário comercial, entre em contato e tentaremos encaixar o mais rápido possível.

**P: Qual a política de atraso?**
R: Toleramos até 15 minutos de atraso. Após esse período, o horário pode ser perdido e o paciente é realocado para a próxima disponibilidade do dia ou remarcado.

**P: Vocês emitem atestado médico?**
R: Sim, atestados médicos são emitidos pelo médico ao final da consulta quando clinicamente justificado.

**P: Fazem teleconsulta (consulta online)?**
R: Sim, oferecemos teleconsulta pelo Dr. Carlos Mendes (Clínica Geral) e Dr. André Costa (Psiquiatria), mediante agendamento prévio.

**P: Há algum preparo especial para as consultas?**
R: Depende da especialidade:
- Cardiologia: não tome cafeína nas 24h anteriores se for fazer ECG; evite atividade física intensa antes do exame.
- Ginecologia (Papanicolau): não tenha relações sexuais por 24h antes, não use duchas ou cremes vaginais.
- Dermatologia (consulta de pele/manchas): não use maquiagem ou cremes no dia.
- Clínica Geral / check-up: informe-se sobre jejum caso sejam solicitados exames de sangue.
- Psiquiatria: não é necessário preparo especial.

## Procedimentos e exames realizados na clínica
- Eletrocardiograma (ECG) — disponível todos os dias.
- Aferição de pressão arterial.
- Glicemia capilar (teste de ponta de dedo).
- Curativo e procedimentos ambulatoriais simples.
- Infiltração articular (Ortopedia).
- Dermatoscopia digital.
- Pequenas cirurgias dermatológicas (remoção de nevos, cistos).
- Colposcopia (Ginecologia).
- Papanicolau.

## Como chegar (descrição narrativa — endereço completo é estruturado)
Estamos próximos à estação Ana Rosa do metrô (linha azul). Várias linhas de ônibus passam em frente. Para quem vem de carro, há estacionamento conveniado no prédio com validação na recepção.

## Contatos de emergência e parceiros
- Emergência médica: SAMU 192 | Bombeiros 193.
- Laboratório parceiro: Lab São Paulo — 15% de desconto com pedido da clínica.
- Farmácia parceira: Farmácia Popular São Lucas — cupom de 10% com receita emitida pelos nossos médicos.
"""


def clean_url(url: str) -> str:
    p = urlparse(url)
    params = {k: v[0] for k, v in parse_qs(p.query).items() if k != "schema"}
    return urlunparse(p._replace(query=urlencode(params)))


async def main() -> None:
    settings = get_settings()

    if not settings.OPENAI_API_KEY:
        print("✗  OPENAI_API_KEY não configurado")
        sys.exit(1)
    if not settings.DATABASE_URL:
        print("✗  DATABASE_URL não configurado")
        sys.exit(1)

    print("🔌 Conectando ao banco...")
    pool = await asyncpg.create_pool(
        clean_url(settings.DATABASE_URL),
        min_size=2, max_size=5,
        init=lambda conn: register_vector(conn),
    )
    print("✓  Conectado")

    try:
        async with pool.acquire() as conn:
            # Find tenant
            tenant = await conn.fetchrow(
                "SELECT id FROM tenants WHERE slug = 'demo-healthcare'"
            )
            if not tenant:
                print("✗  Tenant 'demo-healthcare' não encontrado. Rode o seed primeiro.")
                return
            tenant_id = str(tenant["id"])
            print(f"✓  Tenant: {tenant_id}")

            # Upsert document record
            doc_title = "Informações da Clínica São Lucas — FAQ e Especialidades"
            existing_doc = await conn.fetchrow(
                'SELECT id FROM documents WHERE "tenantId" = $1 AND title = $2',
                tenant_id, doc_title,
            )
            if existing_doc:
                doc_id = str(existing_doc["id"])
                await conn.execute(
                    'UPDATE documents SET "updatedAt" = now() WHERE id = $1', doc_id
                )
                print(f"✓  Documento existente: {doc_id}")
            else:
                doc_id = str(uuid.uuid4())
                await conn.execute(
                    """
                    INSERT INTO documents (id, "tenantId", title, "documentType", status, "storageUrl", metadata, "createdAt", "updatedAt")
                    VALUES ($1::uuid, $2::uuid, $3, 'txt', 'PROCESSED'::"DocumentStatus", '', '{"source":"seed"}', now(), now())
                    """,
                    doc_id, tenant_id, doc_title,
                )
                print(f"✓  Documento criado: {doc_id}")

            # Delete existing chunks for this doc
            deleted = await conn.execute(
                'DELETE FROM document_chunks WHERE "documentId" = $1', doc_id
            )
            print(f"✓  Chunks antigos removidos: {deleted}")

        # Chunk the clinic info text
        chunks = chunk_text(CLINIC_INFO_TEXT, chunk_tokens=400, overlap=60)
        print(f"✓  {len(chunks)} chunks gerados")

        # Embed
        print(f"⏳ Gerando embeddings ({len(chunks)} chunks)...")
        embeddings = await embed_texts(chunks, settings.OPENAI_API_KEY)
        print(f"✓  {len(embeddings)} embeddings gerados")

        # Store chunks
        async with pool.acquire() as conn:
            for idx, (chunk, embedding) in enumerate(zip(chunks, embeddings)):
                await conn.execute(
                    """
                    INSERT INTO document_chunks
                      (id, "tenantId", "documentId", "chunkIndex", content, embedding, "createdAt", "updatedAt")
                    VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, $4, $5::vector, now(), now())
                    """,
                    tenant_id, doc_id, idx, chunk, Vector(embedding),
                )
            print(f"✓  {len(chunks)} chunks armazenados no banco")

        print(f"""
✅ Indexação concluída!
   Documento: "{doc_title}"
   Tenant: demo-healthcare ({tenant_id})
   Chunks: {len(chunks)}

   RAG agora responde APENAS conteúdo narrativo:
   - "Preciso levar documentos?"
   - "Tem preparo especial para Papanicolau?"
   - "Vocês emitem atestado?"
   - "Como funciona a teleconsulta?"
   - "Vocês fazem exames laboratoriais?"

   Dúvidas com dado enumerável (preço, endereço, horário, convênios, formas de
   pagamento, telefone) NÃO passam mais pelo RAG — são respondidas direto pelos
   intents estruturados (pricing_query, clinic_address, clinic_hours,
   clinic_insurances, clinic_payment, clinic_contact).
""")

    finally:
        await pool.close()


if __name__ == "__main__":
    asyncio.run(main())
