# 🏢 CNPJ Pro — SDK & API de Consulta Cadastral de Empresas

> **API REST na Cloudflare para consulta cadastral de CNPJ, com cache em KV e fallback para a BrasilAPI. A consulta básica não exige chave de API.**

[![Status](https://img.shields.io/badge/Status-Cloudflare%20Edge%20API-success.svg)](#)
[![Latency](https://img.shields.io/badge/Latência-<30ms-cyan.svg)](#)
[![Auth](https://img.shields.io/badge/Auth-RFC%206750%20Bearer-orange.svg)](#)
[![License](https://img.shields.io/badge/License-MIT%20SDK-purple.svg)](LICENSE)

---

## ⚡ O que é o CNPJ Pro?

O **CNPJ Pro** é um microsserviço hospedado somente na **Cloudflare** (Workers na borda) que consulta dados cadastrais por meio de cache em KV e de fallback externo (BrasilAPI).

- **Linguagem:** SDK em JavaScript (Node.js 18+, navegador, Bun e Cloudflare Workers), com tipos TypeScript em `types/`; a API HTTP/JSON pode ser consumida de qualquer linguagem.
- **Estado atual:** a base mensal da Receita Federal está em restauração. Enquanto isso, a consulta se apoia no cache em KV e no fallback, sem promessa de cobertura total de empresas.

Criado para abastecer **ERPs, CRMs, sistemas de checkout, prevenção a fraudes e onboarding de clientes**, o CNPJ Pro evita que sua aplicação precise manter uma base cadastral grande localmente.

---

## 🔒 Modelo de Acesso

> [!IMPORTANT]
> **Este repositório contém o SDK (cliente JavaScript/TypeScript), os contratos de tipos e a documentação de integração.**
>
> A consulta básica na borda da Cloudflare **não exige chave de API** (com os limites e campos do acesso público). Uma chave (`x-api-key`), quando emitida, é opcional e serve para limites maiores e campos completos, conforme o plano aplicável. Nunca coloque uma chave real em código público ou neste README; use variável de ambiente no seu servidor.

---

## 🚀 Como Integrar em seu Projeto

### 1. Instalação

```bash
npm install cnpj-pro
```

*(Ou inclua `cnpj-pro.js` diretamente em seu projeto Node.js ou navegador)*.

### 2. Uso Rápido com o SDK

```javascript
import CnpjPro from 'cnpj-pro';

// Sem chave: consulta básica. Com chave opcional (no servidor, via ambiente):
// const cnpj = new CnpjPro({ apiKey: process.env.CNPJ_PRO_API_KEY });
const cnpj = new CnpjPro();

// 1. Consulta completa por CNPJ (com ou sem pontuação)
const empresa = await cnpj.consultar('48.916.772/0001-00');
console.log('Razão Social:', empresa.razaoSocial);
console.log('Situação Cadastral:', empresa.situacaoCadastral);
console.log('CNAE:', empresa.cnaePrincipalDescricao);
console.log('Sócios Administradores:', empresa.socios);

// 2. Validação instantânea de dígito verificador na máquina (sem gastar cota)
const valido = cnpj.validarDigito('48.916.772/0001-00');
console.log('Dígito é válido?', valido); // true

// 3. Formatação automática
console.log(cnpj.formatar('48916772000100')); // "48.916.772/0001-00"
```

---

## 🔑 Autenticação (opcional)

Nenhum cabeçalho de autenticação é necessário para a consulta básica. Quem tiver uma chave pode enviá-la para os limites do seu plano:

```http
x-api-key: <sua-chave>
```

---

## 📡 Endpoints da API

Base URL Oficial de Borda (Cloudflare Anycast):  
`https://cnpj-pro-api.maputo3.workers.dev`

### Exemplos Diretos com cURL:

```bash
# Consulta pública com dados mascarados (1 req/segundo)
curl -X GET "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/33000167000101"

# Consulta com chave opcional (limites/campos do plano aplicável); sem o header, vale o acesso público
curl -X GET "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/33000167000101"

# Validação instantânea de Dígito Verificador (<1ms)
curl -X GET "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/33000167000101/validar"

# Puxada ultraleve para Checkout (<200 bytes)
curl -X GET "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/33000167000101/resumo"
```

### 1. `GET /api/cnpj/:cnpj` (Cadastro Completo Enriquecido)
Retorna todos os dados cadastrais detalhados, porte, regime tributário, CNAE decodificado, endereço, sócios e o bloco de **Validação de Empresa Real (Score de Legitimidade)**:

> ℹ️ **Nota de Transparência:** Este índice **NÃO é um score de crédito financeiro/bancário**. Trata-se de uma métrica algorítmica proprietária que verifica a **autenticidade e consistência cadastral** (se a empresa é real, se está ATIVA na Receita Federal, seu tempo de mercado e se possui canais de contato e endereço completos para prevenção a empresas fantasmas/fraudes).

```json
"validacaoEmpresaReal": {
  "scoreLegitimidade": 890,
  "empresaAtiva": true,
  "tempoAtividadeAnos": 4,
  "statusLegitimidade": "ALTA_LEGITIMIDADE",
  "contatoVerificado": true,
  "enderecoCompleto": true
}
```

---

### 2. `GET /api/cnpj/:cnpj/resumo` (Puxada Ultraleve para Checkout)
Retorna payload ultraleve (< 200 bytes) com apenas os dados essenciais para preenchimento de formulário em **10ms**:
```json
{
  "ok": true,
  "data": {
    "cnpj": "48916772000100",
    "cnpjFormatado": "48.916.772/0001-00",
    "razaoSocial": "OZPRO ENTERPRISE TECNOLOGIA LTDA",
    "nomeFantasia": "OZPRO CLOUD",
    "tipo": "LTDA",
    "situacaoCadastral": "ATIVA",
    "anoFundacao": 2022,
    "cnae": "62.01-5/01",
    "cnaeDescricao": "Desenvolvimento de programas sob encomenda (SaaS)",
    "uf": "SP",
    "municipio": "SAO PAULO"
  }
}
```

---

### 3. `GET /api/cnpj/:cnpj/contato` (Puxada B2B, WhatsApp & Telemarketing)
Retorna dados de contato higienizados, identificação de celular e **link direto para WhatsApp**:
```json
{
  "ok": true,
  "data": {
    "cnpj": "48916772000100",
    "razaoSocial": "OZPRO ENTERPRISE TECNOLOGIA LTDA",
    "telefoneFormatado": "(11) 99682-6349",
    "whatsappProvavel": true,
    "whatsappLink": "https://wa.me/5511996826349",
    "email": "contato@ozpro.com.br",
    "enderecoCompleto": "AVENIDA PAULISTA, 1000 - BELA VISTA, SAO PAULO - SP, CEP 01310-100",
    "socios": [{ "nome": "CLEBERSON NOVAIS", "qualificacao": "49 - Sócio-Administrador" }]
  }
}
```

---

### 4. `GET /api/cnpj/:cnpj/socios` (Quadro Societário - QSA)
Retorna os sócios e administradores registrados:
```json
{
  "ok": true,
  "data": {
    "cnpj": "48916772000100",
    "razaoSocial": "OZPRO ENTERPRISE TECNOLOGIA LTDA",
    "totalSocios": 1,
    "socios": [{ "nome": "CLEBERSON NOVAIS", "qualificacao": "49 - Sócio-Administrador" }]
  }
}
```

---

### 5. `GET /api/cnpj/:cnpj/validar` (Validação & Ano de Fundação)
Valida os dígitos verificadores pelo algoritmo módulo 11 da Receita Federal e calcula o ano de fundação estimado sem gastar créditos.

---

### 6. `GET /api/cnpj/busca` (Busca Multi-Critério)
Busca prospectiva por Razão Social, CNAE, UF, Ano e Tipo Societário.

* **Filtros Disponíveis:**
  * `q` (string): Busca textual por nome ou sócio.
  * `tipo` (string): Filtrar por natureza societária (`MEI`, `LTDA`, `SA`, `INDIVIDUAL`).
  * `ano` (number): Filtrar por ano de abertura (ex: `ano=2015`).
  * `uf` (string): Sigla do estado (ex: `"SP"`, `"RJ"`, `"MG"`).
  * `cnae` (string): Código CNAE de atividade (ex: `"9511502"` para conserto de celular).
  * `comWhatsapp` (boolean): `true` para retornar apenas empresas com celular móvel.
  * `comTelefone` (boolean): `true` para retornar apenas empresas com telefone.
  * `comEmail` (boolean): `true` para retornar apenas empresas com e-mail cadastrado.
  * `puxada` (string): Formato do resultado (`completo`, `resumo` ou `contato`).
  * `limite` (number): Quantidade máxima de resultados (padrão: 20, máx: 100).

---

### 7. `POST /api/cnpj/lote` (Consulta em Lote - Batch)
Consulta somente os CNPJs enviados na requisição. O limite é de 50 itens por chamada no plano Pro e 5 no gratuito:
```json
// POST /api/cnpj/lote
{
  "cnpjs": ["33000167000101", "00000000000191"]
}
```
```bash
curl -X POST "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/lote" \
  -H "Content-Type: application/json" \
  -d '{"cnpjs":["33000167000101","00000000000191"]}'
```
Cada entrada recebe seu próprio resultado ou erro; itens não solicitados não são retornados. A resposta Pro contém os dados completos dos CNPJs pedidos; no plano gratuito, os campos sensíveis permanecem limitados.

O limitador atual conta requisições em memória por isolate da Cloudflare. Ele não é uma cota diária global e a capacidade real depende da distribuição dos Workers.

* **Formato da resposta (200 OK):**
```json
{
  "ok": true,
  "totalSolicitado": 2,
  "totalEncontrado": 1,
  "resultados": [
    { "cnpj": "33000167000101", "ok": false, "error": "Empresa não localizada." },
    { "cnpj": "00000000000191", "ok": false, "error": "CNPJ inválido: ..." }
  ]
}
```

---

### 8. `GET /api/cnpj/:cnpj/vcard` (Cartão de Contato .vcf)
Gera arquivo de contato oficial compatível com iPhone, Android e Outlook para adicionar o CNPJ e o WhatsApp na agenda em 1 clique.

---

## 💻 Exemplos em Outras Linguagens

### cURL

```bash
curl -X GET "https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/48916772000100" \
  -H "Accept: application/json"
```

### Python (`requests`)

```python
import requests

cnpj = "48916772000100"
url = f"https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/{cnpj}"
headers = {"Accept": "application/json"}  # chave opcional: {"x-api-key": "<sua-chave>"}

response = requests.get(url, headers=headers)
empresa = response.json().get("data")
print(f"Razão: {empresa['razaoSocial']} | Status: {empresa['situacaoCadastral']}")
```

### PHP

```php
<?php
$ch = curl_init("https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/48916772000100");
curl_setopt($ch, CURLOPT_HTTPHEADER, [
    "Accept: application/json" // chave opcional: "x-api-key: <sua-chave>"
]);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
$response = curl_exec($ch);
curl_close($ch);

$dados = json_decode($response, true);
echo $dados['data']['razaoSocial'];
?>
```

---

## 📄 Licença

O SDK e os exemplos deste repositório estão sob a licença [MIT](LICENSE).  
O serviço de API, cluster de borda e infraestrutura em nuvem são propriedades da **OZPro Enterprise Cloud**.
