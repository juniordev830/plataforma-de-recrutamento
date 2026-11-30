# Controle de abuso de requisições

As cotas são persistidas em um SQLite separado (`RATE_LIMIT_DATABASE_PATH`, padrão: arquivo principal com sufixo `.limits`). Incrementos são atômicos, com contadores compartilhados entre processos que abrem o mesmo arquivo em disco local. Reiniciar uma instância não zera a proteção. Este armazenamento não foi homologado em sistemas de arquivos de rede ou entre hosts distintos: use Redis/gateway global antes de distribuir réplicas entre hosts.

| Escopo | Limite | Janela |
| --- | ---: | --- |
| API por IP | 600 | 1 minuto |
| Login + cadastro por IP | 20 | 15 minutos |
| Login por conta normalizada | 10 | 15 minutos |
| Cadastro por conta normalizada | 8 | 15 minutos |
| Pesquisa/listagem de vagas por IP | 120 | 1 minuto |
| API por usuário autenticado | 120 | 1 minuto |
| Escritas por usuário | 30 | 1 minuto |
| Exportação de dados por usuário | 3 | 15 minutos |

São janelas fixas: uma rajada próxima à fronteira pode consumir duas cotas em intervalo curto. As cotas específicas são cumulativas com a cota geral; respostas mostram a última política aplicada. HTTP 429 traz mensagem utilizável, Retry-After e RateLimit-Limit/Remaining/Reset/Policy, expostos por CORS. Falha do armazenamento retorna 503 e não deixa passar requisições ilimitadas. O limite JSON de 1 MB permanece ativo.

O IP vem da conexão; X-Forwarded-For é ignorado por padrão. Só configure `TRUSTED_PROXY_CIDRS` com redes exatas de proxies administrados, bloqueando acesso direto ao backend. Nunca configure redes públicas amplas como confiáveis. IPv6 usa prefixo /64 e IPv4 mapeado é normalizado. Contas e IPs entram apenas em chaves HMAC, sem valores originais no banco ou nos logs. Contadores expirados são removidos na próxima atividade de cada processo; nenhuma janela ultrapassa 15 minutos. Proteja o volume e monitore o tamanho do arquivo, latência e erros 503 no gateway.

Recuperação de senha, upload de currículos e um painel administrativo dedicado não têm endpoints implementados nesta versão. Novas rotas devem receber políticas específicas antes da exposição; não há alegação de proteção de um upload inexistente. Para testes de carga e concorrência: `node --test tests/rate-limits.test.js` verifica 200 consumos entre duas conexões reais, expiração, isolamento, respostas HTTP e resistência a cabeçalhos forjados.

O logout continua sujeito à cota geral de IP, mas não às cotas de API autenticada e de escrita por usuário, para permitir revogação de sessão mesmo após esgotá-las. A limpeza de contadores utiliza índice em `expires`.
