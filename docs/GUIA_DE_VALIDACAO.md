# Checklist de verificação — recrutamento

O projeto combina interface HTML/JavaScript (`index.html`), API Node.js (`server.js`) e testes em `tests/`. A documentação de arquitetura, provisionamento e guia de uso está em `docs/`.

## Rotina de revisão

- Instalar dependências conforme `package.json` e preparar variáveis locais usando `.env.example`.
- Executar o script de testes configurado no projeto e corrigir falhas antes de trabalhar na interface.
- Abrir o frontend e conferir, com dados fictícios, o fluxo candidato → vaga → candidatura.
- Consultar 51 vagas fictícias em Chromium nas larguras 390 e 1366 px: validar 50 + 1 resultados, total, ordem, filtros, navegação pelo teclado, foco no resumo, ausência de rolagem horizontal, erro e tentativa na mesma página. O teste de frontend verifica ainda cabeçalhos inconsistentes, resposta antiga da paginação e retorno à primeira página após redução do catálogo.
- Testar login inválido, token ausente e tentativa de acessar dados de outro candidato; o backend deve impedir acesso não autorizado.
- Verificar publicação de vagas apenas para o perfil autorizado e os limites de tamanho dos dados recebidos. Usar vagas fictícias com campos compostos apenas por marcas/formatos, controles de apresentação ou pares UTF-16 inválidos; devem falhar antes de gravar. Testar o emoji na fronteira do resumo automático e prefixos invisíveis, preservando a descrição original.
- Testar PDF/currículo apenas com arquivos de demonstração e validar tipo, tamanho e armazenamento antes de disponibilizar upload público.

## Critérios antes de publicar

Não confundir interface ilustrativa com fluxo produtivo. Documentar separadamente o que a API realmente expõe, dependências externas necessárias, migrações e fluxo de recuperação de dados. Verificar segredos fora do Git, política de armazenamento de currículos, tratamento de dados pessoais e eventual base legal LGPD. O ambiente atual é demonstrativo e exige revisão de segurança antes de receber candidatos reais.

A inicialização deve recusar caminhos coincidentes e sobreposição com os nomes auxiliares SQLite, bem como links simbólicos/físicos nos dois bancos e sidecars. `node --test tests/demo-seed.test.js` usa somente arquivos fictícios e confirma que os bytes das origens sejam preservados, além de validar recuperação em caminhos distintos.

O teste de frontend simula logout e troca de conta durante uma exportação ainda pendente; a resposta antiga não deve afetar o botão ou o status da nova exportação. O teste Chromium verifica que nome, e-mail e senha do formulário estão vazios após sair da conta. Use apenas identidades fictícias.
