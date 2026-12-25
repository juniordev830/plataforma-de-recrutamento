# Arquitetura da Plataforma de Recrutamento

## Visão geral

O repositório contém duas partes integradas no escopo demonstrativo local:

1. **Frontend estático:** páginas HTML, estilos CSS e interações JavaScript. Cadastro, login, perfil, vagas salvas e candidaturas consultam a API; o token fica em memória.
2. **API backend:** serviço Node.js/Express com SQLite, cadastro/login via JWT, publicação de vagas e candidaturas persistidas no banco.

A publicação de vagas depende da API e do provisionamento pelo operador; não existe painel de administração de recrutamento nesta versão.

## Componentes

### Frontend

- `index.html`: interface única com cadastro, login, vagas, perfil, candidaturas e vagas salvas.
- CSS e JavaScript incorporados em `index.html`: layout, filtros e renderização. A CSP autoriza os blocos por hash.

### Backend

- `server.js`: rotas Express, autenticação JWT, validação das entradas e operações de banco.
- `database-paths.js`: valida nomes distintos e arquivos regulares, sem links finais, para os bancos e seus sidecars antes de abrir conexões.
- SQLite: banco principal fora da raiz pública (padrão `~/.plataforma-de-recrutamento/database.sqlite`); cotas em SQLite separado.
- `bearer-auth.js`, `rate-limits.js`, `transport-security.js` e `registration.js`: token, cotas, transporte e confirmação de cadastro.
- `package.json`: dependências e comandos de execução/teste.
- `.env.example`: exemplo das variáveis de ambiente necessárias.

### Testes e automação

- `tests/api.test.js`: testes de integração da API usando um diretório temporário.
- `.github/workflows/ci.yml`: verifica sintaxe JavaScript e executa a suíte automatizada em pushes e pull requests.

## Modelo de dados

- **users:** identidade, e-mail único, hash de senha, papel e nome de empresa.
- **jobs:** vagas publicadas, empresa, localização, tipo e descrição.
- **applications:** candidatura associada ao usuário e à vaga, com cópia dos dados de exibição no momento da candidatura.
- **saved_jobs**, **revoked_tokens** e **registration_requests**: vagas salvas, revogação e confirmação de cadastro.
- **request_limits** (banco separado): cotas com chaves HMAC e expiração.

A API usa consultas SQL parametrizadas. O nome da empresa vem da conta autenticada e a candidatura usa a identidade do token e a vaga consultada no banco, evitando confiar em campos de identidade enviados pelo cliente.

## Fluxo de autenticação

1. O usuário envia os dados para `POST /api/register` ou `POST /api/login`.
2. A senha é armazenada como hash versionado (SHA-256 seguido de bcrypt); hashes legados elegíveis são atualizados no login. A senha original não é retornada.
3. A API emite JWT com expiração.
4. O cliente envia o token no cabeçalho `Authorization: Bearer <token>` para rotas protegidas.
5. A API valida assinatura, emissor, audiência, validade e revogação; consulta a conta atual para aplicar a regra de papel.

## Persistência

SQLite é utilizado para desenvolvimento local e demonstração. A inicialização insere exemplos em uma única instrução somente quando o catálogo local está vazio e `SEED_DEMO_JOBS` permite. Em produção, a criação de vagas fictícias é proibida; a opção não altera registros existentes. Antes de uma implantação com múltiplos processos ou alta disponibilidade, devem ser avaliados um banco gerenciado, migrações, backups e uma estratégia explícita de concorrência.

## Limitações atuais

- Não há recuperação de senha, upload de currículo nem painel empresarial de acompanhamento.
- A confirmação por e-mail exige SMTP configurado; o modo local não valida a posse do e-mail.
- Cotas persistem entre processos que usam o mesmo arquivo local; distribuição entre hosts, observabilidade estruturada e OpenAPI são futuras.
- A aplicação necessita de revisão de segurança e testes de implantação antes de uso em produção.

## Comandos de desenvolvimento

```bash
npm ci
npm start
npm test
node --check server.js
```
