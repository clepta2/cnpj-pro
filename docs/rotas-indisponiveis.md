# Rotas indisponíveis nesta API (501)

Estado sincronizado com o Worker vivo v18. Sem fonte oficial, a API responde
indisponível em vez de dado gerado localmente:

- `GET /api/cnpj/busca` e `GET /api/busca` → **501** (sem fonte de busca).
- `GET /api/cnpj/:cnpj/sintegra` e `/ie` → **501**, `inscricaoEstadual: null`,
  `inscricaoMunicipal: null` (sem fonte SINTEGRA; a base não tem IE/IM).
- Sub-rotas `fiscal`, `cnd`, `simples`, `pgfn`, `divida-ativa`, `dividas`,
  `renegociar`, `acompanhamento`, `parcelamento`, `certidoes`,
  `kit-licitacao`, `compliance`, `grupo-economico`, `cndt`, `fgts`, `crf` e
  `protestos` → **501** (sem fonte oficial de certidões/débitos/protestos).
- Campo `saudeFiscal` continua presente na consulta/lote por compatibilidade,
  sempre `null`.
- `vcard`/export → **403** nesta versão.

Consulta cadastral, `resumo`, `contato`, `socios`, lote e `health` seguem
funcionando. Consulta básica sem chave obrigatória (mascarada); elevação só
com segredo exato do ambiente, nunca por prefixo de chave.
