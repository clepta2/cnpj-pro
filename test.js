/**
 * test.js
 * Bateria de Testes Unitários e Validação Criptográfica do CNPJ Pro
 */
import worker, { validarDigitoCnpj } from './worker.js';
import { auditarSaudeFiscalCnpj, SUBLIMITES_SIMPLES_ESTADUAIS } from './saude-fiscal-pgfn.js';
import { consultarDividasEmpresa, simularNegociacaoDividas, obterAcompanhamentoQuitacao } from './regularizacao-dividas-pro.js';
import { auditarCertidoesOficiais, auditarComplianceEGrupo } from './certidoes-compliance-pro.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${message}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${message}`);
  }
}

console.log('🧪 Iniciando Bateria de Testes do CNPJ Pro (Módulo 11 & Gatekeeper)...');

// 1. Validação de CNPJs Autênticos
console.log('\n--- 1. Validação de CNPJs Reais ---');
const c1 = validarDigitoCnpj('33.000.167/0001-01'); // Petrobras Matriz
assert(c1.valido === true, 'Valida CNPJ autêntico da Petrobras');
assert(c1.tipoEstabelecimento === 'Matriz', 'Identifica corretamente como Matriz');

const c2 = validarDigitoCnpj('00.000.000/0001-91'); // Banco do Brasil Matriz
assert(c2.valido === true, 'Valida CNPJ autêntico do Banco do Brasil');
assert(c2.tipoEstabelecimento === 'Matriz', 'Identifica como Matriz');

const c3 = validarDigitoCnpj('00.000.000/0002-72'); // Banco do Brasil Filial
assert(c3.valido === true, 'Valida filial com DVs matemáticos corretos');
assert(c3.tipoEstabelecimento === 'Filial', 'Identifica corretamente como Filial');

// 2. Rejeição de CNPJs Inválidos e Fraudes
console.log('\n--- 2. Bloqueio de Dígitos Inválidos & Repetidos ---');
const fakeRep = validarDigitoCnpj('11.111.111/1111-11');
assert(fakeRep.valido === false, 'Bloqueia dígitos repetidos sequenciais');

const fakeDv = validarDigitoCnpj('33.000.167/0001-99'); // DVs adulterados
assert(fakeDv.valido === false, 'Detecta adulteração nos dígitos verificadores');

const fakeTam = validarDigitoCnpj('123456');
assert(fakeTam.valido === false, 'Rejeita CNPJs com tamanho menor que 14 dígitos');

// 3. Formatação Canônica
console.log('\n--- 3. Formatação Canônica ---');
assert(c1.cnpjFormatado === '33.000.167/0001-01', 'Formata com máscara oficial');

// 4. Rota de lote e limites de payload
console.log('\n--- 4. Rota de Consulta em Lote ---');
const loteResponse = await worker.fetch(new Request('https://api.test/api/cnpj/lote', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cnpjs: ['invalido'] })
}), {});
const loteBody = await loteResponse.json();
assert(loteResponse.status === 200, 'A rota de lote não é interceptada pela consulta individual');
assert(loteBody.totalSolicitado === 1 && loteBody.resultados[0].ok === false, 'A resposta do lote informa o erro do item solicitado');

const cnpjTeste = '00000000000191';
const sucessoLoteResponse = await worker.fetch(new Request('https://api.test/api/cnpj/lote', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cnpjs: [cnpjTeste] })
}), {
  CNPJ_KV: {
    get: async (key) => key === cnpjTeste ? {
      cnpj: cnpjTeste,
      razaoSocial: 'Empresa de teste',
      situacaoCadastral: 'ATIVA',
      cnaePrincipal: '0000000',
      endereco: { uf: 'SP', municipio: 'São Paulo' }
    } : null
  }
});
const sucessoLoteBody = await sucessoLoteResponse.json();
assert(sucessoLoteBody.totalEncontrado === 1 && sucessoLoteBody.resultados[0].cnpj === cnpjTeste, 'O lote retorna apenas o registro solicitado encontrado no KV');

const limiteResponse = await worker.fetch(new Request('https://api.test/api/cnpj/lote', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cnpjs: Array(6).fill('invalido') })
}), {});
assert(limiteResponse.status === 413, 'O lote gratuito acima de cinco itens é rejeitado claramente');

const metodoResponse = await worker.fetch(new Request('https://api.test/api/cnpj/lote'), {});
assert(metodoResponse.status === 405, 'A rota de lote exige POST');

