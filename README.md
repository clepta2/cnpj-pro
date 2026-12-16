# CNPJ Pro — API e SDK de consulta cadastral

[![CI](https://github.com/clepta2/cnpj-pro/actions/workflows/ci.yml/badge.svg)](https://github.com/clepta2/cnpj-pro/actions/workflows/ci.yml)
[![JavaScript](https://img.shields.io/badge/JavaScript-ES%20Modules-yellow.svg)](#)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange.svg)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-purple.svg)](LICENSE)

API pública de consulta cadastral de CNPJ em **JavaScript no Cloudflare Workers**, com SDK JavaScript neste repositório.

- **Host:** `https://cnpj-pro-api.maputo3.workers.dev`
- **Chave:** não é obrigatória para a leitura pública.
- **Proteção:** limite antiabuso por IP/cache; métodos de escrita são recusados.
- **Fonte atual:** cache RAM/KV quando populado e fallback externo dentro da própria API. A base própria completa da Receita ainda não está implementada; o endpoint `/health` declara o estado atual da base.

> Não envie chave na query string. Chave falsa ou inventada não eleva limite nem libera campos mascarados.

## Uso rápido

Validação de dígito verificador:

```bash
curl "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/00000000000191/validar"
```

Consulta cadastral:

```bash
curl "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/00000000000191"
```

SDK local:

```javascript
import CnpjPro from './cnpj-pro.js';

const cnpj = new CnpjPro();
const valido = cnpj.validarDigito('00.000.000/0001-91');
const formatado = cnpj.formatar('00000000000191');
const empresa = await cnpj.consultar('00.000.000/0001-91');
```

## Rotas principais

| Método | Rota | Descrição |
| --- | --- | --- |
| GET | `/health` | Estado do serviço e da base |
| GET | `/api/cnpj/:cnpj` | Consulta cadastral |
| GET | `/api/cnpj/:cnpj/resumo` | Resumo cadastral |
| GET | `/api/cnpj/:cnpj/contato` | Contato quando disponível na fonte |
| GET | `/api/cnpj/:cnpj/socios` | Quadro societário quando disponível na fonte |
| GET | `/api/cnpj/:cnpj/validar` | Validação do dígito verificador |
| GET | `/api/cnpj/:cnpj/vcard` | Cartão de contato |
| GET | `/api/cnpj/busca` | Busca cadastral |
| POST | `/api/cnpj/lote` | Consulta em lote dos CNPJs enviados |

Campos de contato podem vir mascarados ou ausentes conforme a fonte e a proteção antiabuso. Respostas de rotas especializadas que dependem de fonte ainda não integrada devem ser tratadas pelo código de status retornado, sem presumir dado fabricado.

## Testes

```bash
npm test
```

## Licença

[MIT](LICENSE) © 2026 clepta2.
