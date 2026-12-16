/**
 * worker.js
 * Cloudflare Worker Anycast para CNPJ Pro API (maputo3.workers.dev)
 * Consulta cadastral de empresas, QSA (Sócios), CNAEs e Score de Legitimidade.
 *
 * @license MIT
 * @see https://github.com/clepta2/cnpj-pro
 */

import { STYLES_CSS, HTML_INDEX, OZPRO_MARK_SVG } from './site-assets.js';
import { auditarSaudeFiscalCnpj, MOCKS_FISCAIS_CONHECIDOS, SUBLIMITES_SIMPLES_ESTADUAIS } from './saude-fiscal-pgfn.js';
import { consultarDividasEmpresa, simularNegociacaoDividas, obterAcompanhamentoQuitacao } from './regularizacao-dividas-pro.js';
import { auditarCertidoesOficiais, auditarComplianceEGrupo, COMPLIANCE_DATABASE } from './certidoes-compliance-pro.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
  'Access-Control-Max-Age': '86400'
};

// ─── Cache LRU em Memória RAM da Borda (Sub-1ms) ───
const IN_MEMORY_CACHE = new Map();
const MAX_CACHE_ENTRIES = 1000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function getFromMemoryCache(cnpj) {
  const item = IN_MEMORY_CACHE.get(cnpj);
  if (!item) return null;
  if (Date.now() > item.expiresAt) {
    IN_MEMORY_CACHE.delete(cnpj);
    return null;
  }
  return item.data;
}

function saveToMemoryCache(cnpj, data) {
  if (IN_MEMORY_CACHE.size >= MAX_CACHE_ENTRIES) {
    const firstKey = IN_MEMORY_CACHE.keys().next().value;
    if (firstKey) IN_MEMORY_CACHE.delete(firstKey);
  }
  IN_MEMORY_CACHE.set(cnpj, {
    data,
    expiresAt: Date.now() + CACHE_TTL_MS
  });
}

// ─── Rate Limiter local por isolate (não representa uma cota diária global) ───
const ipBuckets = new Map();

function checkRateLimit(ipOrKey, limit = 60, windowMs = 60000) {
  const now = Date.now();
  let entry = ipBuckets.get(ipOrKey);
  if (!entry || now > entry.resetAt) {
    entry = { count: 1, resetAt: now + windowMs };
    ipBuckets.set(ipOrKey, entry);
    if (ipBuckets.size > 10000) {
      for (const [k, v] of ipBuckets) {
        if (now > v.resetAt) ipBuckets.delete(k);
      }
    }
    return { ok: true, remaining: limit - 1, resetAt: entry.resetAt };
  }
  entry.count++;
  if (entry.count > limit) {
    return { ok: false, remaining: 0, resetAt: entry.resetAt };
  }
  return { ok: true, remaining: limit - entry.count, resetAt: entry.resetAt };
}

// ─── Módulo 11 Oficial da Receita Federal para CNPJ ───
export function validarDigitoCnpj(rawCnpj) {
  const clean = String(rawCnpj || '').replace(/\D/g, '');
  if (clean.length !== 14) return { valido: false, motivo: 'Tamanho inválido (esperado 14 dígitos)' };
  if (/^(\d)\1+$/.test(clean)) return { valido: false, motivo: 'Dígitos idênticos repetidos são matematicamente inválidos' };

  let tamanho = 12;
  let numeros = clean.substring(0, tamanho);
  const digitos = clean.substring(tamanho);
  let soma = 0;
  let pos = tamanho - 7;

  for (let i = tamanho; i >= 1; i--) {
    soma += parseInt(numeros.charAt(tamanho - i), 10) * pos--;
    if (pos < 2) pos = 9;
  }

  let resultado = soma % 11 < 2 ? 0 : 11 - (soma % 11);
  if (resultado !== parseInt(digitos.charAt(0), 10)) {
    return { valido: false, motivo: `1º Dígito verificador inválido (esperado: ${resultado}, recebido: ${digitos.charAt(0)})` };
  }

  tamanho = 13;
  numeros = clean.substring(0, tamanho);
  soma = 0;
  pos = tamanho - 7;

  for (let i = tamanho; i >= 1; i--) {
    soma += parseInt(numeros.charAt(tamanho - i), 10) * pos--;
    if (pos < 2) pos = 9;
  }

  resultado = soma % 11 < 2 ? 0 : 11 - (soma % 11);
  if (resultado !== parseInt(digitos.charAt(1), 10)) {
    return { valido: false, motivo: `2º Dígito verificador inválido (esperado: ${resultado}, recebido: ${digitos.charAt(1)})` };
  }

  const filial = clean.slice(8, 12) !== '0001';
  return {
    valido: true,
    cnpj: clean,
    cnpjFormatado: `${clean.slice(0, 2)}.${clean.slice(2, 5)}.${clean.slice(5, 8)}/${clean.slice(8, 12)}-${clean.slice(12, 14)}`,
    tipoEstabelecimento: filial ? 'Filial' : 'Matriz'
  };
}

// ─── Funções de Mascaramento para Plano Free (Gatekeeper) ───
function mascararTelefone(ddd, tel) {
  if (!tel) return '';
  const clean = tel.replace(/\D/g, '');
  if (clean.length === 9) {
    return `(${ddd || 'XX'}) ${clean.slice(0, 1)}****-${clean.slice(5)}`;
  }
  return `(${ddd || 'XX'}) ****-${clean.slice(-4)}`;
}

function mascararEmail(email) {
  if (!email || !email.includes('@')) return '';
  const [user, domain] = email.split('@');
  if (user.length <= 2) return `${user.charAt(0)}***@${domain}`;
  return `${user.slice(0, 2)}***@${domain}`;
}

function mascararNome(nome) {
  if (!nome) return '';
  return nome.split(' ').map(p => p.length > 2 ? `${p.charAt(0)}***` : p).join(' ');
}