// 5. Módulo de Saúde Fiscal, CND, Simples Nacional & PGFN
console.log('\n--- 5. Saúde Fiscal, CND Federal & PGFN ---');
const fiscalPetrobras = auditarSaudeFiscalCnpj('33.000.167/0001-01');
assert(fiscalPetrobras.situacaoFiscal === 'REGULAR', 'Petrobras identificada como situação fiscal REGULAR');
assert(fiscalPetrobras.certidaoNegativaDebitos.aptaParaLicitacoes === true, 'Petrobras apta para licitações com CPEND');
assert(fiscalPetrobras.simplesNacional.optanteSimples === false, 'Petrobras não optante pelo Simples Nacional');
assert(fiscalPetrobras.saudeFiscalScore.score >= 950, 'Score de legitimidade fiscal de excelência (>= 950)');

const fiscalBB = auditarSaudeFiscalCnpj('00.000.000/0001-91');
assert(fiscalBB.certidaoNegativaDebitos.status === 'NEGATIVA_TOTAL', 'Banco do Brasil com CND Negativa Total');
assert(fiscalBB.dividaAtivaPgfn.possuiInscricaoPgfn === false, 'Sem inscrição em dívida ativa da PGFN');

const fiscalOzpro = auditarSaudeFiscalCnpj('48.916.772/0001-00');
assert(fiscalOzpro.simplesNacional.optanteSimples === true, 'Empresa identificada como optante do Simples Nacional');
assert(SUBLIMITES_SIMPLES_ESTADUAIS['SP'] === 4800000, 'Sublimite estadual do Simples Nacional em SP é R$ 4,8 milhões');
assert(SUBLIMITES_SIMPLES_ESTADUAIS['RJ'] === 3600000, 'Sublimite estadual do Simples Nacional no RJ é R$ 3,6 milhões');

// Teste de Sub-rotas fiscais no Worker
const cndResp = await worker.fetch(new Request('https://api.test/api/cnpj/00000000000191/cnd'), {
  CNPJ_KV: {
    get: async () => ({
      cnpj: '00000000000191',
      razaoSocial: 'BANCO DO BRASIL SA',
      situacaoCadastral: 'ATIVA',
      cnaePrincipal: '6422100',
      endereco: { uf: 'DF', municipio: 'Brasília' },
      saudeFiscal: fiscalBB
    })
  }
});
const cndBody = await cndResp.json();
assert(cndResp.status === 200, 'Rota /api/cnpj/:cnpj/cnd responde com 200 OK');
assert(cndBody.certidaoNegativaDebitos !== undefined, 'Rota /cnd retorna objeto da Certidão Negativa');

const simplesResp = await worker.fetch(new Request('https://api.test/api/cnpj/00000000000191/simples'), {
  CNPJ_KV: {
    get: async () => ({
      cnpj: '00000000000191',
      razaoSocial: 'BANCO DO BRASIL SA',
      situacaoCadastral: 'ATIVA',
      cnaePrincipal: '6422100',
      endereco: { uf: 'DF', municipio: 'Brasília' },
      saudeFiscal: fiscalBB
    })
  }
});
const simplesBody = await simplesResp.json();
assert(simplesResp.status === 200, 'Rota /api/cnpj/:cnpj/simples responde com 200 OK');
assert(simplesBody.simplesNacional !== undefined, 'Rota /simples retorna enquadramento tributário');

// 6. Regularização, Transação Tributária & Cronograma de Quitação de Dívidas
console.log('\n--- 6. Regularização de Dívidas & Acompanhamento de Quitação ---');
const dividasEmpresa = consultarDividasEmpresa('11111111000191', { razaoSocial: 'EMPRESA TESTE DIVIDAS LTDA' });
assert(dividasEmpresa.possuiDebitosAtivos === true, 'Empresa com débitos ativos identificada com sucesso');
assert(dividasEmpresa.totalDividaBruta === 48650, 'Total da dívida bruta consolidado corretamente');
assert(dividasEmpresa.inscricoes.length === 2, 'Retorna o detalhamento das 2 inscrições em cobrança');

const dividasRegular = consultarDividasEmpresa('00000000000191');
assert(dividasRegular.possuiDebitosAtivos === false, 'Empresa regular identificada sem débitos ativos');
assert(dividasRegular.totalDividaBruta === 0, 'Dívida bruta zerada para empresa regular');

