// ============================================================================
// /api/quiz-submit.js
// ============================================================================
// Serverless function que recebe a submissão do Quiz QI Financeiro e registra
// o lead no ActiveCampaign (lista 1014, com tags e custom fields).
//
// IMPORTANTE: esta função roda no SERVIDOR da Vercel, não no navegador.
// A API Key do ActiveCampaign nunca é exposta ao cliente.
//
// Variáveis de ambiente necessárias (configurar em Vercel > Settings > Env Vars):
//   AC_API_URL  - URL base da API, ex: https://varosresearch.api-us1.com
//   AC_API_KEY  - API Key da sua conta do ActiveCampaign
// ============================================================================

// IDs criados via MCP (fixos para esta integração)
const LIST_ID = 1014;

const TAG_IDS = {
  // Master tag (aplicada em todo lead que conclui)
  concluido: 8105,

  // Tiers de QI
  'Iniciante': 8092,
  'Intermediário': 8093,
  'Avançado': 8094,
  'Expert': 8095,

  // Faixas de renda
  'Até R$3 mil': 8096,
  'De R$3 a R$6 mil': 8097,
  'De R$6 a R$10 mil': 8098,
  'Acima de R$10 mil': 8099,

  // Situação profissional
  'CLT': 8100,
  'Autônomo ou freelancer': 8101,
  'Empresário': 8102,
  'Desempregado ou em transição': 8103,
  'Estudante': 8104,

  // Já trabalha no mercado financeiro?
  'Sim, sou consultor ou assessor de investimentos': 8106,
  'Sim, trabalho em banco, corretora ou gestora': 8107,
  'Não, mas pretendo migrar pro setor': 8108,
  'Não, só invisto meu próprio dinheiro': 8109,

  // Interesse em virar consultor (plantio de sementinha)
  'Sim, quero entender como funciona': 8110,
  'Talvez, preciso saber mais': 8111,
  'Não, estou aqui só pelo teste': 8112,
};

const FIELD_IDS = {
  QI_SCORE: 287,
  QI_TIER: 288,
  QI_NUMERO: 289,
  QUIZ_DATA: 290,
  QUIZ_UTM_SOURCE: 291,
  QUIZ_UTM_CAMPAIGN: 292,
};

export default async function handler(req, res) {
  // Apenas POST aceito
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // CORS pra permitir chamada vinda do navegador
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  const AC_API_URL = process.env.AC_API_URL;
  const AC_API_KEY = process.env.AC_API_KEY;

  if (!AC_API_URL || !AC_API_KEY) {
    console.error('Faltam variáveis de ambiente AC_API_URL ou AC_API_KEY');
    return res.status(500).json({ error: 'Server misconfigured' });
  }

  try {
    const {
      name, email, whatsapp,
      qi_tier, qi_number, qi_score,
      renda, situacao, mercado, interesse,
      utm = {},
    } = req.body || {};

    // Validação mínima
    if (!email || !name) {
      return res.status(400).json({ error: 'Nome e email são obrigatórios' });
    }

    // Divide nome completo em primeiro nome + sobrenome
    const nameParts = String(name).trim().split(/\s+/);
    const firstName = nameParts[0] || '';
    const lastName = nameParts.slice(1).join(' ') || '';

    // Data de hoje em ISO (pra custom field QUIZ_DATA)
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

    // --------- PASSO 1: cria/atualiza contato com custom fields ---------
    const contactPayload = {
      contact: {
        email,
        firstName,
        lastName,
        phone: whatsapp || '',
        fieldValues: [
          { field: String(FIELD_IDS.QI_SCORE), value: String(qi_score ?? '') },
          { field: String(FIELD_IDS.QI_TIER), value: String(qi_tier ?? '') },
          { field: String(FIELD_IDS.QI_NUMERO), value: String(qi_number ?? '') },
          { field: String(FIELD_IDS.QUIZ_DATA), value: today },
          { field: String(FIELD_IDS.QUIZ_UTM_SOURCE), value: String(utm.utm_source ?? '') },
          { field: String(FIELD_IDS.QUIZ_UTM_CAMPAIGN), value: String(utm.utm_campaign ?? '') },
        ],
      }
    };

    const acFetch = (path, opts = {}) => fetch(`${AC_API_URL}/api/3${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        'Api-Token': AC_API_KEY,
        ...(opts.headers || {}),
      },
    });

    const contactRes = await acFetch('/contact/sync', {
      method: 'POST',
      body: JSON.stringify(contactPayload),
    });

    if (!contactRes.ok) {
      const errText = await contactRes.text();
      console.error('Erro ao criar contato:', contactRes.status, errText);
      return res.status(502).json({ error: 'Falha ao registrar contato', detail: errText });
    }

    const contactData = await contactRes.json();
    const contactId = contactData.contact?.id;

    if (!contactId) {
      console.error('Resposta sem contact.id:', contactData);
      return res.status(502).json({ error: 'Resposta inesperada do ActiveCampaign' });
    }

    // --------- PASSO 2: inscreve na lista 1014 ---------
    await acFetch('/contactLists', {
      method: 'POST',
      body: JSON.stringify({
        contactList: {
          list: LIST_ID,
          contact: Number(contactId),
          status: 1, // 1 = ativo (subscrito)
        }
      }),
    });

    // --------- PASSO 3: aplica tags ---------
    // Monta lista de tags que devem ser aplicadas
    const tagsToApply = [TAG_IDS.concluido]; // master tag sempre

    if (qi_tier && TAG_IDS[qi_tier]) tagsToApply.push(TAG_IDS[qi_tier]);
    if (renda && TAG_IDS[renda]) tagsToApply.push(TAG_IDS[renda]);
    if (situacao && TAG_IDS[situacao]) tagsToApply.push(TAG_IDS[situacao]);
    if (mercado && TAG_IDS[mercado]) tagsToApply.push(TAG_IDS[mercado]);
    if (interesse && TAG_IDS[interesse]) tagsToApply.push(TAG_IDS[interesse]);

    // Aplica todas as tags em paralelo
    await Promise.all(tagsToApply.map(tagId =>
      acFetch('/contactTags', {
        method: 'POST',
        body: JSON.stringify({
          contactTag: {
            contact: Number(contactId),
            tag: tagId,
          }
        }),
      }).catch(e => {
        // Log erro mas não quebra o fluxo — se uma tag falhar, as outras continuam
        console.warn('Falha ao aplicar tag', tagId, e?.message);
      })
    ));

    return res.status(200).json({
      ok: true,
      contact_id: contactId,
      tags_applied: tagsToApply.length,
    });

  } catch (err) {
    console.error('Erro inesperado:', err);
    return res.status(500).json({ error: 'Erro interno', detail: err.message });
  }
}
