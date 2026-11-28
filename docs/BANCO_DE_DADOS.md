# Persistência da plataforma de recrutamento

O esquema SQLite é preparado por `initializeDatabase` em [server.js](../server.js). A inicialização ativa chaves estrangeiras na conexão e insere vagas de demonstração quando o catálogo está vazio.

| Tabela | Responsabilidade | Vínculo ou chave |
| --- | --- | --- |
| `users` | Cadastro e papel da conta. | Email único. |
| `jobs` | Dados da vaga. | Chave inteira própria. |
| `applications` | Candidatura com informações da vaga e estado inicial `em_analise`. | Referência ao usuário. Índice único em `userId` e `jobId`. |
| `saved_jobs` | Vagas salvas pelo candidato. | Chave composta e referências à vaga e ao usuário com exclusão em cascata. |
| `registration_requests` | Solicitações de verificação com expiração, próxima tentativa, contagem e estado de envio. | Email como chave e índice por expiração. |
| `revoked_tokens` | Revogações consultadas na autenticação. | Digest como chave e índice por expiração. |

O esquema de candidaturas preserva o título e a empresa recebidos no momento da inscrição. O índice único por usuário e vaga impede inscrição repetida. A referência à vaga em `saved_jobs` é uma restrição SQLite declarada. Em `applications`, `jobId` faz parte do índice de unicidade e a aplicação controla o vínculo.

Leia [registration.js](../registration.js) para acompanhar como verificação, fila e criação da conta usam o armazenamento. A [referência técnica](TECNICO.md) e o [guia de provisionamento](PROVISIONAMENTO.md) descrevem instalação, configuração e operação.