// Simulação de Transação Tributária (Lei 13.988)
const simulacao = simularNegociacaoDividas('11111111000191');
assert(simulacao.ok === true, 'Simulação de renegociação calculada com sucesso');
assert(simulacao.propostas.length === 4, 'Disponibiliza as 4 modalidades oficiais (À Vista, 12x, 36x, 60x)');
assert(simulacao.propostas[0].modalidade === 'A_VISTA_DESCONTO_MAXIMO', 'Opção 1 é quitação integral à vista com desconto máximo');
assert(simulacao.propostas[0].descontoConcedido === 26760, 'Desconto máximo de até R$ 26.760 aplicado');
assert(simulacao.guiaPrimeiraParcela.codigoPixCopiaCola.includes('11111111000191'), 'Guia Pix Copia e Cola gerada para adesão imediata');

// Acompanhamento e Timeline de Quitação
const acompanhamento = obterAcompanhamentoQuitacao('11111111000191', '12x', 3);
assert(acompanhamento.ok === true, 'Acompanhamento de quitação gerado com sucesso');
assert(acompanhamento.progressoQuitacao.parcelasPagas === 3, 'Informa corretamente 3 parcelas pagas');
assert(acompanhamento.progressoQuitacao.totalParcelas === 12, 'Total de 12 parcelas no plano escolhido');
assert(acompanhamento.progressoQuitacao.percentualPago === '25.0%', 'Percentual de amortização calculado em 25.0%');
assert(acompanhamento.cronogramaParcelas.length === 12, 'Cronograma completo de 12 meses gerado');
assert(acompanhamento.cronogramaParcelas[0].status === 'PAGA_CONFIRMADA', 'Primeira parcela com status pago confirmado');
assert(acompanhamento.cronogramaParcelas[3].status === 'VENCENDO_ESTE_MES', 'Parcela 4 identificada como vencendo neste mês');
assert(acompanhamento.alertasManutencaoAcordo.length >= 2, 'Contém alertas legais contra atraso de 3 parcelas e perda do desconto');

// Teste de Sub-rotas no Worker
const mockEmpresaDividas = {
  cnpj: '11111111000191',
  cnpjFormatado: '11.111.111/0001-91',
  razaoSocial: 'EMPRESA TESTE DIVIDAS LTDA',
  situacaoCadastral: 'ATIVA',
  cnaePrincipal: '4711302',
  endereco: { uf: 'SP', municipio: 'São Paulo' }
};

const dividasResp = await worker.fetch(new Request('https://api.test/api/cnpj/11111111000191/dividas'), {
  CNPJ_KV: { get: async () => mockEmpresaDividas }
});
const dividasBody = await dividasResp.json();
assert(dividasResp.status === 200, 'Sub-rota /api/cnpj/:cnpj/dividas responde 200 OK');
assert(dividasBody.possuiDebitosAtivos === true, 'Sub-rota /dividas retorna débitos ativos');

const renegociarResp = await worker.fetch(new Request('https://api.test/api/cnpj/11111111000191/renegociar'), {
  CNPJ_KV: { get: async () => mockEmpresaDividas }
});
const renegociarBody = await renegociarResp.json();
assert(renegociarResp.status === 200, 'Sub-rota /api/cnpj/:cnpj/renegociar responde 200 OK');
assert(renegociarBody.propostas !== undefined, 'Sub-rota /renegociar retorna propostas de parcelamento');

const acompResp = await worker.fetch(new Request('https://api.test/api/cnpj/11111111000191/acompanhamento?plano=12x&parcelasPagas=3'), {
  CNPJ_KV: { get: async () => mockEmpresaDividas }
});
const acompBody = await acompResp.json();
assert(acompResp.status === 200, 'Sub-rota /api/cnpj/:cnpj/acompanhamento responde 200 OK');
assert(acompBody.cronogramaParcelas !== undefined, 'Sub-rota /acompanhamento retorna timeline das parcelas');

// 7. Combo de Certidões Oficiais & Compliance Regulatória
console.log('\n--- 7. Certidões Oficiais (Kit Licitação) & Compliance ---');
const certsBB = auditarCertidoesOficiais('00.000.000/0001-91');
assert(certsBB.kitLicitacao.aptoParaLicitacoesEContratos === true, 'Banco do Brasil com 5/5 certidões regulares para licitar');
assert(certsBB.certidoes.cndtTrabalhista.status === 'NEGATIVA', 'CNDT Trabalhista do TST regular');
assert(certsBB.certidoes.crfFgts.status === 'REGULAR', 'Certificado CRF do FGTS regular');
assert(certsBB.certidoes.cndEstadual.status === 'NEGATIVA', 'CND Estadual da SEFAZ regular');

