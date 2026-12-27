# Engenharia reversa e estudo — Plataforma de Recrutamento

## Objetivo e fluxo

Cadastro, verificação e relacionamento entre candidatos e empresas. Leia server.js para localizar as rotas e as consultas SQLite. A busca pública em index.html valida o total, limite e deslocamento da API antes de apresentar as páginas de vagas. registration.js separa a criação de conta, a verificação e a entrega em fila.

**Tecnologias identificadas** · JavaScript, Express, Node.js.

**Revisão de referência** · `4abc80c31071` e incremento de paginação do catálogo.

```mermaid
flowchart TD
    UI["Interface web · filtros e paginação"] -->|HTTP| API["server.js · Express"]
    API -->|vagas + cabeçalhos de página| UI
    API --> Data["SQLite"]
    API --> Register["registration.js · verificação"]
    Register --> Data
    Register --> Mail["Fila e entrega de mensagens"]
```

## Mapa do código

| Caminho | Papel de leitura | Símbolos selecionados |
| --- | --- | --- |
| [playwright.config.cjs](../playwright.config.cjs) | Implementação | — |
| [registration.js](../registration.js) | Implementação | `validDeliveryAddress`, `createMailer`, `createVerifiedRegistration`, `codeFor`, `enqueue`, `deliverOne`, `createAccount`, `startWorker` |
| [server.js](../server.js) | Implementação | `run`, `get`, `all`, `initializeDatabase`, `createToken`, `dummyHashForCost`, `passwordMaterial`, `hashPassword`, `verifyPassword` |
| [index.html](../index.html) | Marcação ou estilos da interface | `escapeHtml`, `setStatus`, `setJobsStatus`, `api`, `renderAccount`, `renderJobList`, `renderJobs`, `loadJobs`, `showJobPagination`, `refreshSavedViews`, `loadSavedJobs` |

## Configuração e referências

A [modelagem e persistência](BANCO_DE_DADOS.md) detalha as responsabilidades e os vínculos do sistema.

Ambiente e dependências: [package.json](../package.json).

Referências existentes: [docs/GUIA_DE_VALIDACAO.md](GUIA_DE_VALIDACAO.md), [docs/PROVISIONAMENTO.md](PROVISIONAMENTO.md), [docs/TECNICO.md](TECNICO.md), [docs/arquitetura.md](arquitetura.md).

## Roteiro de estudo e desenvolvimento

1. Comece pelo fluxo descrito acima e localize seus pontos de entrada no mapa. Acompanhe uma entrada válida até a transformação ou a resposta.
2. Abra um teste relacionado ao fluxo e descreva qual regra ele protege. Compare o tratamento esperado para entradas válidas, inválidas e nos limites.
3. Ao adicionar uma regra, determine qual módulo controla o dado e cubra o caso nesse nível. Em seguida, confira o efeito no comando, na API ou na interface de entrada.

**Pergunta de entrevista**

Como testaria o caso em que a conta é aceita, mas a entrega da mensagem precisa ser reagendada?

## Testes versionados

Arquivos para começar a leitura dos cenários de teste: [e2e/recruitment.spec.js](../e2e/recruitment.spec.js), [tests/api.test.js](../tests/api.test.js), [tests/documentation.test.js](../tests/documentation.test.js), [tests/frontend.test.js](../tests/frontend.test.js), [tests/verified-registration.test.js](../tests/verified-registration.test.js).

Os comandos e versões de runtime usados no CI ficam em [.github/workflows/ci.yml](../.github/workflows/ci.yml), [.github/workflows/interface-chrome.yml](../.github/workflows/interface-chrome.yml).

[Voltar ao README](../README.md).