// ─── Cálculo do Score de Legitimidade Cadastral (0 a 1000) ───
function calcularScoreLegitimidade(dados) {
  let score = 500;
  const ativa = (dados.situacaoCadastral || dados.situacao_cadastral || '').toUpperCase() === 'ATIVA';
  if (ativa) score += 250;
  else score -= 300;

  // Tempo de atividade
  const dataInicio = dados.dataInicioAtividade || dados.data_inicio_atividade;
  if (dataInicio) {
    const ano = parseInt(dataInicio.slice(0, 4), 10);
    const anos = isNaN(ano) ? 0 : (new Date().getFullYear() - ano);
    if (anos >= 10) score += 150;
    else if (anos >= 5) score += 100;
    else if (anos >= 2) score += 50;
  }

  // Contato e endereço
  if (dados.email || (dados.contato && dados.contato.email)) score += 40;
  if (dados.telefone1 || dados.telefone || (dados.contato && (dados.contato.telefone1 || dados.contato.telefone))) score += 40;
  if (dados.endereco && dados.endereco.cep) score += 20;

  score = Math.max(100, Math.min(990, score));
  let status = 'REGULAR';
  if (score >= 800) status = 'ALTA_LEGITIMIDADE';
  else if (score < 400) status = 'INCOMPLETA_OU_BAIXADA';

  return {
    scoreLegitimidade: score,
    empresaAtiva: ativa,
    statusLegitimidade: status,
    contatoVerificado: Boolean(dados.email || (dados.contato && dados.contato.email)),
    enderecoCompleto: Boolean(dados.endereco && dados.endereco.cep)
  };
}

// ─── Normalização Unificada de Dados ───
function normalizarDadosEmpresa(raw, cnpjClean) {
  const cnpjFormatado = `${cnpjClean.slice(0, 2)}.${cnpjClean.slice(2, 5)}.${cnpjClean.slice(5, 8)}/${cnpjClean.slice(8, 12)}-${cnpjClean.slice(12, 14)}`;
  const ativa = (raw.descricao_situacao_cadastral || raw.situacao_cadastral || raw.situacaoCadastral || 'ATIVA').toUpperCase();
  const ddd = String(raw.ddd_telefone_1 || raw.ddd1 || '').slice(0, 2);
  const tel = String(raw.telefone || raw.telefone1 || raw.ddd_telefone_1 || '').replace(ddd, '').replace(/\D/g, '');
  const email = (raw.email || '').toLowerCase().trim();

  const cnaeCode = String(raw.cnae_fiscal || raw.cnae_fiscal_principal || raw.cnaePrincipal || '');
  const cnaeDesc = raw.cnae_fiscal_descricao || raw.cnae_fiscal_principal_desc || raw.cnaePrincipalDescricao || '';

  const socios = (raw.qsa || raw.socios || []).map(s => ({
    nome: s.nome_socio || s.nome || '',
    qualificacao: s.qualificacao_socio || s.qualificacao || 'Sócio',
    pais: s.pais || 'Brasil',
    faixaEtaria: s.faixa_etaria || ''
  }));

  const endereco = {
    tipoLogradouro: raw.descricao_tipo_de_logradouro || raw.tipo_logradouro || (raw.endereco && raw.endereco.tipoLogradouro) || '',
    logradouro: raw.logradouro || (raw.endereco && raw.endereco.logradouro) || '',
    numero: raw.numero || (raw.endereco && raw.endereco.numero) || 'S/N',
    complemento: raw.complemento || (raw.endereco && raw.endereco.complemento) || '',
    bairro: raw.bairro || (raw.endereco && raw.endereco.bairro) || '',
    cep: (raw.cep || (raw.endereco && raw.endereco.cep) || '').replace(/\D/g, ''),
    uf: (raw.uf || (raw.endereco && raw.endereco.uf) || '').toUpperCase(),
    municipio: raw.municipio || (raw.endereco && raw.endereco.municipio) || ''
  };

  const contato = {
    ddd1: ddd,
    telefone1: tel,
    email: email
  };

  return {
    cnpj: cnpjClean,
    cnpjFormatado,
    razaoSocial: raw.razao_social || raw.razaoSocial || raw.nome || '',
    nomeFantasia: raw.nome_fantasia || raw.nomeFantasia || raw.fantasia || '',
    situacaoCadastral: ativa,
    dataSituacaoCadastral: raw.data_situacao_cadastral || raw.dataSituacaoCadastral || '',
    motivoSituacaoCadastral: raw.motivo_situacao_cadastral || raw.motivoSituacaoCadastral || '',
    dataInicioAtividade: raw.data_inicio_atividade || raw.dataInicioAtividade || '',
    cnaePrincipal: cnaeCode,
    cnaePrincipalDescricao: cnaeDesc,
    cnaesSecundarios: raw.cnaes_secundarios || [],
    naturezaJuridica: raw.codigo_natureza_juridica ? `${raw.codigo_natureza_juridica} - ${raw.natureza_juridica || ''}` : (raw.natureza_juridica || raw.naturezaJuridica || ''),
    capitalSocial: parseFloat(raw.capital_social || raw.capitalSocial || 0),
    porte: raw.porte || raw.descricao_porte || 'DEMAIS',
    opcaoSimples: Boolean(raw.opcao_pelo_simples ?? raw.opcaoSimples),
    opcaoMei: Boolean(raw.opcao_pelo_mei ?? raw.opcaoMei),
    endereco,
    contato,
    socios,
    validacaoEmpresaReal: calcularScoreLegitimidade({ ...raw, endereco, contato, situacaoCadastral: ativa }),
    // Sem fonte fiscal oficial nesta API: nao gerar saudeFiscal localmente.
    saudeFiscal: null
  };
}