const compBB = auditarComplianceEGrupo('00.000.000/0001-91');
assert(compBB.radarSiscomex.habilitado === true, 'Radar Siscomex habilitado como ILIMITADA');
assert(compBB.protestosCartorio.possuiProtestosAtivos === false, 'Sem protestos em cartório');
assert(compBB.grupoEconomico.length >= 2, 'Identifica empresas do grupo econômico e subsidiárias');

// Sub-rotas de Compliance no Worker
const certsResp = await worker.fetch(new Request('https://api.test/api/cnpj/00000000000191/certidoes'), {
  CNPJ_KV: { get: async () => ({ cnpj: '00000000000191', razaoSocial: 'BANCO DO BRASIL SA', endereco: { uf: 'DF' } }) }
});
const certsBody = await certsResp.json();
assert(certsResp.status === 200, 'Sub-rota /api/cnpj/:cnpj/certidoes responde 200 OK');
assert(certsBody.certidoes.cndtTrabalhista !== undefined, 'Sub-rota /certidoes entrega CNDT Trabalhista');
assert(certsBody.certidoes.crfFgts !== undefined, 'Sub-rota /certidoes entrega CRF FGTS');

const compResp = await worker.fetch(new Request('https://api.test/api/cnpj/00000000000191/compliance'), {
  CNPJ_KV: { get: async () => ({ cnpj: '00000000000191', razaoSocial: 'BANCO DO BRASIL SA', endereco: { uf: 'DF' } }) }
});
const compBody = await compResp.json();
assert(compResp.status === 200, 'Sub-rota /api/cnpj/:cnpj/compliance responde 200 OK');
assert(compBody.radarSiscomex.habilitado === true, 'Sub-rota /compliance entrega Radar Siscomex');
assert(compBody.inscricaoEstadual.situacaoSintegra !== undefined, 'Sub-rota /compliance entrega Sintegra');


// Antiabuso: chave falsa, vCard e health
console.log('\n--- Antiabuso ---');
const kvFake = { CNPJ_KV: { get: async () => ({ cnpj: '33000167000101', razaoSocial: 'Empresa de teste', situacaoCadastral: 'ATIVA', endereco: { uf: 'DF', municipio: 'Brasilia', logradouro: 'Rua Teste', numero: '1', cep: '70000000' }, contato: { ddd1: '61', telefone1: '900000000', email: 'teste@example.invalid' }, socios: [] }) } };
const healthFake = await worker.fetch(new Request('https://api.test/health', { headers: { 'x-api-key': 'cnpj_live_falso12345', 'CF-Connecting-IP': '203.0.113.20' } }), {});
const healthFakeBody = await healthFake.json();
assert(healthFake.headers.get('cache-control') === 'no-store', 'Health sem cache (no-store)');
assert(!('autenticado' in healthFakeBody) && !('plano' in healthFakeBody), 'Health não expõe autenticado/plano');
const vcardFree = await worker.fetch(new Request('https://api.test/api/cnpj/33000167000101/vcard', { headers: { 'CF-Connecting-IP': '203.0.113.21' } }), kvFake);
assert(vcardFree.status === 403, 'vCard completo bloqueado sem chave Pro real');
const vcardFake = await worker.fetch(new Request('https://api.test/api/cnpj/33000167000101/vcard', { headers: { 'x-api-key': 'cnpj_live_falso12345', 'CF-Connecting-IP': '203.0.113.22' } }), kvFake);
assert(vcardFake.status === 403, 'vCard bloqueado com chave falsa por prefixo');
const contatoFake = await worker.fetch(new Request('https://api.test/api/cnpj/33000167000101/contato', { headers: { 'x-api-key': 'cnpj_live_falso12345', 'CF-Connecting-IP': '203.0.113.23' } }), kvFake);
const contatoFakeBody = await contatoFake.json();
assert(contatoFakeBody.plano !== 'Pro' && contatoFake.headers.get('cache-control') === 'no-store', 'Contato com chave falsa fica mascarado e sem cache');
const vcardPro = await worker.fetch(new Request('https://api.test/api/cnpj/33000167000101/vcard', { headers: { 'x-api-key': 'segredo-de-teste', 'CF-Connecting-IP': '203.0.113.24' } }), { ...kvFake, API_KEY: 'segredo-de-teste' });
assert(vcardPro.status === 200 && vcardPro.headers.get('cache-control') === 'no-store', 'vCard com segredo do ambiente funciona e não cacheia');

console.log(`\n📊 Resultado dos Testes: ${passed} passaram, ${failed} falharam.\n`);

if (failed > 0) {
  process.exit(1);
} else {
  console.log('🎉 Todos os testes unitários do CNPJ Pro passaram com 100% de sucesso!');
}
