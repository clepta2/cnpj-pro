# wrangler.toml equivalente ao vivo v18

Conferido em leitura (settings/bindings/observability/deployment) em
2026-12-15: Worker `cnpj-pro-api` v18
`b9b89a6a-3ae2-488d-ad6b-debdf6729123`, deployment
`3dc1bb52-b8c9-4cb0-9dbc-98ba6cee93cb` a 100%, conta maputo3, host
`cnpj-pro-api.maputo3.workers.dev`. Nenhum deploy foi feito neste lote.

## Vivo x repo (antes deste PR)

Ja batiam: `name`, `main = "worker.js"`, `compatibility_date = "2026-10-01"`,
`workers_dev = true`, binding KV `CNPJ_KV` (mesmo namespace) e as 5 vars
`plain_text` (`SERVICE_NAME`, `ENVIRONMENT`, `GITHUB_REPO`, `DOCS_URL`,
`API_VERSION`, mesmos valores).

Faltava declarar (risco de publicar do repo e regredir o vivo):

- `observability.redact_query_string = true` (so existia no vivo).
- Observability completa: `head_sampling_rate = 1`, logs
  `enabled/persist/invocation_logs = true` com rate 1, traces
  `enabled = false`, `persist = true`, rate 1.
- `preview_urls = true` (previews habilitados no vivo) e `logpush = false`.
- `compatibility_flags = []` explicito (vivo sem flags).

Removido: bloco R2 comentado. O vivo nao tem binding R2; nao redeclarar.

## Divergencias restantes / nao declaraveis aqui

- `usage_model = "standard"` e `placement = {}` no vivo sao o padrao atual;
  nao declarados para nao usar campo legado nem inventar placement.
- Sem rotas customizadas nem dominios no vivo (lista de dominios vazia):
  nada de `routes`/`route` no arquivo. So `workers.dev`.
- Sem `secret_text`, R2, D1, Durable Objects, queues, service bindings,
  `tail_consumers` ou tags no vivo: nada disso declarado. Chave nao e
  obrigatoria e nao ha elevacao por chave falsa/prefixo (comportamento do
  codigo, sincronizado no PR #4).
- O bundle vivo expoe handler nomeado alem do `fetch`; equivalencia de
  codigo e do PR #4, nao deste arquivo. Conferir antes de publicar.

## Ordem de merge e checklist pre-merge

1. PR #4 (`sync/vivo-v18`, codigo igual ao vivo) primeiro.
2. Este PR depois do #4 (arquivos disjuntos: `wrangler.toml` + este doc).
3. Depois README #2 e SDK #3. PR #1 antigo: refeito sobre o sync ou fechado.

Checklist, tudo antes de mergear/publicar:

- [ ] Confirmar Workers Builds/CI da conta maputo3 (hoje desconhecido):
      merge pode republicar o Worker se Builds estiver ligado ao `main`.
- [ ] Reconfirir que o vivo segue na v18/deployment acima; se mudou,
      atualizar este arquivo antes, nao publicar equivalencia velha.
- [ ] Equivalencia completa repo x vivo (codigo do #4 + este wrangler),
      incluindo `redact_query_string = true` pos-publicacao.
- [ ] Nao publicar do repo antes dos itens acima.

Rollback: fechar este PR e apagar a branch `fix/wrangler-vivo-v18`.
Nenhum deploy, DNS, rota, secret ou Worker vivo foi tocado neste lote.
