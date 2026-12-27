# Backup e recuperação local (offline)

Esta rotina atende a instalação local demonstrativa, com Python 3.11 ou
superior (biblioteca padrão). Contém os dois bancos SQLite: dados de contas,
vagas, candidaturas e cadastro, e cotas de requisição. Os bancos **não são
criptografados**: contêm dados pessoais, hashes de senhas e outros registros
sensíveis. Use armazenamento privado, preferencialmente criptografado, com
acesso e retenção definidos pelo operador. Não envie backups ao GitHub.

1. Encerre todos os processos da aplicação e aguarde a saída. Se houver
   arquivos auxiliares `-wal`, `-shm` ou `-journal`, não os apague:
   reinicie localmente para que o SQLite recupere o banco e encerre corretamente.
2. Em diretório pai privado, informe os **dois caminhos reais**. Por padrão,
   o banco de dados está em `~/.plataforma-de-recrutamento/database.sqlite` e
   o banco de cotas em `~/.plataforma-de-recrutamento/database.sqlite.limits`.
   Confira as variáveis `DATABASE_DIR`, `DATABASE_PATH` e
   `RATE_LIMIT_DATABASE_PATH` antes de copiá-los.

   Exemplo com caminhos fictícios (substitua pelos seus):
   ```sh
   python3 scripts/local_backup.py backup /privado/database.sqlite /privado/database.sqlite.limits /privado/backup-01
   python3 scripts/local_backup.py verify /privado/backup-01
   python3 scripts/local_backup.py restore /privado/backup-01 /privado/restaurado-01
   ```

   No Windows use `python` (ou o executável Python 3.11+) e caminhos de sua
   conta. O comando `verify` confere a estrutura, o manifesto e a integridade
   dos dois bancos sem criar destino nem modificar arquivos. Não substitui um
   ensaio de restauração; pare a aplicação e utilize diretório privado.
   Ambos os destinos devem ser diretórios **novos**. A restauração deve ficar fora do diretório de backup, inclusive quando um alias aponta para seu interior: assim o backup continua verificável. A cópia contém
   `database.sqlite` e `limits.sqlite`; configure a aplicação para abrir
   esses dois arquivos restaurados, sem substituir os originais.
3. Mantenha a configuração e o segredo JWT em armazenamento separado e
   protegido. Não estão no backup. Revise a política de retomada de sessões,
   revogações, cotas e confirmações de cadastro: restaurar um snapshot antigo
   pode reintroduzir estado anterior. Não reutilize uma configuração fictícia
   para dados reais. Verifique a recuperação com dados de teste antes de
   qualquer utilização operacional.

O script verifica `quick_check`, chaves estrangeiras, tabelas e colunas mínimas exigidas pela versão atual dos dois
bancos (aceita colunas adicionais, mas não valida todos os tipos, índices ou constraints), integridade SHA-256 e igualdade dos arquivos originais antes/depois.
Recusa links físicos múltiplos e links simbólicos nos bancos e no manifesto,
coerentemente com a validação da aplicação. Recusa também sidecars, backup incompleto, arquivos
inesperados e destinos existentes. Tanto `verify` quanto `restore` exigem
versão inteira 1 do manifesto e recusam chaves JSON repetidas, inclusive
nos hashes. No Unix os novos arquivos têm permissões
somente para o proprietário (ou mais restritivas conforme umask); configure
ACLs no Windows. Os pais dos caminhos devem ser confiáveis e privados. A aplicação também restringe a umask do processo no Unix e valida os
destinos de ambos os bancos e de seus arquivos auxiliares antes de abrir o
SQLite. Nomes sobrepostos, links simbólicos finais, múltiplos links físicos e
objetos não regulares são recusados. A configuração exige arquivos em disco e
recusa o nome especial SQLite `:memory:`, em vez de convertê-lo em arquivo. Essa inspeção não torna diretórios
controlados por terceiros seguros: ela não é atômica com a abertura. Permissões de arquivos antigos e de diretórios existentes não são
alteradas: revise-as com o servidor parado.

A verificação é pontual; não garante que os arquivos permaneçam intactos
após o comando. A restauração confere novamente os dados.

Não é backup online, não coordena transações entre dois bancos vivos e não
é proteção contra um operador mal-intencionado (o manifesto não é assinado).
Interrupção durante a cópia pode deixar um diretório parcial; nunca use um
backup sem manifesto válido, nem uma restauração interrompida. Guarde os
originais e refaça em outro diretório. Use a política de retenção e de acesso
apropriada ao seu contexto; nenhuma conformidade jurídica é presumida.

Validação com arquivos fictícios: `python3 tests/test_local_backup.py -v` e
`npm test` (use `PYTHON` para selecionar o Python, se necessário).