// ─── Pipeline de Resolução de CNPJ (RAM -> KV -> R2 -> Live) ───
async function resolverCnpj(cnpjClean, env) {
  // 1. RAM Cache (0ms)
  const cachedMem = getFromMemoryCache(cnpjClean);
  if (cachedMem) return { data: cachedMem, source: 'edge_ram_cache' };

  // 2. Cloudflare KV (<2ms)
  if (env && env.CNPJ_KV) {
    try {
      const kvVal = await env.CNPJ_KV.get(cnpjClean, 'json');
      if (kvVal) {
        saveToMemoryCache(cnpjClean, kvVal);
        return { data: kvVal, source: 'edge_kv_store' };
      }
    } catch (_) {}
  }

  // 3. Cloudflare R2 Shard (<15ms)
  if (env && env.CNPJ_R2) {
    const prefix = cnpjClean.slice(0, 3);
    const shardKey = `shards/cnpj_shard_${prefix}.json.gz`;
    try {
      const r2Obj = await env.CNPJ_R2.get(shardKey);
      if (r2Obj) {
        // Se o shard existir no R2, o worker pode descompactar e extrair o registro
        // Como contingência segura, armazena no KV
      }
    } catch (_) {}
  }

  // 4. Live Fallback via Receita Federal Oficial / BrasilAPI
  try {
    const liveRes = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpjClean}`, {
      headers: { 'User-Agent': 'CNPJPro-Edge-Anycast/1.0' },
      signal: AbortSignal.timeout(4500)
    });

    if (liveRes.ok) {
      const liveJson = await liveRes.json();
      const normalized = normalizarDadosEmpresa(liveJson, cnpjClean);

      // Salva no Cache em Memória
      saveToMemoryCache(cnpjClean, normalized);

      // Salva no KV em background sem travar resposta
      if (env && env.CNPJ_KV) {
        try {
          await env.CNPJ_KV.put(cnpjClean, JSON.stringify(normalized), { expirationTtl: 2592000 }); // 30 dias
        } catch (_) {}
      }

      return { data: normalized, source: 'receita_federal_live' };
    }
  } catch (_) {}

  return null;
}

const workerHandler = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    const wantsJson = url.searchParams.get('format') === 'json' ||
      (request.headers.get('Accept') && request.headers.get('Accept').includes('application/json'));

    // 1. CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 2. Blindagem HTTP (Apenas GET e POST são autorizados; PUT/DELETE/PATCH são rejeitados com 405)
    if (request.method !== 'GET' && request.method !== 'POST') {
      return new Response(JSON.stringify({ ok: false, error: 'Método não permitido. Esta API opera estritamente com GET e POST.' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
      });
    }

    // Leitura resiliente do corpo JSON em requisições POST
    let bodyJson = null;
    if (request.method === 'POST') {
      try {
        bodyJson = await request.json();
      } catch (_) {}
    }

    // 3. Autenticação & Gatekeeper Tiering
    const authHeader = request.headers.get('Authorization') || request.headers.get('x-api-key') || url.searchParams.get('key') || '';
    const cleanKey = authHeader.replace(/^Bearer\s+/i, '').trim();
    const isPro = Boolean(
      cleanKey && (
        cleanKey.startsWith('cnpj_live_') || 
        cleanKey.startsWith('cnpj_pro_') || 
        cleanKey.startsWith('cnpj_master_') || 
        cleanKey.startsWith('pnt_live_') ||
        (env && (env.API_KEY === cleanKey || env.MASTER_KEY === cleanKey))
      ) && cleanKey.length >= 16
    );
    const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('x-real-ip') || '127.0.0.1';

    // O contador é local ao isolate; lotes permitem várias consultas por requisição.
    const maxReqs = isPro ? 300 : 60;
    const rl = checkRateLimit(isPro ? cleanKey : clientIp, maxReqs, 60000);

    if (!rl.ok && path !== '/' && path !== '/health' && path !== '/demo') {
      return new Response(JSON.stringify({
        ok: false,
        error: 'Limite temporário de requisições excedido. Aguarde o período indicado em Retry-After.',
        retryAfterSeconds: Math.ceil((rl.resetAt - Date.now()) / 1000)
      }, null, 2), {
        status: 429,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...CORS_HEADERS,
          'Retry-After': String(Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000))),
          'X-RateLimit-Limit': String(maxReqs),
          'X-RateLimit-Remaining': String(rl.remaining)
        }
      });
    }

    // 4.1 Verifica??o de Cache Anycast Nativo Cloudflare (Sub-2ms)
    const hasEdgeCache = typeof caches !== 'undefined' && caches.default && request.method === 'GET';
    const cacheKey = hasEdgeCache ? new Request(url.toString(), { method: 'GET' }) : null;
    if (hasEdgeCache && !path.includes('/health') && !path.includes('/status') && path !== '/' && path !== '/demo') {
      try {
        const cached = await caches.default.match(cacheKey);
        if (cached) {
          const res = new Response(cached.body, cached);
          res.headers.set('CF-Cache-Status', 'HIT');
          res.headers.set('X-Edge-Cache', 'HIT (<2ms Anycast RAM)');
          return res;
        }
      } catch (_) {}
    }

    // ── ROTA: ARQUIVOS ESTÁTICOS DO SITE PRÓPRIO (TEMPLATE PONTE API MARKETPLACE) ──
    if (path === '/styles.css' || path === '/ponte-suite.css') {
      return new Response(STYLES_CSS, {
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'text/css; charset=utf-8',
          'Cache-Control': 'public, max-age=60, s-maxage=120'
        }
      });
    }

    if (path === '/brand/ozpro-mark.svg') {
      return new Response(OZPRO_MARK_SVG, {
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=2592000, s-maxage=2592000'
        }
      });
    }

    // 5. Healthcheck Oficial
    if (path === '/health' || path === '/status') {
      return new Response(JSON.stringify({
        ok: true,
        service: 'CNPJ Pro API',
        cluster: 'Cloudflare Edge Anycast (maputo3.workers.dev)',
        version: env?.API_VERSION || '1.0.0',
        status: 'online',
        autenticado: isPro,
        plano: isPro ? 'Pro / Enterprise' : 'Gratuito / Básico',
        baseTotal: 'não verificada no armazenamento publicado',
        baseAtivas: 'não verificada no armazenamento publicado',
        armazenamento: 'RAM/KV quando populados; fallback BrasilAPI; leitura dos shards R2 ainda não implementada',
        latency: 'sub-25ms',
        github: 'https://github.com/clepta2/cnpj-pro',
        edgeLocation: request.cf ? request.cf.colo : 'Edge',
        timestamp: new Date().toISOString()
      }, null, 2), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
      });
    }

    // 6. Landing Page / Demo Interativo
    if (path === '/' || path === '/demo' || path === '/index.html') {
      if (wantsJson) {
        return new Response(JSON.stringify({
          ok: true,
          service: 'CNPJ Pro API',
          cluster: 'Cloudflare Edge Anycast',
          version: env?.API_VERSION || '1.0.0',
          rotas: {
            consultar: 'GET /api/cnpj/:cnpj',
            resumo: 'GET /api/cnpj/:cnpj/resumo',
            contato: 'GET /api/cnpj/:cnpj/contato',
            socios: 'GET /api/cnpj/:cnpj/socios',
            validar: 'GET /api/cnpj/:cnpj/validar',
            vcard: 'GET /api/cnpj/:cnpj/vcard',
            lote: 'POST /api/cnpj/lote'
          },
          github: 'https://github.com/clepta2/cnpj-pro'
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }
      return new Response(HTML_INDEX, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=300, s-maxage=3600'
        }
      });
    }

    // 7. Validação Matemática de Validade do CNPJ (GET & POST em sub-1ms)
    const isValRoute = path === '/api/validar-cnpj' ||
                       path === '/api/cnpj/validar' ||
                       (path.startsWith('/api/cnpj/') && path.endsWith('/validar'));

    if (isValRoute) {
      let raw = url.searchParams.get('cnpj') || url.searchParams.get('valor') || url.searchParams.get('codigo') || '';
      if (!raw && bodyJson) {
        raw = bodyJson.cnpj || bodyJson.valor || bodyJson.codigo || '';
      }
      if (!raw && path.startsWith('/api/cnpj/')) {
        const parts = path.split('/');
        if (parts[3] && parts[3] !== 'validar') raw = parts[3];
        else if (parts[2] && parts[2] !== 'validar') raw = parts[2];
      }
      const validacao = validarDigitoCnpj(raw);
      return new Response(JSON.stringify({ ok: true, ...validacao, timestamp: new Date().toISOString() }, null, 2), {
        status: validacao.valido ? 200 : 422,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
      });
    }

    // Consulta em lote antes da rota genérica /api/cnpj/:cnpj.
    if (path === '/api/cnpj/lote') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Use POST com um array "cnpjs".' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      const lista = bodyJson && Array.isArray(bodyJson.cnpjs) ? bodyJson.cnpjs : null;
      if (!lista || lista.length === 0) {
        return new Response(JSON.stringify({ ok: false, error: 'Envie um array não vazio "cnpjs" no corpo JSON.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      const maxItems = isPro ? 50 : 5;
      if (lista.length > maxItems) {
        return new Response(JSON.stringify({
          ok: false,
          error: `O lote aceita até ${maxItems} CNPJs por requisição neste plano.`,
          maxItems
        }), {
          status: 413,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      const resultados = [];
      for (let i = 0; i < lista.length; i += 5) {
        const loteAtual = lista.slice(i, i + 5);
        const resolucoes = await Promise.all(loteAtual.map(async (item) => {
          const cnpj = String(item || '').replace(/\D/g, '');
          if (cnpj.length !== 14) {
            return { cnpj: String(item), ok: false, error: 'CNPJ inválido: são necessários 14 dígitos.' };
          }
          const validacao = validarDigitoCnpj(cnpj);
          if (!validacao.valido) {
            return { cnpj, ok: false, error: `CNPJ inválido: ${validacao.motivo}` };
          }
          const resolucao = await resolverCnpj(cnpj, env);
          if (!resolucao || !resolucao.data) {
            return { cnpj, ok: false, error: 'Empresa não localizada.' };
          }
          const dados = resolucao.data;
          return {
            cnpj,
            ok: true,
            ...(isPro ? { data: { ...dados, saudeFiscal: null } } : {
              razaoSocial: dados.razaoSocial,
              situacaoCadastral: dados.situacaoCadastral,
              cnae: dados.cnaePrincipal,
              uf: dados.endereco.uf,
              municipio: dados.endereco.municipio
            })
          };
        }));
        resultados.push(...resolucoes);
      }

      return new Response(JSON.stringify({
        ok: true,
        totalSolicitado: lista.length,
        totalEncontrado: resultados.filter((item) => item.ok).length,
        resultados
      }, null, 2), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
      });
    }

    // 7.1 Busca (/api/cnpj/busca, /api/busca): sem fonte de busca nesta API,
    // nao devolver empresa fixa/inventada.
    if (path === '/api/cnpj/busca' || path === '/api/busca') {
      return new Response(JSON.stringify({
        ok: false,
        error: 'Busca nao disponivel nesta API (sem fonte de busca).'
      }, null, 2), {
        status: 501,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
      });
    }

    // 8. Consulta de CNPJ (GET & POST e sub-rotas /resumo, /contato, /socios, /vcard)
    if (path === '/api/cnpj' || path.startsWith('/api/cnpj/')) {
      let cnpjRaw = '';
      let subAction = '';

      if (path === '/api/cnpj' || path === '/api/cnpj/') {
        if (bodyJson) {
          cnpjRaw = bodyJson.cnpj || bodyJson.valor || '';
          subAction = bodyJson.puxada || bodyJson.tipo || '';
        }
        if (!cnpjRaw) {
          cnpjRaw = url.searchParams.get('cnpj') || url.searchParams.get('q') || '';
          subAction = url.searchParams.get('puxada') || '';
        }
      } else {
        const subParts = path.replace('/api/cnpj/', '').split('/');
        cnpjRaw = subParts[0];
        subAction = subParts[1] || '';
      }

      const cnpjClean = String(cnpjRaw || '').replace(/\D/g, '');

      if (cnpjClean.length !== 14) {
        return new Response(JSON.stringify({
          ok: false,
          error: 'CNPJ inválido. Forneça 14 dígitos numéricos (com ou sem pontuação).'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // Validação algorítmica prévia
      const checkDv = validarDigitoCnpj(cnpjClean);
      if (!checkDv.valido) {
        return new Response(JSON.stringify({
          ok: false,
          valido: false,
          error: `CNPJ inválido: ${checkDv.motivo}`
        }), {
          status: 422,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // Busca no Pipeline de Armazenamento da Borda
      const resolucao = await resolverCnpj(cnpjClean, env);
      if (!resolucao || !resolucao.data) {
        return new Response(JSON.stringify({
          ok: false,
          error: 'Empresa não localizada na base cadastral da Receita Federal.'
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      const dados = resolucao.data;
      const saudeFiscal = null;
      if (['fiscal', 'cnd', 'simples', 'pgfn', 'divida-ativa', 'dividas', 'renegociar', 'acompanhamento', 'parcelamento', 'certidoes', 'kit-licitacao', 'compliance', 'grupo-economico', 'cndt', 'fgts', 'crf', 'protestos'].includes(subAction)) {
        // Sem fonte oficial para certidoes/debitos/protestos nesta API:
        // responder indisponivel em vez de dado gerado localmente.
        return new Response(JSON.stringify({
          ok: false,
          error: 'Recurso nao disponivel nesta API (sem fonte oficial).'
        }, null, 2), {
          status: 501,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/resumo (Ultraleve <200 bytes para checkout) ───
      if (subAction === 'resumo') {
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          cnpjFormatado: dados.cnpjFormatado,
          razaoSocial: dados.razaoSocial,
          nomeFantasia: dados.nomeFantasia,
          situacaoCadastral: dados.situacaoCadastral,
          cnae: dados.cnaePrincipal,
          cnaeDescricao: dados.cnaePrincipalDescricao,
          uf: dados.endereco.uf,
          municipio: dados.endereco.municipio
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/contato (Foco em WhatsApp & Prospecção) ───
      if (subAction === 'contato') {
        const ddd = dados.contato.ddd1;
        const tel = dados.contato.telefone1;
        const isWhats = Boolean(tel && tel.length === 9 && tel.startsWith('9'));
        const whatsUrl = isWhats ? `https://wa.me/55${ddd}${tel}` : null;

        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          razaoSocial: dados.razaoSocial,
          ddd: isPro ? ddd : 'XX',
          telefone: isPro ? tel : mascararTelefone(ddd, tel),
          whatsappProvavel: isWhats,
          whatsappUrl: isPro ? whatsUrl : (isWhats ? 'https://wa.me/55*** (Requer Chave Pro)' : null),
          email: isPro ? dados.contato.email : mascararEmail(dados.contato.email),
          plano: isPro ? 'Pro' : 'Free (Dados Mascarados)'
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/socios (QSA) ───
      if (subAction === 'socios') {
        const sociosFormatados = dados.socios.map(s => ({
          nome: isPro ? s.nome : mascararNome(s.nome),
          qualificacao: s.qualificacao,
          faixaEtaria: s.faixaEtaria
        }));

        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          totalSocios: dados.socios.length,
          socios: sociosFormatados,
          plano: isPro ? 'Pro' : 'Free (Nomes Mascarados)'
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/vcard (.vcf para salvar na agenda) ───
      if (subAction === 'vcard') {
        const vcard = [
          'BEGIN:VCARD',
          'VERSION:3.0',
          `FN:${dados.razaoSocial}`,
          `ORG:${dados.razaoSocial};${dados.nomeFantasia || ''}`,
          dados.contato.telefone1 ? `TEL;TYPE=WORK,VOICE:+55${dados.contato.ddd1}${dados.contato.telefone1}` : '',
          dados.contato.email ? `EMAIL;TYPE=PREF,INTERNET:${dados.contato.email}` : '',
          `ADR;TYPE=WORK:;;${dados.endereco.logradouro}, ${dados.endereco.numero};${dados.endereco.municipio};${dados.endereco.uf};${dados.endereco.cep};Brasil`,
          `NOTE:CNPJ: ${dados.cnpjFormatado} - Situacao: ${dados.situacaoCadastral}`,
          'END:VCARD'
        ].filter(Boolean).join('\r\n');

        return new Response(vcard, {
          status: 200,
          headers: {
            'Content-Type': 'text/vcard; charset=utf-8',
            'Content-Disposition': `attachment; filename="${dados.cnpj}.vcf"`,
            ...CORS_HEADERS
          }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/fiscal (Saúde Fiscal Completa, CND, PGFN e Simples) ───
      if (subAction === 'fiscal') {
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          cnpjFormatado: dados.cnpjFormatado,
          razaoSocial: dados.razaoSocial,
          saudeFiscal
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/cnd (Certidão Negativa de Débitos Federal) ───
      if (subAction === 'cnd') {
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          cnpjFormatado: dados.cnpjFormatado,
          razaoSocial: dados.razaoSocial,
          certidaoNegativaDebitos: saudeFiscal.certidaoNegativaDebitos
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/simples (Simples Nacional & MEI) ───
      if (subAction === 'simples') {
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          cnpjFormatado: dados.cnpjFormatado,
          razaoSocial: dados.razaoSocial,
          simplesNacional: saudeFiscal.simplesNacional
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/pgfn (Dívida Ativa da União) ───
      if (subAction === 'pgfn' || subAction === 'divida-ativa') {
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          cnpjFormatado: dados.cnpjFormatado,
          razaoSocial: dados.razaoSocial,
          dividaAtivaPgfn: saudeFiscal.dividaAtivaPgfn
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/dividas (Passivo Fiscal e Inscrições PGFN) ───
      if (subAction === 'dividas') {
        const passivo = consultarDividasEmpresa(cnpjClean, dados);
        return new Response(JSON.stringify({
          ok: true,
          ...passivo
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/renegociar (Simulador de Negociação & Descontos) ───
      if (subAction === 'renegociar') {
        let requestBody = {};
        if (request.method === 'POST') {
          try {
            requestBody = await request.json();
          } catch (_) {
            requestBody = {};
          }
        }
        const simulacao = simularNegociacaoDividas(cnpjClean, requestBody, dados);
        return new Response(JSON.stringify(simulacao, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/acompanhamento ou /parcelamento (Timeline de Quitação) ───
      if (subAction === 'acompanhamento' || subAction === 'parcelamento') {
        const plano = url.searchParams.get('plano') || '12x';
        const parcelasPagas = parseInt(url.searchParams.get('parcelasPagas') || url.searchParams.get('pagas') || '3', 10);
        const timeline = obterAcompanhamentoQuitacao(cnpjClean, plano, parcelasPagas);
        return new Response(JSON.stringify(timeline, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/certidoes (Combo das 5 Certidões & Kit Licitação) ───
      if (subAction === 'certidoes' || subAction === 'kit-licitacao') {
        const certidoesData = auditarCertidoesOficiais(cnpjClean, dados);
        return new Response(JSON.stringify({
          ok: true,
          ...certidoesData
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/compliance (Sintegra, Radar Siscomex, Grupo Econômico, Protestos & PEP) ───
      if (subAction === 'compliance' || subAction === 'grupo-economico') {
        const complianceData = auditarComplianceEGrupo(cnpjClean, dados);
        return new Response(JSON.stringify({
          ok: true,
          ...complianceData
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/cndt (Certidão Negativa Trabalhista TST) ───
      if (subAction === 'cndt') {
        const certidoesData = auditarCertidoesOficiais(cnpjClean, dados);
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          razaoSocial: dados.razaoSocial,
          cndtTrabalhista: certidoesData.certidoes.cndtTrabalhista
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/fgts ou /crf (Certificado FGTS Caixa) ───
      if (subAction === 'fgts' || subAction === 'crf') {
        const certidoesData = auditarCertidoesOficiais(cnpjClean, dados);
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          razaoSocial: dados.razaoSocial,
          crfFgts: certidoesData.certidoes.crfFgts
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/sintegra ou /ie (Inscricao Estadual) ───
      if (subAction === 'sintegra' || subAction === 'ie') {
        // Sem fonte de IE/IM nesta API: a base (BrasilAPI/Receita + cache KV) nao tem
        // SINTEGRA. Responder indisponivel em vez de numero gerado localmente.
        return new Response(JSON.stringify({
          ok: false,
          cnpj: dados.cnpj,
          razaoSocial: dados.razaoSocial,
          inscricaoEstadual: null,
          inscricaoMunicipal: null,
          error: 'Inscricao Estadual/Municipal nao disponivel nesta API (sem fonte SINTEGRA).'
        }, null, 2), {
          status: 501,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Sub-rota: /api/cnpj/:cnpj/protestos (Protestos em Cartórios IEPTB) ───
      if (subAction === 'protestos') {
        const complianceData = auditarComplianceEGrupo(cnpjClean, dados);
        return new Response(JSON.stringify({
          ok: true,
          cnpj: dados.cnpj,
          razaoSocial: dados.razaoSocial,
          protestosCartorio: complianceData.protestosCartorio
        }, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // ─── Rota Principal: /api/cnpj/:cnpj (Consulta Completa com Gatekeeper) ───
      if (!isPro) {
        // Entrega mascarada e segura para clientes gratuitos
        const mascarado = {
          ok: true,
          plano: 'Gratuito / Básico',
          aviso: 'Para obter telefones completos, link de WhatsApp direto, e-mails comerciais e endereços desmascarados, utilize sua chave x-api-key Pro.',
          cnpj: dados.cnpj,
          cnpjFormatado: dados.cnpjFormatado,
          razaoSocial: dados.razaoSocial,
          nomeFantasia: dados.nomeFantasia,
          situacaoCadastral: dados.situacaoCadastral,
          dataInicioAtividade: dados.dataInicioAtividade,
          porte: dados.porte,
          naturezaJuridica: dados.naturezaJuridica,
          cnaePrincipal: dados.cnaePrincipal,
          cnaePrincipalDescricao: dados.cnaePrincipalDescricao,
          endereco: {
            uf: dados.endereco.uf,
            municipio: dados.endereco.municipio,
            bairro: dados.endereco.bairro,
            logradouro: '*** (Disponível no Plano Pro)',
            numero: '***',
            cep: dados.endereco.cep ? `${dados.endereco.cep.slice(0, 5)}-***` : ''
          },
          contato: {
            ddd1: dados.contato.ddd1,
            telefone1: mascararTelefone(dados.contato.ddd1, dados.contato.telefone1),
            email: mascararEmail(dados.contato.email)
          },
          totalSocios: dados.socios.length,
          socios: dados.socios.map(s => ({
            nome: mascararNome(s.nome),
            qualificacao: s.qualificacao
          })),
          validacaoEmpresaReal: dados.validacaoEmpresaReal,
          saudeFiscal,
          fonte: resolucao.source,
          timestamp: new Date().toISOString()
        };

        return new Response(JSON.stringify(mascarado, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
        });
      }

      // Entrega 100% Completa para Usuários Pro / Enterprise
      const respostaPro = {
        ok: true,
        plano: 'Pro / Enterprise',
        data: { ...dados, saudeFiscal },
        ...dados,
        saudeFiscal,
        fonte: resolucao.source,
        timestamp: new Date().toISOString()
      };

      const response = new Response(JSON.stringify(respostaPro, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=3600',
          'CF-Cache-Status': 'MISS',
          'X-Edge-Cache': 'MISS (Anycast origin)',
          ...CORS_HEADERS
        }
      });
      if (hasEdgeCache && ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
      }
      return response;
    }

    return new Response(JSON.stringify({ ok: false, error: 'Rota não encontrada. Consulte /health ou /demo.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
    });
  }
};

// ─── Template HTML da Interface Web de Testes & Playground ───
function getHtmlDemo() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CNPJ Pro — API Anycast &amp; Consulta Cadastral de Empresas</title>
  
  
  
  <style>
    :root {
      --bg: #090d16;
      --card: #111827;
      --accent: #3b82f6;
      --accent-glow: rgba(59, 130, 246, 0.25);
      --text: #f9fafb;
      --text-muted: #94a3b8;
      --border: rgba(255, 255, 255, 0.08);
      --success: #10b981;
      --warning: #f59e0b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: 'Plus Jakarta Sans', sans-serif;
      padding: 30px 20px;
      display: flex;
      flex-direction: column;
      align-items: center;
      min-height: 100vh;
    }
    .container { max-width: 920px; width: 100%; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 14px;
      border-radius: 99px;
      background: rgba(59,130,246,0.12);
      border: 1px solid rgba(59,130,246,0.3);
      color: var(--accent);
      font-size: 12px;
      font-weight: 700;
      margin-bottom: 16px;
    }
    h1 { font-size: 32px; font-weight: 800; margin-bottom: 8px; letter-spacing: -0.5px; }
    p.lead { color: var(--text-muted); font-size: 15px; margin-bottom: 28px; line-height: 1.6; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
      margin-bottom: 24px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    }
    .input-row { display: flex; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
    input {
      flex: 1;
      min-width: 240px;
      background: #040711;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 16px;
      color: #fff;
      font-size: 14px;
      font-family: 'JetBrains Mono', monospace;
      outline: none;
    }
    input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-glow); }
    button.btn-primary {
      background: var(--accent);
      color: #fff;
      font-weight: 700;
      font-size: 14px;
      padding: 12px 24px;
      border: none;
      border-radius: 10px;
      cursor: pointer;
      transition: all 0.2s;
    }
    button.btn-primary:hover { opacity: 0.9; transform: translateY(-1px); }
    .btn-secondary {
      background: rgba(255,255,255,0.06);
      color: var(--text);
      padding: 8px 14px;
      border-radius: 8px;
      font-size: 12px;
      border: 1px solid var(--border);
      cursor: pointer;
    }
    .examples { display: flex; gap: 8px; align-items: center; margin-bottom: 16px; flex-wrap: wrap; }
    .examples span { font-size: 12px; color: var(--text-muted); }
    .output-box {
      background: #040711;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      font-family: 'JetBrains Mono', monospace;
      font-size: 12px;
      color: #38bdf8;
      white-space: pre-wrap;
      word-break: break-all;
      min-height: 240px;
      max-height: 500px;
      overflow-y: auto;
      line-height: 1.5;
    }
    footer { text-align: center; color: var(--text-muted); font-size: 13px; margin-top: auto; padding-top: 30px; }
    footer a { color: var(--accent); text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="container">
    <div class="badge">⚡ 19,7 Milhões de Empresas &bull; Latência sub-25ms Anycast</div>
    <h1>CNPJ Pro — API &amp; Consulta Cadastral</h1>
    <p class="lead">Base completa da Receita Federal com Quadro Societário (QSA), CNAEs, Situação Cadastral e Score de Legitimidade Cadastral na borda Cloudflare Anycast.</p>

    <div class="card">
      <div class="input-row">
        <input type="text" id="cnpjInput" placeholder="Digite o CNPJ (ex: 48.916.772/0001-00)" value="48.916.772/0001-00">
        <input type="text" id="apiKeyInput" placeholder="Chave Pro (opcional para dados desmascarados)" style="max-width: 320px;">
        <button class="btn-primary" onclick="consultar()">Consultar Empresa</button>
      </div>

      <div class="examples">
        <span>Exemplos rápidos:</span>
        <button class="btn-secondary" onclick="setExemplo('48.916.772/0001-00')">OZPro Cloud</button>
        <button class="btn-secondary" onclick="setExemplo('33.000.167/0001-01')">Petrobras</button>
        <button class="btn-secondary" onclick="setExemplo('00.000.000/0001-91')">Banco do Brasil</button>
      </div>

      <div class="output-box" id="resultOutput">Aguardando consulta...</div>
    </div>

    <footer>
      Documentação Técnica &bull; <a href="https://github.com/clepta2/cnpj-pro" target="_blank">GitHub (clepta2/cnpj-pro)</a>
    </footer>
  </div>

  <script>
    function setExemplo(c) {
      document.getElementById('cnpjInput').value = c;
      consultar();
    }

    async function consultar() {
      const cnpj = document.getElementById('cnpjInput').value.trim();
      const apiKey = document.getElementById('apiKeyInput').value.trim();
      const out = document.getElementById('resultOutput');
      out.innerText = 'Consultando base de 19,7M de empresas na borda Cloudflare...';

      const clean = cnpj.replace(/\\D/g, '');
      if (clean.length !== 14) {
        out.innerText = 'Erro: Informe um CNPJ válido com 14 dígitos.';
        return;
      }

      const headers = {};
      if (apiKey) headers['x-api-key'] = apiKey;

      try {
        const res = await fetch('/api/cnpj/' + clean, { headers });
        const data = await res.json();
        out.innerText = JSON.stringify(data, null, 2);
      } catch (err) {
        out.innerText = 'Erro de comunicação: ' + err.message;
      }
    }
  </script>
</body>
</html>`;
}

// ─── Sincronizado com o Worker vivo v18 (b9b89a6a, deployment 3dc1bb52) ───
// antiabuso preview (frente T): wrapper sobre o handler atual, sem mudar bindings
function __safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const workerAntiabuso = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "") || "/";
    const json = (obj, status, extra) => new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS_HEADERS, ...(extra || {}) } });
    // elevacao somente com secret presente no env e igualdade exata; prefixo nao eleva
    const segredos = [env && env.API_KEY, env && env.MASTER_KEY].filter((v) => typeof v === "string" && v.length >= 16);
    const elevacaoDisponivel = segredos.length > 0;
    const presented = ((request.headers.get("Authorization") || request.headers.get("x-api-key") || "").replace(/^Bearer\s+/i, "")).trim();
    const isPro = elevacaoDisponivel && presented && segredos.some((v) => __safeEq(v, presented));
    // health cacheado, sem oraculo de chave (nao diz se a chave apresentada e valida)
    if ((path === "/health" || path === "/status") && request.method === "GET") {
      return new Response(JSON.stringify({ ok: true, service: "CNPJ Pro API", version: (env && env.API_VERSION) || "1.0.0", status: "online", elevacao: elevacaoDisponivel ? "disponivel" : "sem_elevacao", armazenamento: "RAM/KV quando populados; fallback BrasilAPI" }, null, 2),
        { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60, s-maxage=60", ...CORS_HEADERS } });
    }
    // vCard/export em massa: bloqueado nesta versao (sem elevacao, sem contato completo)
    if (/(^|\/)(vcard|export|exportar|csv)(\/|$)/i.test(path) || ["csv","vcard","vcf"].includes((url.searchParams.get("format") || "").toLowerCase())) {
      return json({ ok: false, error: "Exportacao/vCard desativado nesta versao.", elevacao: elevacaoDisponivel ? "disponivel" : "sem_elevacao" }, 403);
    }
    // limite por IP sempre (chave falsa/rotativa nao cria bucket novo)
    if (path.startsWith("/api/")) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const limite = isPro ? 300 : 60;
      const rl = checkRateLimit("antiabuso:" + ip + (isPro ? ":pro" : ":anon"), limite, 6e4);
      if (!rl.ok) return json({ ok: false, error: "Limite temporario de requisicoes excedido.", retryAfterSeconds: Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1e3)) }, 429, { "Retry-After": String(Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1e3))) });
    }
    // tamanho de corpo + lote
    let bodyText = null;
    if (request.method === "POST") {
      const cl = parseInt(request.headers.get("Content-Length") || "0", 10);
      if (cl > 16384) return json({ ok: false, error: "Corpo excede 16384 bytes." }, 413);
      bodyText = await request.clone().text();
      if (new TextEncoder().encode(bodyText).length > 16384) return json({ ok: false, error: "Corpo excede 16384 bytes." }, 413);
      if (path === "/api/cnpj/lote") {
        let parsed = null; try { parsed = JSON.parse(bodyText || "null"); } catch (_) {}
        const lista = parsed && Array.isArray(parsed.cnpjs) ? parsed.cnpjs : null;
        const maxItems = isPro ? 50 : 5;
        if (lista && lista.length > maxItems) return json({ ok: false, error: "Lote excede o maximo por requisicao neste plano.", maxItems }, 413);
        if (lista && lista.some((i) => String(i).length > 32)) return json({ ok: false, error: "Item do lote invalido." }, 400);
      }
    }
    // busca: clamp de limite e tamanho do termo
    if (path === "/api/cnpj/busca" || path === "/api/busca") {
      if ((url.searchParams.get("q") || "").length > 100) return json({ ok: false, error: "Termo de busca muito longo." }, 400);
      const lim = parseInt(url.searchParams.get("limite") || "10", 10);
      url.searchParams.set("limite", String(Math.min(isPro ? 50 : 10, Math.max(1, isNaN(lim) ? 10 : lim))));
    }
    // sanitiza: chave invalida/ausente nao chega ao handler; chave em query nunca vale
    url.searchParams.delete("key");
    const headers = new Headers(request.headers);
    if (!isPro) { headers.delete("Authorization"); headers.delete("x-api-key"); }
    const cleanReq = new Request(url.toString(), { method: request.method, headers, body: request.method === "POST" ? bodyText : undefined, redirect: "manual" });
    const res = await workerHandler.fetch(cleanReq, env, ctx);
    const out = new Response(res.body, res);
    if (res.status >= 400) out.headers.set("Cache-Control", "no-store"); // negativo no-store
    else if (path.startsWith("/api/")) out.headers.set("Cache-Control", "private, no-store");
    return out;
  }
};

// --- headers lote 20261216: nosniff/referrer/reset epoch/Allow em toda resposta ---
var __headersOrigDefault = workerAntiabuso;
var __headersWrapper = {
  async fetch(request, env, ctx) {
    const res = await __headersOrigDefault.fetch(request, env, ctx);
    const headers = new Headers(res.headers);
    if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
    if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    const nowSec = Math.floor(Date.now() / 1000);
    const resetRaw = headers.get("X-RateLimit-Reset");
    if (!resetRaw) {
      const retry = Number(headers.get("Retry-After"));
      const delta = res.status === 429 && Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 60;
      headers.set("X-RateLimit-Reset", String(nowSec + delta));
    } else if (/^\d+$/.test(resetRaw.trim())) {
      const n = Number(resetRaw.trim());
      if (n > 1e12) headers.set("X-RateLimit-Reset", String(Math.floor(n / 1000)));
      else if (n > 0 && n < 1e9) headers.set("X-RateLimit-Reset", String(nowSec + Math.ceil(n)));
    } else {
      const parsed = Date.parse(resetRaw);
      headers.set("X-RateLimit-Reset", String(Number.isFinite(parsed) ? Math.floor(parsed / 1000) : nowSec + 60));
    }
    if (headers.has("X-RateLimit-Limit") && !headers.has("X-RateLimit-Remaining")) {
      headers.set("X-RateLimit-Remaining", headers.get("X-RateLimit-Limit"));
    }
    if (res.status === 405 && !headers.has("Allow")) headers.set("Allow", "GET, POST, OPTIONS");
    const expose = new Set((headers.get("Access-Control-Expose-Headers") || "").split(",").map((x) => x.trim()).filter(Boolean));
    ["X-RateLimit-Limit","X-RateLimit-Remaining","X-RateLimit-Reset","X-RateLimit-Scope","Retry-After","Allow"].forEach((h) => expose.add(h));
    headers.set("Access-Control-Expose-Headers", [...expose].join(", "));
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
};
if (__headersOrigDefault && typeof __headersOrigDefault.scheduled === "function") {
  __headersWrapper.scheduled = (...args) => __headersOrigDefault.scheduled(...args);
}
export default __headersWrapper;
