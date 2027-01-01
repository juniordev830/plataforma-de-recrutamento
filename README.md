# Plataforma de Recrutamento

**Navegação** · [Funcionalidades da API](#funcionalidades-da-api) · [Tecnologias](#tecnologias) · [Requisitos](#requisitos) · [Código e estudo](docs/ENGENHARIA_REVERSA.md)

API e interface demonstrativa para conectar candidatos, empresas e recrutadores. O repositório combina um frontend HTML/CSS/JavaScript com uma API Node.js/Express e persistência SQLite.

> **Escopo da versão 1.0 (demonstração local):** cadastro e login, provisionamento de empresa pelo operador, publicação e busca de vagas, candidaturas, histórico, vagas salvas e exportação de dados próprios. Não é um serviço de recrutamento em produção; recuperação de senha, upload de currículos e painel de gestão de candidatos pela empresa ficam fora desta versão.

## Mapa de arquitetura

<!-- mapa-arquitetura: referencia-2026-12-17 -->

```mermaid
flowchart TD
    subgraph UI["Interface local"]
        Browser("Cadastro, vagas paginadas, candidaturas, exportação validada e sessão<br/>index.html")
        SavedState("Vagas salvas: estado confirmado<br/>busca e tipo local; bloqueio em falha")
    end
    subgraph HTTP["API Express"]
        Routes("Rotas, no-store, validação e paginação consistente<br/>server.js")
        Auth("Bearer e JWT<br/>bearer-auth.js · server.js")
        Limits("Limites de requisições<br/>rate-limits.js")
        Transport("Política de transporte<br/>transport-security.js")
        Seed("Inicialização e opção local<br/>database-paths.js · SEED_DEMO_JOBS")
    end
    subgraph Storage["Persistência e cadastro"]
        Registration("Confirmação de conta<br/>registration.js")
        DB("SQLite local<br/>users · jobs · applications<br/>saved_jobs · revoked_tokens<br/>registration_requests")
        Quotas("SQLite de cotas<br/>request_limits · HMAC")
    end
    subgraph Recovery["Recuperação offline (servidor parado)"]
        Backup("Validação e cópia privada · restauração fora do backup<br/>scripts/local_backup.py")
        Snapshot("Novo diretório<br/>bancos · manifesto SHA-256")
    end
    DB -->|origem sem links| Backup
    Quotas -->|origem sem links| Backup
    Backup -->|backup / restauração validada| Snapshot
    Snapshot -->|verify: valida sem copiar| Backup
    Browser -->|HTTP JSON · cabeçalhos de página| Routes
    Browser -->|vagas salvas| SavedState
    SavedState -->|consulta própria conta| Routes
    Routes -->|valida token| Auth
    Routes -->|aplica limites| Limits
    Limits -->|incremento atômico| Quotas
    Routes -->|verifica transporte| Transport
    Routes -->|cadastro| Registration
    Routes -->|consulta / grava| DB
    Seed -->|valida caminhos e inicializa| DB
    Seed -->|valida caminhos de cotas| Quotas
    classDef client fill:#DCECFB,stroke:#587B9A,color:#172C42
    classDef service fill:#DDF2E6,stroke:#498467,color:#193B2C
    classDef data fill:#FBE8D7,stroke:#A07146,color:#462D1A
    class Browser,SavedState client
    class Routes,Auth,Limits,Transport,Seed service
    class Registration,DB,Quotas,Snapshot data
    class Backup service
    style UI fill:#F0F7FD,stroke:#587B9A,color:#172C42,rx:12,ry:12
    style HTTP fill:#EFF8F2,stroke:#498467,color:#193B2C,rx:12,ry:12
    style Storage fill:#FFF4E8,stroke:#A07146,color:#462D1A,rx:12,ry:12
    style Recovery fill:#EFF8F2,stroke:#498467,color:#193B2C,rx:12,ry:12
    linkStyle default stroke:#51466e,stroke-width:2px
```

A [interface](index.html) chama as [rotas da API](server.js), que verificam
[autenticação](bearer-auth.js), [limites](rate-limits.js) e
[transporte](transport-security.js). A [confirmação de cadastro](registration.js)
é um fluxo separado do login. O SQLite mantém os registros localmente; a
paginação das candidaturas consulta somente a conta autenticada. A lista pública
valida os cabeçalhos de paginação antes de exibir os resultados. Consulte a
[estrutura do banco](docs/BANCO_DE_DADOS.md) e as
[decisões de arquitetura](docs/arquitetura.md). Não há implantação pública neste mapa.

## Funcionalidades da API

- Cadastro e autenticação de usuários com JWT.
- Hash de senhas versionado com SHA-256 e bcrypt; atualização de hashes legados no login.
- Consulta de vagas.
- Publicação de vagas por contas de empresa/recrutador.
- Candidaturas vinculadas ao usuário autenticado e a vagas existentes.
- Vagas salvas por candidato, com acesso restrito à própria conta.
- Endpoint de health check.
- Testes automatizados de comportamento e segurança básica.

## Tecnologias

- Node.js e Express
- SQLite (`@vscode/sqlite3`)
- JSON Web Tokens (`jsonwebtoken`)
- `bcryptjs`
- Node.js Test Runner (`node:test`)
- HTML, CSS e JavaScript no frontend

## Requisitos

- Node.js 22 ou superior
- Python 3 e ferramentas de compilação C/C++ para instalar o driver SQLite. No Windows, use o Visual Studio Build Tools com o suporte a C++.
- npm

## Instalação local

```bash
git clone https://github.com/juniordev830/plataforma-de-recrutamento.git
cd plataforma-de-recrutamento
npm ci
```

Crie seu arquivo `.env` a partir do exemplo:

```bash
cp .env.example .env
```

No Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Defina `JWT_SECRET` como um valor aleatório com pelo menos 32 caracteres. Não publique o `.env` nem reutilize uma chave de produção em testes.

Inicie o servidor:

```bash
npm start
```

A API e a interface servida pelo Express ficam, por padrão, em `http://localhost:3001`.

## Testes e validação

```bash
npm test
node --check server.js
```

Para testar o fluxo no Chromium, execute `npx playwright install chromium` e `npm run test:e2e`. O teste cria uma vaga pela API de empresa e, pela interface, verifica o cadastro, a busca, as vagas salvas, a candidatura e o histórico.

Os testes usam um banco SQLite temporário e não devem alterar seu banco local. Os testes de backup exigem Python 3.11+ (configure `PYTHON` se necessário). Consulte [backup e recuperação local](docs/BACKUP_LOCAL.md) para criar cópias offline dos dois bancos sem substituir arquivos existentes. `python3 scripts/local_backup.py verify DIRETORIO_BACKUP` valida a integridade sem criar/restaurar arquivos; exige manifesto JSON inequívoco e versão inteira 1. A inicialização verifica os destinos dos dois bancos e dos arquivos auxiliares SQLite antes de abrir conexões: recusa nomes sobrepostos, links simbólicos, múltiplos links físicos e arquivos especiais. O modo `:memory:` não é aceito nesta configuração persistente (não será convertido em arquivo). Use diretórios privados existentes e confiáveis para caminhos personalizados; a inspeção não é atômica com a abertura. No Unix, os novos arquivos SQLite têm permissões privadas; revise permissões de dados legados e ACLs no Windows. O destino de restauração deve ficar fora do diretório de backup, inclusive quando acessado por um alias de caminho. O backup/restore também recusa bancos e manifestos com múltiplos links físicos ou links simbólicos e bancos sem as colunas mínimas exigidas; não criptografa os dados.

## Endpoints

| Método | Rota | Acesso | Finalidade |
|---|---|---|---|
| GET | `/api/health` | Público | Verificar se a API está ativa |
| POST | `/api/register` | Público | Criar conta |
| POST | `/api/login` | Público | Autenticar usuário |
| GET | `/api/jobs` | Público | Listar vagas |
| POST | `/api/jobs` | Empresa/recrutador | Publicar vaga |
| GET | `/api/saved-jobs` | Candidato | Listar suas vagas salvas, com paginação opcional |
| PUT | `/api/saved-jobs/{jobId}` | Candidato | Salvar uma vaga |
| DELETE | `/api/saved-jobs/{jobId}` | Candidato | Remover uma vaga salva |
| POST | `/api/applications` | Candidato | Candidatar-se usando `jobId` |
| GET | `/api/applications` | Candidato | Listar suas candidaturas |
| POST | `/api/logout` | Autenticado | Revogar o token apresentado |
| GET | `/api/privacy/export` | Candidato | Exportar dados próprios em páginas |

Para os endpoints protegidos, envie `Authorization: Bearer <token>`. Os formatos completos estão em [`docs/TECNICO.md`](docs/TECNICO.md). O nome do esquema Bearer não diferencia maiúsculas de minúsculas e admite um ou mais espaços antes do token; envie apenas um cabeçalho Authorization e um token, sem vírgulas ou espaços internos.

Para buscar vagas, use os filtros opcionais `q` e `type` em `GET /api/jobs`. Por exemplo, `/api/jobs?q=remoto&type=fulltime` combina o texto com o tipo de contrato. A busca verifica título, empresa e localização. Os tipos aceitos são `fulltime`, `parttime`, `contract`, `internship` e `temporary`.

Na API, use `sort=oldest` para consultar as vagas mais antigas primeiro.
O padrão `sort=newest` mantém as publicações mais recentes primeiro.
A ordem é aplicada antes da paginação, sem alterar os filtros. A consulta de vagas obtém o total e a página em uma única leitura SQLite, inclusive em páginas vazias. Requisições separadas podem observar publicações novas; não há snapshot entre páginas.

A página inicial também oferece busca por cargo, empresa ou local e filtro por
tipo de contrato, em páginas de 50 vagas. **Anterior** e **Próxima** mantêm os
filtros ativos; o intervalo exibido e o total vêm dos cabeçalhos da API. A troca
de página mantém o foco no resumo dos resultados. Uma nova busca ou **Limpar**
volta à primeira página; **Atualizar vagas** ou **Tentar novamente** conserva a
página solicitada. Se ela deixar de existir, a lista retorna à primeira página.
O deslocamento máximo da API é 100.000; refine a busca se chegar a esse limite.
A busca consulta
as vagas cadastradas neste projeto; ela não reúne vagas de outras plataformas.
No modo local, a inicialização com catálogo vazio insere quatro vagas demonstrativas
em uma única operação SQLite; elas não representam oportunidades reais verificadas.
Defina `SEED_DEMO_JOBS=false` para iniciar uma instalação local sem exemplos.
Em `NODE_ENV=production`, a criação de exemplos é desativada obrigatoriamente e
`SEED_DEMO_JOBS=true` é rejeitado antes de abrir o banco. A opção não apaga vagas
existentes: uma instalação de demonstração não deve ser reaproveitada como base
de produção sem revisão de dados. Use um banco novo para dados reais.

Após entrar como candidato, use **Salvar vaga** e acesse **Vagas salvas**. Use a busca por cargo, empresa ou local para filtrar somente as vagas da sua lista, sem distinguir acentos ou maiúsculas. Combine a busca com o tipo de contrato (por exemplo, estágio). Limpar filtros restaura a lista completa. A filtragem ocorre no navegador, não envia o termo à API nem altera os favoritos, mostra a quantidade de resultados e é limpa ao sair da conta. Durante atualização ou falha, os controles ficam indisponíveis até uma consulta bem-sucedida.
Clientes da API podem consultar `/api/saved-jobs?limit=20&offset=0` (limite 1–100, deslocamento 0–100.000). O total privado da conta e os limites vêm dos cabeçalhos X-Total-Count, X-Page-Limit e X-Page-Offset, inclusive quando a página está vazia. A ordem usa data de salvamento decrescente e ID da vaga decrescente para desempate. Cada página e seu total compartilham uma leitura SQLite, mas entre requisições a lista pode mudar. Sem parâmetros, a listagem permanece completa para a interface existente.
As vagas ficam vinculadas à conta no banco SQLite da aplicação; sair do
navegador não as apaga. Para acessá-las em outro dispositivo, é preciso
conectar-se à mesma instalação da aplicação e entrar na mesma conta. Se a consulta de vagas salvas falhar ou a confirmação de salvar/remover se perder (mesmo que a gravação tenha ocorrido), a interface bloqueia salvar/remover até uma nova consulta bem-sucedida pelo botão **Vagas salvas**. O erro aparece nessa seção; a confirmação de uma alteração já gravada continua visível na lista principal.

## Segurança implementada na API

- A aplicação exige `JWT_SECRET` configurado com pelo menos 32 caracteres.
- Tokens têm expiração e validação de emissor/audiência. Cada requisição autenticada deve enviar um único cabeçalho Authorization Bearer.
- Senhas têm comprimento validado e são armazenadas com hash bcrypt.
- Tipos de conta e entradas de vagas são validados no servidor. A publicação recusa título, local, descrição e campos textuais fornecidos sem conteúdo gráfico, Unicode malformado ou controles de apresentação proibidos; letras RTL, acentos e emojis válidos permanecem disponíveis. A descrição permite tabulação e quebras de linha. A prévia automática mantém até 120 unidades UTF-16 sem cortar um par substituto nem ficar invisível devido ao prefixo; a descrição completa permanece intacta.
- A empresa da vaga e os dados de candidatura são derivados da identidade autenticada, não confiados ao corpo enviado pelo cliente.
- Candidaturas repetidas para a mesma vaga são impedidas por índice único.
- Corpo de requisição limitado, origens CORS configuráveis, CSP baseada nos hashes dos blocos da interface e respostas da API com `Cache-Control: no-store`, inclusive erros e variantes de maiúsculas/minúsculas do prefixo `/api`.
- Cotas persistidas em SQLite; consulte [limites e condições](docs/RATE_LIMITING.md).
- Token em memória no navegador (recarregar exige novo login); logout revoga a sessão apresentada. Ao sair ou expirar a sessão, a interface limpa os campos de acesso e descarta respostas pendentes de exportação, sem bloquear o download da conta seguinte. Páginas de exportação com cursor repetido ou inválido, perfil incompatível ou coleções fora do formato esperado são recusadas, sem gerar download parcial. Arquivos já baixados e dados armazenados pelo gerenciador de senhas do navegador não são apagados.
- Em modo de cadastro verificado, confirmação por e-mail depende de SMTP configurado. Não envie dados reais durante os testes.

Estas medidas melhoram a segurança básica, mas não representam uma auditoria completa nem tornam o sistema automaticamente pronto para produção.

## Estrutura

```text
server.js                       # API Express e acesso SQLite
bearer-auth.js                  # Leitura do cabeçalho de autenticação
index.html                      # Interface HTML, CSS e JavaScript integrados
package.json                    # Dependências e comandos
.env.example                    # Modelo de configuração
docs/                           # Documentação de arquitetura, uso e API
tests/api.test.js               # Testes da API
tests/frontend.test.js          # Testes da interface
tests/documentation.test.js     # Consistência dos caminhos documentados
.github/workflows/ci.yml       # Testes e auditoria de dependências
.github/workflows/interface-chrome.yml # Validação visual Chrome (PR de interface)
```

## Guia de uso atualizado

O passo a passo da aplicação atual está em [`docs/guia-de-uso.md`](docs/guia-de-uso.md), incluindo instalação, cadastro de candidatos, busca, vagas salvas, candidaturas e diagnóstico de erros HTTP 401/403. A interface depende do servidor Express; não basta abrir `index.html` como arquivo local.

## Operação local e testes

| Comando | Finalidade |
| --- | --- |
| `npm ci` | Instalar dependências conforme o lockfile |
| `npm start` | Executar `server.js` |
| `npm run dev` | Executar com reinício automático em alterações |
| `npm test` | Executar os testes Node em `tests/*.test.js` |
| `npm run test:e2e` | Executar os testes de navegador Playwright, após preparar seus navegadores |

O cadastro público cria candidatos. Para provisionar uma empresa, siga o [procedimento de provisionamento](docs/PROVISIONAMENTO.md) com acesso ao servidor e à mesma configuração de banco. Após a promoção, é necessário autenticar-se novamente para obter o novo papel no token. Não publique dados reais de candidatos ou credenciais nos logs de teste.

Para depurar alterações, consulte também a [arquitetura](docs/arquitetura.md) e a [documentação técnica](docs/TECNICO.md).

## Auditoria técnica

Consulte [`docs/AUDITORIA_E_PLANO_DE_MELHORIAS.md`](docs/AUDITORIA_E_PLANO_DE_MELHORIAS.md) para os achados iniciais, prioridades e verificações pendentes. O relatório preserva o diagnóstico histórico; a atualização de situação ao início do documento distingue correções já implementadas de pendências de produção.

## Próximas melhorias

- Implementar recuperação de senha e avaliar ciclo de vida de sessões para uso público.
- Avaliar rate limiting global para réplicas em hosts distintos (o SQLite local já compartilha cotas entre processos no mesmo arquivo).
- Criar testes de integração para todos os endpoints e cenários de erro.
- Documentar OpenAPI/Swagger e adicionar migrações de banco.
- Implementar um painel de recrutador para acompanhar candidaturas às vagas da própria empresa.
- Separar configuração e persistência em módulos e avaliar PostgreSQL para implantação.

## Autor

João Junior — estudante de Engenharia de Software, construindo projetos práticos de backend e aplicações web.

GitHub: https://github.com/juniordev830

## Validação e manutenção

Para revisar alterações neste projeto, consulte o [guia técnico de validação](docs/GUIA_DE_VALIDACAO.md), com comandos, cenários de regressão e próximos incrementos.

## Código e roteiro de estudo

Como testaria o caso em que a conta é aceita, mas a entrega da mensagem precisa ser reagendada? O [guia de engenharia reversa](docs/ENGENHARIA_REVERSA.md) reúne o mapa dos módulos e uma pergunta técnica baseada no projeto.

Mantido por [João Junior](https://github.com/juniordev830).

### Paginação das próprias candidaturas

`GET /api/applications?limit=20&offset=0`, autenticado como candidato, retorna apenas candidaturas da conta, na ordem decrescente de ID, com cabeçalhos `X-Total-Count`, `X-Page-Limit` e `X-Page-Offset`. Aceita limite de 1 a 100 e deslocamento de 0 a 100000; se só um parâmetro for informado, os padrões são 50 e 0. A contagem e a página pertencem à mesma leitura SQLite, inclusive quando a página está vazia. Sem os parâmetros, a listagem legada permanece intacta.

## Licença e distribuição

O metadado `package.json` indica MIT, mas não há um arquivo LICENSE versionado.
Confirme o texto de licença e os direitos sobre os recursos antes de redistribuir
comercialmente. A versão local demonstrativa não certifica prontidão de produção.

## Pacote de fontes e reversão local

Em um checkout Git da revisão desejada, use Python 3 e Git para produzir dois
arquivos de fontes idênticos (nome contém a versão de `package.json` e 12
caracteres do commit):

```bash
mkdir -p /tmp/recrutamento-pacote
python3 scripts/package_source.py /tmp/recrutamento-pacote
sha256sum /tmp/recrutamento-pacote/*.tar.gz
```

O manifesto explícito inclui apenas código, configuração de exemplo, lockfile,
documentação e testes. Não inclui `.git`, `.env`, bancos SQLite, dependências
instaladas ou artefatos locais. O empacotador lê exclusivamente o commit
atual, não alterações ainda não commitadas, e recusa substituir um arquivo
de saída existente. A CI compara duas gerações e executa os testes a partir
da extração limpa, incluindo a interface em Chromium. Não há publicação
automática.

Extraia em uma pasta nova, execute `npm ci`, configure um novo segredo
local e siga as instruções de instalação acima. Para reversão de código,
use o pacote de uma revisão anteriormente validada numa pasta separada.
Antes de reutilizar dados, pare a aplicação, faça backup conforme
[BACKUP_LOCAL.md](docs/BACKUP_LOCAL.md) e valide a restauração em uma cópia
isolada: a troca de código não reverte automaticamente o esquema ou os
registros. O pacote não inclui dados pessoais. A distribuição comercial
depende da confirmação dos direitos autorais e licenças das dependências;
o campo MIT no manifesto não substitui essa verificação.
